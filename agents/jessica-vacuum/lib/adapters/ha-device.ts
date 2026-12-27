import Type from 'typebox';
import { assertRestorationScope } from '../domain-core.js';
import { assertFreshMap, type Registry } from '../registry.js';
import { profileMatches, changedFields, sampledLocks, freshRead, READBACK_MS, SETTING_READS, waitForReadback } from '../verification.js';
import type { ExecutePlan } from '../schemas.js';
import type { MutationGuard } from '../ports.js';
import { isDeepStrictEqual } from 'node:util';
import { object, decode, TimestampSchema } from '../../../../integrations/openclaw/benson-routing/core/value.js';
import { deny } from '../errors.js';
import { VACUUM_ENTITY, profileCommand, profileFields as fields, profileEntityId as entityFor, deviceWarningsAt, stationSample, projectStatus, projectMap } from '../ha-read.js';
import { Nonempty, SafeInteger, Positive, SuctionSchema, ModeSchema, ProfileSchema, PreferencesSchema, RoomRoute, WashLevel, ProfileSwitches, ExtensionFrequency, CleanGenius, smartConflict, switchKeys, carpetKeys, type Profile, type Preferences, type Settings } from '../schemas.js';
import { DeviceStepSchema, type JessicaDevice, type InvocationAuthority, type DeviceSnapshot } from '../ports.js';
import { createHaReader, type HaTransport } from './ha-transport.js';

interface DispatchScope { readonly station?: {action:import('../schemas.js').StationAction; expiresAt:number}; readonly restoring?: Profile; readonly restoreAfter?:number; readonly preferences?: Preferences; readonly slugs?: readonly string[]; readonly segments: readonly number[]; readonly suction?: Settings['suction'];
  readonly control?: 'pause' | 'dock' | 'stop'; readonly owned?: boolean; readonly pauseSets?: readonly (readonly number[])[]; readonly home?: boolean }
const EntitySignal = Type.Object({ entity_id: Nonempty, state: Nonempty, last_updated: Nonempty });
const SuctionEntity = Type.Object({ ...EntitySignal.properties, state: SuctionSchema, attributes: Type.Object({ options: Type.Array(SuctionSchema) }) });
const HomeTask = object({ value: SafeInteger, source_read_at: Nonempty });
const Geometry = object({ availability: Type.Literal('available'), sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }), map_id: Positive,
  device_map_list_read_at: Nonempty, saved_map_loaded_at: Nonempty, visible_segment_ids: Type.Array(Positive, { uniqueItems: true }),
  hidden_segment_ids: Type.Array(Positive, { uniqueItems: true }), no_go_count: Type.Integer({ minimum: 0 }),
  no_mop_count: Type.Integer({ minimum: 0 }), virtual_wall_count: Type.Integer({ minimum: 0 }) });
const validIds = (ids: readonly number[]) => ids.length > 0 && new Set(ids).size === ids.length && ids.every(id => Number.isSafeInteger(id) && id > 0);
const sameIds = (a: readonly number[], b: readonly number[]) => a.length === b.length && new Set(a).size === a.length && a.every(id => b.includes(id));
const profileEntity = Type.Object({ ...EntitySignal.properties, last_changed: Type.Optional(Nonempty), attributes: Type.Object({
  options: Type.Optional(Type.Array(Nonempty)), min: Type.Optional(SafeInteger),
  max: Type.Optional(SafeInteger), step: Type.Optional(Positive) }) });
function unsupported(reason: string): never { return deny('SETTING_UNSUPPORTED', 'precondition', reason); }

const cleaning = { mode:ModeSchema, suction:SuctionSchema, wetness:Type.Integer({minimum:1,maximum:32}) };
const sample = { version:Type.Literal(1), source_read_at:TimestampSchema };
const DeviceSettings = object({ ...sample, ...cleaning, customized:Type.Boolean(), cleangenius:CleanGenius,
  ...ProfileSwitches, extensionFrequency:Type.Optional(ExtensionFrequency),
  self_clean:Type.Boolean(), washLevel:Type.Optional(WashLevel), route:Type.Enum(['standard','quick','intensive','deep']),
  frequency:Type.Enum(['by_room','by_time','by_area']), interval:Type.Integer({minimum:0,maximum:50}) });
const RoomSettings = object({ ...sample, map_id:Positive,
  sequence:Type.Optional(Type.Array(Positive,{minItems:1,uniqueItems:true})),
  rooms:Type.Optional(Type.Array(object({id:Positive,...cleaning,repeats:Type.Enum(['1x','2x','3x']),
    roomRoute:Type.Optional(RoomRoute)}),{minItems:1})) });
function observedSettings(state: { attributes:Record<string,unknown>; last_updated?:string }, now:Date, prefs?:Preferences) {
  try {
    const values = decode(DeviceSettings, state.attributes.settings_device_observation, 'settings_device_invalid');
    if (!prefs?.cleangenius && values.cleangenius !== 'off') unsupported('Smart cleaning controls its own settings');
    // Changing ordinary suction can implicitly disable an active SuctionMax.
    if (values.maxSuction && prefs?.maxSuction === undefined) unsupported('Maximum suction mode already active');
    const map = prefs && (prefs.ordered || values.customized) ?
      decode(RoomSettings, state.attributes.room_settings_device_observation, 'room_settings_invalid') : undefined;
    const stamps = [values.source_read_at, ...map ? [map.source_read_at] : []];
    if (!state.last_updated || !stamps.every(at => freshRead(at, now) && Date.parse(at) <= Date.parse(state.last_updated!)) ||
        (values.frequency === 'by_room') !== (values.interval === 0) ||
        map && (map.map_id !== state.attributes.selected_map_id || map.rooms && !validIds(map.rooms.map(r=>r.id))))
      return unsupported('Inconsistent settings observation');
    return { values, map, settingsReadAt:new Date(Math.min(...stamps.map(Date.parse))).toISOString() };
  } catch { return unsupported('Independent device settings unavailable'); }
}

async function readProfile(transport: HaTransport, authority: InvocationAuthority, scope: DispatchScope, prefs: Preferences,
  state: { state: string; attributes: Record<string, unknown>; last_updated?: string }, visible: number[], now: Date,
  baseline:Profile|undefined) {
  const profile: Profile = { version: '1', preferences: prefs, fields: [] };
  const {values, map, settingsReadAt} = observedSettings(state, now, prefs);
  const smartReported = state.attributes.cleangenius_cleaning === (values.cleangenius !== 'off') &&
    typeof state.attributes.cleangenius === 'string' && state.attributes.cleangenius.toLowerCase().replaceAll(' ', '_') === values.cleangenius;
  const lockedProfileSelectors: NonNullable<DeviceSnapshot['lockedProfileSelectors']> = [];
  const get = async (id: string, expected: string | number | undefined, roomLock = false) => {
    const item = { ...decode(profileEntity, await transport.get('/api/states/' + id, authority), 'profile_entity_invalid') };
    // Dreame locks these controls at launch. Only the active vacuum's own
    // reported values can stand in for them, never a requested or cached value.
    const locked = item.state === 'unavailable' && state.state === 'cleaning' && !scope.restoring;
    if (locked) {
      const a = state.attributes;
      // b24 disables room mode and repeat count at launch. The only
      // substitute is this segment's independently sampled map row.
      if (roomLock && values.customized && typeof expected === 'string') item.state = expected;
      if (id === 'switch.jesica_customized_cleaning' && typeof a.customized_cleaning === 'boolean')
        item.state = a.customized_cleaning ? 'on' : 'off';
      if (id === entityFor('cleangenius',null)) {
        if (smartReported) item.state = values.cleangenius;
      } else if (sampledLocks.some(key => entityFor(key,null) === id) && typeof expected === 'string')
        item.state = expected;
      if (id === entityFor('route', null) && typeof a.cleaning_route === 'string')
        item.state = a.cleaning_route.toLowerCase();
      if (id === entityFor('frequency', null) && typeof a.self_clean_frequency === 'string')
        item.state = a.self_clean_frequency.toLowerCase().replaceAll(' ', '_');
      if (id === entityFor('mode', null) && typeof a.cleaning_mode === 'string' &&
          a.cleaning_mode.toLowerCase().replaceAll(' ', '_') === 'mopping_after_sweeping')
        item.state = 'mopping_after_sweeping';
    }
    if (item.entity_id !== id || ['unknown','unavailable'].includes(item.state) ||
        !(Date.parse(item.last_updated) <= now.getTime())) unsupported('Setting unavailable or invalid: ' + id);
    if (expected === undefined || (typeof expected === 'number' ? Number(item.state) : item.state) !== expected)
      unsupported('Device and setting disagree: ' + id);
    return { ...item, locked };
  };
  function confirmed(key:keyof typeof fields, segment:number|null) {
    if (segment !== null) {
      const room = map?.rooms?.find(r=>r.id === segment);
      return key === 'mode' || key === 'suction' || key === 'wetness' || key === 'repeats' || key === 'roomRoute' ? room?.[key] : undefined;
    }
    if (key === 'area' || key === 'time') return values.frequency === 'by_' + key ? values.interval : undefined;
    const value = key === 'repeats' || key === 'roomRoute' ? undefined : values[key];
    return typeof value === 'boolean' ? (value ? 'on' : 'off') : value;
  }
  const add = async (key: keyof typeof fields, value: string | number, segment: number | null = null) => {
    const item = await get(entityFor(key, segment), confirmed(key, segment),
      segment !== null && (key === 'mode' || key === 'repeats')), a = item.attributes;
    const previous = typeof value === 'number' ? Number(item.state) : item.state;
    const allowed = (n: string | number) => typeof n === 'number' ?
      a.min !== undefined && a.max !== undefined && !!a.step && Number.isSafeInteger(n) && n >= a.min && n <= a.max &&
        (n - a.min) % a.step === 0 : item.entity_id.startsWith('switch.') ? n === 'on' || n === 'off' : a.options?.includes(n);
    const rollback = scope.restoring?.fields.find(f => f.key === key && f.segment === segment);
    if (scope.restoring && (!rollback || Array.isArray(rollback.previous) ||
        typeof rollback.previous !== typeof value || !allowed(rollback.previous))) unsupported('Original setting no longer supported');
    if (!item.state.trim() || !allowed(value) || !allowed(previous)) unsupported('Setting outside live options: ' + key);
    if (segment === null && ['suction','mode','wetness'].includes(key) &&
        String(state.attributes[fields[key]]).toLowerCase().replaceAll(' ', '_') !== String(previous))
      unsupported('Device and setting disagree: ' + key);
    if (item.locked) lockedProfileSelectors.push({key,segment});
    // Dreame changes the global mode's options when a task starts and ends.
    // Only a state change advances this selector's value revision.
    const updatedAt = key === 'mode' && segment === null ? item.last_changed : item.last_updated;
    if (!updatedAt || !(Date.parse(updatedAt) <= Date.parse(item.last_updated))) return unsupported('Invalid setting revision: ' + key);
    profile.fields.push({ key, segment, value, previous, updatedAt });
  };
  const finish = () => ({ profile: decode(ProfileSchema, profile, 'profile_snapshot_invalid'), settingsReadAt,
    ...(lockedProfileSelectors.length ? { lockedProfileSelectors } : {}) });
  if (prefs.cleangenius) {
    // The customized selector itself locks in SmartHost. Check its independent device bit.
    if (smartConflict(prefs) || values.customized || !smartReported || state.attributes.scheduled_clean === true)
      unsupported('CleanGenius unavailable or inconsistent');
    await add('cleangenius',prefs.cleangenius);
    return finish();
  }
  const customized = (await get('switch.jesica_customized_cleaning',values.customized ? 'on' : 'off')).state;
  const smart = await get('select.jesica_cleangenius',values.cleangenius);
  if (!['on','off'].includes(customized) || smart.state !== 'off' || !smart.attributes.options?.includes('off') || state.attributes.clean_genius === true || state.attributes.scheduled_clean === true)
    unsupported('Cleaning overrides unavailable');
  if (prefs.ordered) {
    const sequence = state.attributes.cleaning_sequence;
    if (!state.last_updated || !Array.isArray(sequence) || !isDeepStrictEqual(sequence,map?.sequence) || !sameIds(sequence, visible) || scope.segments.length < 2 ||
        !scope.segments.every(id => visible.includes(id))) return unsupported('Saved cleaning sequence unavailable');
    const prior = scope.restoring?.fields.find(f => f.key === 'sequence')?.previous;
    if (scope.restoring && (!Array.isArray(prior) || !sameIds(prior, visible))) unsupported('Invalid original cleaning sequence');
    let n = 0;
    const ordered = sequence.map(id => scope.segments.includes(id) ? scope.segments[n++]! : id);
    profile.fields.push({ key: 'sequence', segment: null, previous: sequence, value: ordered, updatedAt: state.last_updated });
  }
  // Restoring the original level uses the same setter and can shorten a wash interval.
  const restoreWetness = prefs.lifetime === 'temporary' && prefs.wetness !== undefined && !values.customized
    ? baseline?.fields.find(f => f.key === 'wetness' && f.segment === null)?.previous ?? values.wetness : undefined;
  const highWetness = (prefs.wetness ?? 0) > 26 || typeof restoreWetness === 'number' && restoreWetness > 26 ||
    prefs.profiles?.some(p => (p.settings.wetness ?? 0) > 26);
  if ((prefs.washLevel || prefs.wash || highWetness) &&
      (await get('switch.jesica_self_clean',values.self_clean ? 'on' : 'off')).state !== 'on') unsupported('Automatic mop washing is disabled');
  const maximum = prefs.maxSuction !== undefined;
  const dry = maximum || carpetKeys.some(key => prefs[key] !== undefined);
  if (maximum && (values.customized || values.mode !== 'sweeping' || prefs.suction || prefs.profiles))
    unsupported('Maximum suction mode requires independent vacuum-only settings');
  if (prefs.collisionAvoidance === false || prefs.obstacleAvoidance === false)
    unsupported('Cleaning cannot disable avoidance');
  if (prefs.ordered && (prefs.carpetsFirst ?? values.carpetsFirst) !== false)
    unsupported('Carpet priority could change the requested room order');
  const dependent = prefs.gapExtension !== undefined || prefs.underFurniture !== undefined || !!prefs.extensionFrequency;
  const extension = dependent || prefs.mopExtend !== undefined;
  if (dependent && (!values.mopExtend || prefs.mopExtend === false))
    unsupported('MopExtend must already be active for its dependent settings');
  for (const key of switchKeys) {
    const value = key === 'mopExtend' && dependent ? true : prefs[key];
    if (value !== undefined) await add(key, value ? 'on' : 'off');
  }
  if (prefs.extensionFrequency) await add('extensionFrequency',prefs.extensionFrequency);
  if (prefs.washLevel) await add('washLevel', prefs.washLevel);
  if (prefs.wash || highWetness) {
    const frequency = (await get('select.jesica_self_clean_frequency',values.frequency)).state;
    if (!['by_time','by_room','by_area'].includes(frequency)) unsupported('Unknown wash frequency');
    if (prefs.wash) {
      if (frequency !== 'by_' + prefs.wash.by && (highWetness || values.wetness > 26 || Number(state.attributes.wetness_level) > 26))
        unsupported('Changing the wash frequency may change the wash interval');
      await add('frequency', 'by_' + prefs.wash.by);
      if (prefs.wash.by === 'area' && prefs.wash.area !== undefined) await add('area', prefs.wash.area);
      if (prefs.wash.by === 'time' && prefs.wash.minutes !== undefined) await add('time', prefs.wash.minutes);
    }
    // A frequency write also changes the packed interval. Keep its original
    // value in the existing plan as a no-write guard, including across restart.
    if (!profile.fields.some(f => f.key === 'area' || f.key === 'time')) {
      const prior = baseline?.fields.find(f => f.key === 'area' || f.key === 'time');
      if (prefs.wash && prefs.wash.by !== 'room' && frequency !== 'by_' + prefs.wash.by)
        unsupported('Cannot verify an inactive wash interval');
      if (frequency === 'by_room') {
        // The only observable value while disabled is zero. Recheck the original
        // numeric selector as soon as its unit is active again.
        if (prior) profile.fields.push({...prior,previous:values.interval,updatedAt:settingsReadAt});
      } else {
        await add(frequency === 'by_area' ? 'area' : 'time', values.interval);
      }
    }
    // Dreame can reduce the time or clamp the displayed area above wetness 26.
    if (highWetness) {
      const interval = profile.fields.find(f => f.key === 'area' || f.key === 'time')?.value;
      if (typeof interval !== 'number' || interval < 10 || interval > 20) unsupported('Wetness may change the wash interval');
    }
  }
  const customizedRooms = customized === 'on';
  if (customizedRooms && scope.home) unsupported('Saved room settings override global home settings');
  if ((prefs.profiles || prefs.roomRoute) && !customizedRooms) unsupported('Room profiles require available customized cleaning settings');
  if (prefs.route && customizedRooms) unsupported('Global route unavailable with room settings');
  if (prefs.route) await add('route', prefs.route);
  if (!customizedRooms && prefs.repeats) {
    if (prefs.lifetime === 'persistent') unsupported('Saved repeats require room profiles');
    profile.repeats = scope.segments.map(() => prefs.repeats!);
  }
  for (const [index, segment] of (customizedRooms ? scope.segments : [null]).entries()) {
    const overrides = prefs.profiles?.find(p => p.room === scope.slugs?.[index])?.settings;
    if (overrides && Object.entries(overrides).some(([key,value]) => Object.hasOwn(prefs,key) && prefs[key as keyof Preferences] !== value))
      unsupported('Conflicting global and room settings');
    const settings = { ...prefs, ...overrides };
    if (!settings.mode && !settings.wetness && !settings.suction && !settings.repeats && !settings.roomRoute && !prefs.wash && !prefs.washLevel && !dry && !extension) continue;
    const mode = settings.mode ?? (await get(entityFor('mode', segment), confirmed('mode', segment), segment !== null)).state;
    if (!['sweeping','mopping','sweeping_and_mopping','mopping_after_sweeping'].includes(mode) ||
        dry && mode !== 'sweeping' || mode === 'sweeping' && (settings.wetness || prefs.wash || prefs.washLevel || extension) ||
        mode === 'mopping' && settings.suction ||
        segment !== null && mode === 'mopping_after_sweeping') unsupported('Incompatible cleaning mode');
    if (settings.mode || dry || extension) await add('mode', mode, segment);
    if (settings.roomRoute) {
      // A disabled selector cannot supply a reversible baseline before a mode change.
      if (mode !== 'mopping' || confirmed('mode', segment) !== 'mopping') unsupported('Room route requires active mop-only settings');
      await add('roomRoute', settings.roomRoute, segment);
    }
    if (settings.suction) await add('suction', settings.suction, segment);
    else if (dry) {
      const suction = confirmed('suction',segment);
      if (typeof suction !== 'string') unsupported('Suction unavailable');
      await add('suction',suction,segment);
    }
    if (settings.wetness) await add('wetness', settings.wetness, segment);
    else if (prefs.washLevel) {
      // A station wash setting must leave the effective floor wetness unchanged.
      const wetness = confirmed('wetness', segment);
      if (typeof wetness !== 'number') unsupported('Floor wetness unavailable');
      await add('wetness', wetness, segment);
    }
    if (settings.repeats && customizedRooms) await add('repeats', settings.repeats + 'x', segment);
  }
  const original = baseline ?? profile;
  const globalMode = original.fields.find(f => f.key === 'mode' && f.segment === null);
  if (globalMode && globalMode.previous !== globalMode.value) {
    const route = original.fields.find(f => f.key === 'route')?.previous ?? (await get(entityFor('route', null),values.route)).state;
    if (route !== 'standard') unsupported('Changing mode may reset the saved route');
  }
  return finish();
}

// Called only by the device owner while it holds a durable, single-use
// restoration claim. A lost acknowledgment or external edit stops the sequence.
export async function restoreProfile(transport: HaTransport, registry: Registry, plan: ExecutePlan, revisions: () => readonly (string | null)[],
  guard: MutationGuard & { capture(sequence: boolean): () => void },
  clock = () => new Date()) {
  const profile = assertRestorationScope(registry, plan, clock());
  const scope = { home: plan.targetKind === 'home', segments: plan.rooms.map(r => r.segmentId), slugs: plan.rooms.map(r => r.slug),
    preferences: profile.preferences, restoring: profile };
  const changes = changedFields(profile);
  const restored = new Set<number>();
  let restoreAfter:number|undefined;
  const confirm = async (applied: number, initial = false) => {
    if (plan.underTestId && (registry.underTest?.id !== plan.underTestId || clock().getTime() >= Date.parse(registry.underTest.expiresAt)))
      throw new Error('Restoration authority expired');
    const live = await createHaDevice(transport,restoreAfter === undefined ? scope : {...scope,restoreAfter},clock).read(guard);
    assertFreshMap(registry, live.map, clock());
    // Dreame can return a locked option to its baseline at task completion.
    // Never rewrite it. Keep checking its value during all remaining writes.
    if (initial && live.taskStatus?.state === 'completed') for (const field of changes) {
      const index = profile.fields.indexOf(field), value = live.profile?.fields[index];
      if (value && isDeepStrictEqual(value.previous, field.previous) &&
          Date.parse(value.updatedAt) >= Date.parse(live.taskStatus.sourceUpdatedAt) &&
          Date.parse(live.taskStatus.sourceUpdatedAt) > Date.parse(field.updatedAt)) restored.add(index);
    }
    if ((plan.targetKind === 'home' && live.homeGeometry?.sha256 !== plan.homeGeometrySha256) || live.status.state !== 'docked' || live.status.activeSegments?.length || live.taskStatus?.state !== 'completed' ||
        live.error || !profileMatches(profile, live.profile, applied, restored)) throw new Error('Jessica restoration precondition changed');
    const updatedAt = revisions();
    for (const pending of changes.slice(0, applied)) {
      const index = profile.fields.indexOf(pending);
      if (!restored.has(index) && pending.key !== 'sequence' && live.profile!.fields[index]!.updatedAt !== updatedAt[index])
        throw new Error('Setting was edited after launch');
    }
    return live.profile!;
  };
  await confirm(changes.length, true);
  for (let i = changes.length; i > 0; i--) {
    const change = changes[i-1]!;
    if (restored.has(profile.fields.indexOf(change))) continue;
    const { path, body } = profileCommand({ key: change.key, segment: change.segment, value: change.previous });
    let previous = NaN, assertUnchanged: (() => void) | undefined;
    const result = await transport.post(path, body, { signal: guard.signal, assertCurrent() {
      guard.assertCurrent(); assertUnchanged?.();
      if (plan.underTestId && (!registry.underTest || clock().getTime() >= Date.parse(registry.underTest.expiresAt)))
        throw new Error('Restoration authority expired');
    },
      async assertMutationCurrent() {
        assertUnchanged = guard.capture(change.key === 'sequence');
        const live = await confirm(i);
        const index = profile.fields.indexOf(change);
        const revision = live.fields[index]!.updatedAt;
        previous = Date.parse(revision);
        await guard.assertMutationCurrent();
        assertUnchanged();
        restoreAfter = clock().getTime();
      } });
    if (!result.accepted) throw new Error('Jessica restoration outcome uncertain');
    const after = await confirm(i-1);
    const field = after.fields.find(f => f.key === change.key && f.segment === change.segment);
    if (!field || !(Date.parse(field.updatedAt) > previous)) throw new Error('Jessica restoration readback stale');
  }
}

export function createHaDevice(transport: HaTransport, scope: DispatchScope, clock = () => new Date()): JessicaDevice {
  const reviewed = structuredClone(scope);
  if (reviewed.owned && (!reviewed.control || reviewed.suction || reviewed.preferences || reviewed.pauseSets) ||
      !reviewed.owned && reviewed.control === 'stop') throw new Error('Invalid owned control scope');
  if (reviewed.station) {
    if (reviewed.segments.length || reviewed.control || reviewed.home || reviewed.owned || reviewed.preferences || reviewed.suction ||
        reviewed.pauseSets || !Number.isSafeInteger(reviewed.station.expiresAt)) throw new Error('Invalid station scope');
  } else if (reviewed.home ? reviewed.segments.length !== 0 || reviewed.suction !== undefined || !reviewed.owned && reviewed.control !== undefined || (reviewed.pauseSets?.length ?? 0) !== 0 : !validIds(reviewed.segments)) throw new Error('Reviewed Jessica dispatch scope is invalid');
  if (reviewed.suction !== undefined) decode(SuctionSchema, reviewed.suction, 'suction_scope_invalid');
  if (reviewed.pauseSets?.some(set => reviewed.control !== 'pause' || set.length < 2 || !validIds(set) || !set.every(id => reviewed.segments.includes(id)))) throw new Error('Reviewed Jessica pause scope is invalid');
  if (reviewed.preferences) {
    decode(PreferencesSchema, reviewed.preferences, 'profile_request_invalid');
    if (!reviewed.slugs || reviewed.slugs.length !== reviewed.segments.length || reviewed.control || reviewed.suction !== undefined)
      throw new Error('Invalid profile scope');
  }
  let approved: Profile | undefined;
  const reader = createHaReader(transport, clock);
  const beforeNow = (value: string) => Number.isFinite(Date.parse(value)) && Date.parse(value) <= clock().getTime();
  async function signal(entity: string, authority: InvocationAuthority) {
    const value = decode(EntitySignal, await transport.get(`/api/states/${entity}`, authority), 'ha_signal_invalid');
    if (value.entity_id !== entity || !beforeNow(value.last_updated)) deny('READ_INVALID', 'verification', 'Jessica signal identity or timestamp is invalid');
    return { value: value.state, sourceUpdatedAt: value.last_updated, observedAt: clock().toISOString() };
  }
  async function progress(entity: string, authority: InvocationAuthority) {
    const value = await signal(entity, authority), numeric = Number(value.value);
    if (!value.value.trim() || !Number.isFinite(numeric) || numeric < 0) deny('READ_INVALID', 'verification', 'Jessica progress signal is invalid');
    return { ...value, value: numeric };
  }
  return { async read(authority) {
    let { state } = await reader.readState(authority);
    // HA may publish the selector before the next direct device read.
    // Wait only for that observation, never repeat the restoration POST.
    if (reviewed.restoring && reviewed.restoreAfter !== undefined) {
      for (let count = 1; ; count++) {
        const sample = observedSettings(state,clock(),reviewed.preferences);
        if (Date.parse(sample.settingsReadAt) > reviewed.restoreAfter) break;
        if (count >= SETTING_READS) throw new Error('Jessica restoration readback stale');
        await waitForReadback(READBACK_MS);
        authority.signal.throwIfAborted();
        authority.assertCurrent();
        ({state} = await reader.readState(authority));
      }
    }
    const task = await signal('sensor.jesica_task_status', authority);
    const currentArea = reviewed.control ? await progress('sensor.jesica_cleaned_area', authority) : null;
    const currentTime = reviewed.control ? await progress('sensor.jesica_cleaning_time', authority) : null;
    const chargingStatus = reviewed.control === 'dock' ? await signal('sensor.jesica_charging_status', authority) : null;
    if (chargingStatus && !['not_charging', 'return_to_charge', 'charging', 'charging_completed'].includes(chargingStatus.value)) deny('READ_INVALID', 'verification', 'Jessica charging state is invalid');
    const settings: Settings = {};
    let settingSources: DeviceSnapshot['settingSources'] = null, deviceSuction: string | null = null, options: DeviceSnapshot['options'], settingsReadAt:string|undefined;
    if (reviewed.suction !== undefined) {
      const { values, settingsReadAt: readAt } = observedSettings(state, clock());
      const rawSuction = state.attributes.suction_level;
      if (typeof rawSuction !== 'string') deny('READ_INVALID', 'verification', 'Jessica device suction is unavailable');
      if (values.customized || values.mode === 'mopping' || values.suction !== rawSuction.toLowerCase())
        unsupported('Device suction unavailable');
      deviceSuction = values.suction;
      settingsReadAt = readAt;
      const setting = decode(SuctionEntity, await transport.get('/api/states/select.jesica_suction_level', authority), 'suction_entity_invalid');
      if (setting.entity_id !== 'select.jesica_suction_level' || !beforeNow(setting.last_updated) || !setting.attributes.options.includes(setting.state) || !setting.attributes.options.includes(reviewed.suction)) deny('READ_INVALID', 'verification', 'Jessica suction state or options are invalid');
      const observedAt = clock().toISOString();
      settings.suction = setting.state; options = { observedAt, suction: setting.attributes.options };
      settingSources = { suction: { observedAt, sourceUpdatedAt: setting.last_updated } };
    }
    const observedAt = clock().toISOString();
    let home: Pick<DeviceSnapshot, 'taskDevice' | 'homeGeometry'> = {};
    if (!reviewed.home && (reviewed.owned || !reviewed.control)) {
      const t = decode(HomeTask, state.attributes.task_status_device_observation, 'room_task_invalid');
      home.taskDevice = { value:t.value, sourceReadAt:t.source_read_at };
    }
    if (reviewed.home) {
      const t = decode(HomeTask, state.attributes.task_status_device_observation, 'home_task_invalid');
      const g = decode(Geometry, state.attributes.selected_map_geometry_observation, 'home_geometry_invalid');
      if (![t.source_read_at, g.device_map_list_read_at, g.saved_map_loaded_at].every(beforeNow) || g.hidden_segment_ids.some(id => g.visible_segment_ids.includes(id))) deny('READ_INVALID', 'verification', 'Device-confirmed home evidence is unavailable');
      home = { taskDevice: { value: t.value, sourceReadAt: t.source_read_at }, homeGeometry: { sha256: g.sha256, mapId: g.map_id,
        deviceMapListReadAt: g.device_map_list_read_at, savedMapLoadedAt: g.saved_map_loaded_at, visibleSegmentIds: g.visible_segment_ids,
        hiddenSegmentIds: g.hidden_segment_ids, noGoCount: g.no_go_count, noMopCount: g.no_mop_count, virtualWallCount: g.virtual_wall_count } };
    }
    const status = projectStatus(state, observedAt), map = projectMap(state, observedAt);
    // An idle start or settings write requires the same positive clearance
    // as recovery. A later advisory does not erase an observed launch.
    const clear = !reviewed.control && (status.state === 'idle' || status.state === 'docked')
      ? deviceWarningsAt(state.state, state.attributes).clear : state.attributes.has_error === false;
    const station = reviewed.station && stationSample(state,clock().getTime());
    const snapshot = reviewed.preferences ? await readProfile(transport, authority, reviewed, reviewed.preferences,
      state, map.rooms.map(r => r.id), clock(), reviewed.restoring ?? approved) : undefined;
    if (snapshot && !approved) approved = structuredClone(snapshot.profile);
    return { ...home, ...snapshot, ...(settingsReadAt ? {settingsReadAt} : {}), map, status: { observedAt: status.observedAt, sourceUpdatedAt: status.sourceUpdatedAt,
      state: status.state, activeSegments: status.activeSegments, currentSegment: status.currentSegment,
      ...(station && reviewed.station ? {station:{...station,action:reviewed.station.action}} : {}) },
      taskStatus: { state: task.value, observedAt: task.observedAt, sourceUpdatedAt: task.sourceUpdatedAt }, currentArea, currentTime, chargingStatus,
      taskId: null, taskScope: null, ...(options ? { options } : {}), settings, settingSources, deviceSuction,
      error: clear ? null : 'DEVICE_ERROR_OR_UNKNOWN' };
  }, async dispatch(raw, guard) {
    const step = decode(DeviceStepSchema, raw, 'jessica_step_invalid');
    let path: string, body: object;
    if (reviewed.station) {
      const {action,expiresAt} = reviewed.station;
      if (step.kind !== 'command' || step.operation !== 'station' || step.stationAction !== action ||
          step.targetKind !== 'station' || step.segments.length || step.repeats || clock().getTime()>=expiresAt)
        throw new Error('Station command outside the current grant');
      path = '/api/services/dreame_vacuum/vacuum_station_action';
      body = {entity_id:VACUUM_ENTITY,operation:action,expires_at_ms:Math.min(expiresAt,clock().getTime()+8_000)};
    } else if (reviewed.owned) {
      if (step.kind !== 'command' || step.operation !== reviewed.control || step.targetKind !== null || step.repeats ||
          !isDeepStrictEqual(step.segments,reviewed.segments)) throw new Error('Wrong active task');
      const service = { pause:'pause', dock:'return_to_base', stop:'stop' }[step.operation];
      path = '/api/services/vacuum/' + service; body = { entity_id: VACUUM_ENTITY };
    } else if (step.kind === 'setting' && step.name === 'profile') {
      const { key, segment, value } = step.value;
      if (!approved || !changedFields(approved).some(f => f.key === key && f.segment === segment && isDeepStrictEqual(f.value, value)))
        throw new Error('Unapproved setting');
      ({ path, body } = profileCommand(step.value));
    } else if (reviewed.home && step.kind === 'command' && step.operation === 'clean' && step.targetKind === 'home' && step.segments.length === 0) {
      path = '/api/services/vacuum/start'; body = { entity_id: VACUUM_ENTITY };
    } else if (step.kind === 'setting' && step.name === 'suction' && reviewed.suction !== undefined && step.value === reviewed.suction) {
      path = '/api/services/select/select_option'; body = { entity_id: 'select.jesica_suction_level', option: step.value };
    } else if (!reviewed.home && step.kind === 'command' && step.operation === reviewed.control && step.targetKind === null &&
      (step.segments.length === 1 && step.segments.every(id => reviewed.segments.includes(id)) || reviewed.pauseSets?.some(set => sameIds(step.segments, set)))) {
      path = reviewed.control === 'pause' ? '/api/services/vacuum/pause' : '/api/services/vacuum/return_to_base'; body = { entity_id: VACUUM_ENTITY };
    } else if (!reviewed.home && step.kind === 'command' && step.operation === 'clean' && step.targetKind === 'rooms' &&
      step.segments.length === reviewed.segments.length && step.segments.every((id, index) => id === reviewed.segments[index])) {
      if (!isDeepStrictEqual(step.repeats, approved?.repeats)) throw new Error('Unapproved cleaning repeats');
      path = '/api/services/dreame_vacuum/vacuum_clean_segment';
      body = { entity_id: VACUUM_ENTITY, segments: reviewed.segments.length === 1 ? reviewed.segments[0] : reviewed.segments,
        ...(step.repeats ? { repeats: step.repeats.length === 1 ? step.repeats[0] : step.repeats } : {}) };
    } else throw new Error('HA adapter received an unapproved command');
    return transport.post(path, body, guard);
  } };
}
