import Type from 'typebox';
import { assertFreshMap, type Registry } from '../registry.js';
import { profileMatches, changedFields } from '../verification.js';
import type { ExecutePlan } from '../schemas.js';
import type { MutationGuard } from '../ports.js';
import { isDeepStrictEqual } from 'node:util';
import { object, decode } from '../../../../integrations/openclaw/benson-routing/core/value.js';
import { deny } from '../errors.js';
import { VACUUM_ENTITY, projectStatus, projectMap } from '../ha-read.js';
import { Nonempty, SafeInteger, Positive, SuctionSchema, ProfileSchema, PreferencesSchema, type Profile, type Preferences, type Field, type Settings } from '../schemas.js';
import { DeviceStepSchema, type JessicaDevice, type InvocationAuthority, type DeviceSnapshot } from '../ports.js';
import { createHaReader, type HaTransport } from './ha-transport.js';

interface DispatchScope { readonly restoring?: Profile; readonly preferences?: Preferences; readonly slugs?: readonly string[]; readonly segments: readonly number[]; readonly suction?: Settings['suction'];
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
const fields = { mode: 'cleaning_mode', suction: 'suction_level', wetness: 'wetness_level', route: 'cleaning_route',
  repeats: 'cleaning_times', frequency: 'self_clean_frequency', area: 'self_clean_area', time: 'self_clean_time' } as const;
function entityFor(key: keyof typeof fields, segment: number | null) {
  if (segment !== null && !['suction','mode','wetness','repeats'].includes(key)) throw new Error('Invalid room profile field');
  const domain = ['wetness','area','time'].includes(key) ? 'number' : 'select';
  return domain + '.jesica_' + (segment === null ? '' : 'room_' + segment + '_') + fields[key];
}
const profileEntity = Type.Object({ ...EntitySignal.properties, attributes: Type.Object({
  options: Type.Optional(Type.Array(Nonempty)), min: Type.Optional(SafeInteger),
  max: Type.Optional(SafeInteger), step: Type.Optional(Positive) }) });
function unsupported(reason: string): never { return deny('SETTING_UNSUPPORTED', 'precondition', reason); }

async function readProfile(transport: HaTransport, authority: InvocationAuthority, scope: DispatchScope, prefs: Preferences,
  state: { state: string; attributes: Record<string, unknown>; last_updated?: string }, visible: number[], now: Date) {
  const profile: Profile = { version: '1', preferences: prefs, fields: [] };
  const lockedProfileSelectors: NonNullable<DeviceSnapshot['lockedProfileSelectors']> = [];
  const get = async (id: string) => {
    const item = { ...decode(profileEntity, await transport.get('/api/states/' + id, authority), 'profile_entity_invalid') };
    // Dreame locks these controls at launch. Only the active vacuum's own
    // reported values can stand in for them, never a requested or cached value.
    const locked = item.state === 'unavailable' && state.state === 'cleaning' && !scope.restoring;
    if (locked) {
      const a = state.attributes;
      if (id === 'switch.jesica_customized_cleaning' && typeof a.customized_cleaning === 'boolean')
        item.state = a.customized_cleaning ? 'on' : 'off';
      if (id === 'select.jesica_cleangenius' && a.cleangenius === 'Off' && a.cleangenius_cleaning === false)
        item.state = 'off';
      if (id === entityFor('route', null) && typeof a.cleaning_route === 'string')
        item.state = a.cleaning_route.toLowerCase();
      if (id === entityFor('frequency', null) && typeof a.self_clean_frequency === 'string')
        item.state = a.self_clean_frequency.toLowerCase().replaceAll(' ', '_');
    }
    if (item.entity_id !== id || ['unknown','unavailable'].includes(item.state) ||
        !(Date.parse(item.last_updated) <= now.getTime())) unsupported('Setting unavailable or invalid: ' + id);
    return { ...item, locked };
  };
  const add = async (key: keyof typeof fields, value: string | number, segment: number | null = null) => {
    const item = await get(entityFor(key, segment)), a = item.attributes;
    const previous = typeof value === 'number' ? Number(item.state) : item.state;
    const allowed = (n: string | number) => typeof n === 'number' ?
      a.min !== undefined && a.max !== undefined && !!a.step && Number.isSafeInteger(n) && n >= a.min && n <= a.max &&
        (n - a.min) % a.step === 0 : a.options?.includes(n);
    const rollback = scope.restoring?.fields.find(f => f.key === key && f.segment === segment);
    if (scope.restoring && (!rollback || Array.isArray(rollback.previous) ||
        typeof rollback.previous !== typeof value || !allowed(rollback.previous))) unsupported('Original setting no longer supported');
    if (!item.state.trim() || !allowed(value) || !allowed(previous)) unsupported('Setting outside live options: ' + key);
    if (segment === null && ['suction','mode','wetness'].includes(key) &&
        String(state.attributes[fields[key]]).toLowerCase().replaceAll(' ', '_') !== String(previous))
      unsupported('Device and setting disagree: ' + key);
    if (item.locked && (key === 'route' || key === 'frequency')) lockedProfileSelectors.push(key);
    profile.fields.push({ key, segment, value, previous, updatedAt: item.last_updated });
  };
  const customized = (await get('switch.jesica_customized_cleaning')).state;
  const smart = await get('select.jesica_cleangenius');
  if (!['on','off'].includes(customized) || smart.state !== 'off' || !smart.attributes.options?.includes('off') || state.attributes.clean_genius === true || state.attributes.scheduled_clean === true)
    unsupported('Cleaning overrides unavailable');
  if (prefs.ordered) {
    const sequence = state.attributes.cleaning_sequence;
    if (!state.last_updated || !Array.isArray(sequence) || !sameIds(sequence, visible) || scope.segments.length < 2 ||
        !scope.segments.every(id => visible.includes(id))) return unsupported('Saved cleaning sequence unavailable');
    const prior = scope.restoring?.fields.find(f => f.key === 'sequence')?.previous;
    if (scope.restoring && (!Array.isArray(prior) || !sameIds(prior, visible))) unsupported('Invalid original cleaning sequence');
    let n = 0;
    const ordered = sequence.map(id => scope.segments.includes(id) ? scope.segments[n++]! : id);
    profile.fields.push({ key: 'sequence', segment: null, previous: sequence, value: ordered, updatedAt: state.last_updated });
  }
  const highWetness = (prefs.wetness ?? 0) > 26 || prefs.profiles?.some(p => (p.settings.wetness ?? 0) > 26);
  if (prefs.wash || highWetness) {
    const frequency = (await get('select.jesica_self_clean_frequency')).state;
    if (!['by_time','by_room','by_area'].includes(frequency)) unsupported('Unknown wash frequency');
    if ((await get('switch.jesica_self_clean')).state !== 'on') unsupported('Automatic mop washing is disabled');
    // Do not let a wetness change silently lower an unrelated wash interval.
    if (highWetness && (frequency !== 'by_area' || prefs.wash && prefs.wash.by !== 'area')) {
      const minutes = frequency === 'by_time' && (!prefs.wash || prefs.wash.by === 'time') ?
        prefs.wash?.minutes ?? Number((await get('number.jesica_self_clean_time')).state) : NaN;
      if (!(minutes >= 10 && minutes <= 20)) unsupported('Wetness may change the wash interval');
    }
    if (prefs.wash) {
      if (frequency !== 'by_' + prefs.wash.by && Number(state.attributes.wetness_level) > 26)
        unsupported('Changing the wash frequency may change the wash interval');
      await add('frequency', 'by_' + prefs.wash.by);
      if (prefs.wash.by === 'area' && prefs.wash.area !== undefined) await add('area', prefs.wash.area);
      if (prefs.wash.by === 'time' && prefs.wash.minutes !== undefined) await add('time', prefs.wash.minutes);
    }
  }
  if (prefs.route) await add('route', prefs.route);
  const customizedRooms = customized === 'on';
  if (customizedRooms && scope.home) unsupported('Saved room settings override global home settings');
  if (prefs.profiles && !customizedRooms) unsupported('Room profiles require available customized cleaning settings');
  if (!customizedRooms && prefs.repeats) {
    if (prefs.lifetime === 'persistent') unsupported('Saved repeats require room profiles');
    profile.repeats = scope.segments.map(() => prefs.repeats!);
  }
  for (const [index, segment] of (customizedRooms ? scope.segments : [null]).entries()) {
    const overrides = prefs.profiles?.find(p => p.room === scope.slugs?.[index])?.settings;
    const settings = { ...prefs, ...overrides };
    if (!settings.mode && !settings.wetness && !settings.suction && !settings.repeats && !prefs.wash) continue;
    const mode = settings.mode ?? (await get(entityFor('mode', segment))).state;
    if (!['sweeping','mopping','sweeping_and_mopping','mopping_after_sweeping'].includes(mode) ||
        mode === 'sweeping' && (settings.wetness || prefs.wash) || mode === 'mopping' && settings.suction ||
        segment !== null && mode === 'mopping_after_sweeping') unsupported('Incompatible cleaning mode');
    if (settings.mode) await add('mode', settings.mode, segment);
    if (settings.suction) await add('suction', settings.suction, segment);
    if (settings.wetness) await add('wetness', settings.wetness, segment);
    if (settings.repeats && customizedRooms) await add('repeats', settings.repeats + 'x', segment);
  }
  return { profile: decode(ProfileSchema, profile, 'profile_snapshot_invalid'),
    ...(lockedProfileSelectors.length ? { lockedProfileSelectors } : {}) };
}

function profileCommand({ key, segment, value }: Field) {
  if (key === 'sequence') return { path: '/api/services/dreame_vacuum/vacuum_set_cleaning_sequence',
    body: { entity_id: VACUUM_ENTITY, cleaning_sequence: value } };
  const entity_id = entityFor(key, segment);
  return typeof value === 'number' ? { path: '/api/services/number/set_value', body: { entity_id, value } } :
    { path: '/api/services/select/select_option', body: { entity_id, option: value } };
}

// Called only by the device owner while it holds a durable, single-use
// restoration claim. A lost acknowledgment or external edit stops the sequence.
export async function restoreProfile(transport: HaTransport, registry: Registry, plan: ExecutePlan, revisions: () => readonly (string | null)[],
  guard: MutationGuard & { capture(sequence: boolean): () => void },
  clock = () => new Date()) {
  const profile = plan.profile;
  if (!profile || profile.preferences.lifetime !== 'temporary' || registry.mapFingerprint !== plan.mapFingerprint ||
      registry.mapBinding.generation !== plan.mapGeneration) throw new Error('Invalid restoration scope');
  const device = createHaDevice(transport, { home: plan.targetKind === 'home', segments: plan.rooms.map(r => r.segmentId), slugs: plan.rooms.map(r => r.slug),
    preferences: profile.preferences, restoring: profile }, clock);
  const changes = changedFields(profile);
  const restored = new Set<number>();
  const confirm = async (applied: number, initial = false) => {
    if (plan.underTestId && (registry.underTest?.id !== plan.underTestId || clock().getTime() >= Date.parse(registry.underTest.expiresAt)))
      throw new Error('Restoration authority expired');
    const live = await device.read(guard);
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
  if (reviewed.home ? reviewed.segments.length !== 0 || reviewed.suction !== undefined || !reviewed.owned && reviewed.control !== undefined || (reviewed.pauseSets?.length ?? 0) !== 0 : !validIds(reviewed.segments)) throw new Error('Reviewed Jessica dispatch scope is invalid');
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
    const { state } = await reader.readState(authority), task = await signal('sensor.jesica_task_status', authority);
    const currentArea = reviewed.control ? await progress('sensor.jesica_cleaned_area', authority) : null;
    const currentTime = reviewed.control ? await progress('sensor.jesica_cleaning_time', authority) : null;
    const chargingStatus = reviewed.control === 'dock' ? await signal('sensor.jesica_charging_status', authority) : null;
    if (chargingStatus && !['not_charging', 'return_to_charge', 'charging', 'charging_completed'].includes(chargingStatus.value)) deny('READ_INVALID', 'verification', 'Jessica charging state is invalid');
    const settings: Settings = {};
    let settingSources: DeviceSnapshot['settingSources'] = null, deviceSuction: string | null = null, options: DeviceSnapshot['options'];
    if (reviewed.suction !== undefined) {
      const rawSuction = state.attributes.suction_level;
      if (typeof rawSuction !== 'string') deny('READ_INVALID', 'verification', 'Jessica device suction is unavailable');
      deviceSuction = decode(SuctionSchema, rawSuction.toLowerCase(), 'device_suction_invalid');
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
    const snapshot = reviewed.preferences ? await readProfile(transport, authority, reviewed, reviewed.preferences,
      state, map.rooms.map(r => r.id), clock()) : undefined;
    if (snapshot && !approved) approved = structuredClone(snapshot.profile);
    return { ...home, ...snapshot, map, status: { observedAt: status.observedAt, sourceUpdatedAt: status.sourceUpdatedAt,
      state: status.state, activeSegments: status.activeSegments, currentSegment: status.currentSegment },
      taskStatus: { state: task.value, observedAt: task.observedAt, sourceUpdatedAt: task.sourceUpdatedAt }, currentArea, currentTime, chargingStatus,
      taskId: null, taskScope: null, ...(options ? { options } : {}), settings, settingSources, deviceSuction,
      error: state.attributes.has_error === false ? null : 'DEVICE_ERROR_OR_UNKNOWN' };
  }, async dispatch(raw, guard) {
    const step = decode(DeviceStepSchema, raw, 'jessica_step_invalid');
    let path: string, body: object;
    if (reviewed.owned) {
      if (step.kind !== 'command' || step.operation !== reviewed.control || step.targetKind !== null || step.repeats ||
          !isDeepStrictEqual(step.segments,reviewed.segments)) throw new Error('Wrong active task');
      const service = { pause:'pause', dock:'return_to_base', stop:'stop' }[step.operation];
      path = '/api/services/vacuum/' + service; body = { entity_id: VACUUM_ENTITY };
    } else if (step.kind === 'setting' && step.name === 'profile') {
      const { key, segment, value } = step.value;
      if (!approved?.fields.some(f => f.key === key && f.segment === segment && isDeepStrictEqual(f.value, value)))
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
