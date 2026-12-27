import Type from 'typebox';
import { isDeepStrictEqual } from 'node:util';
import { decode, freeze } from '../../../integrations/openclaw/benson-routing/core/value.js';
import { deny } from './errors.js';
import { parseReadRequest, parseExecuteRequest, Nonempty, SafeInteger, Positive, type ExecutePlan,
  ProfileSchema, type Profile, type Settings, type Room, type ExecuteRequest } from './schemas.js';
import { authorize, loadPolicy } from './policy.js';
import { assertFreshMap, loadRegistry, requireCapability, reviewedRooms, resolveRoom, resolveRooms, type Registry } from './registry.js';

export interface DomainEvidence { map?: unknown; profile?: unknown; options?: unknown; status?: unknown }
const OptionsSchema = Type.Object({ observedAt: Nonempty, suction: Type.Optional(Type.Array(Type.String())),
  mode: Type.Optional(Type.Array(Type.String())), wetness: Type.Optional(Type.Object({ min: SafeInteger, max: SafeInteger, step: Positive })) });
const ActiveSchema = Type.Object({ activeSegments: Type.Array(Positive, { minItems: 1, uniqueItems: true }) });
const sameRooms = (scope: readonly string[], rooms: readonly Room[]) => scope.length === rooms.length && rooms.every(room => scope.includes(room.slug));
function validateOptions(settings: Settings, raw: unknown, now: Date): void {
  let options;
  try { options = decode(OptionsSchema, raw, 'options_invalid'); }
  catch { return deny('OPTIONS_UNVERIFIED', 'precondition', 'Current setting options are unavailable'); }
  const age = now.getTime() - Date.parse(options.observedAt);
  if (!Number.isFinite(age) || age < 0 || age > 60_000) deny('OPTIONS_UNVERIFIED', 'precondition', 'Current setting options are unavailable');
  if ((settings.suction !== undefined && !options.suction?.includes(settings.suction)) ||
      (settings.mode !== undefined && !options.mode?.includes(settings.mode))) deny('SETTING_UNSUPPORTED', 'precondition', 'Setting option is not currently available');
  if (settings.wetness !== undefined) {
    const range = options.wetness;
    if (!range || range.min > range.max || settings.wetness < range.min || settings.wetness > range.max ||
        (settings.wetness - range.min) % range.step !== 0) deny('SETTING_UNSUPPORTED', 'precondition', 'Wetness is outside current verified entity range');
  }
}
// Launch and archived restoration must agree on the currently authorized target,
// profile and dispatch budget. A trial ID alone does not describe its scope.
function cleanScope(registry: Registry, request: Extract<ExecuteRequest, {operation:'clean'}>, rooms: Room[],
  subject: string, profileEvidence: unknown, now: Date) {
  const scope = registry.underTest, liveScope = scope !== null && now.getTime() < Date.parse(scope.expiresAt);
  let profile: Profile | undefined, homeGeometry: string | undefined, underTestId: string | null = null;
  if (request.target.kind === 'home') {
    const home = registry.capabilities.find(cap => cap.name === 'clean_home');
    if (request.settings === undefined && home?.support === 'verified' && home.reviewedGeometrySha256) {
      homeGeometry = home.reviewedGeometrySha256;
    } else if (liveScope && scope?.capability === 'clean_home' && scope.subject === subject &&
        request.settings === undefined && request.preferences === undefined && home?.support === 'reported') {
      underTestId = scope.id;
      homeGeometry = scope.reviewedGeometrySha256;
    } else deny('CAPABILITY_UNSUPPORTED', 'precondition', 'Home cleaning requires reviewed geometry and authority');
  } else {
    const multi = rooms.length > 1, capName = multi ? 'clean_multi_room' : 'clean_single_room';
    const cap = registry.capabilities.find(item => item.name === capName), first = rooms[0];
    const profileTrial = liveScope && scope?.capability === 'clean_profiles' && scope.subject === subject &&
      cap?.support === 'reported' && isDeepStrictEqual(rooms.map(room => room.slug), scope.rooms) &&
      isDeepStrictEqual(request.preferences, scope.preferences);
    if (profileTrial) underTestId = scope.id;
    const verified = multi ? cap?.verifiedRoomSets?.some(set => sameRooms(set.rooms, rooms)) ||
      registry.capabilities.some(item => item.name === 'clean_reviewed_rooms' && item.support === 'verified') &&
      cap?.support === 'reported' && reviewedRooms(registry, rooms) :
      first !== undefined && cap?.verifiedRooms?.some(item => item.room === first.slug);
    if (!verified && !profileTrial) {
      const scoped = liveScope && scope?.capability === capName && cap?.support === 'reported' &&
        'subject' in scope && scope.subject === subject && request.settings === undefined &&
        ('rooms' in scope ? sameRooms(scope.rooms, rooms) : 'room' in scope && rooms.length === 1 && first?.slug === scope.room);
      if (!scoped || !scope) deny('CAPABILITY_UNSUPPORTED', 'precondition', 'Cleaning target is not verified or in the active canary scope');
      underTestId = scope.id;
    }
  }
  if (request.preferences !== undefined) {
    if (request.settings || underTestId && scope?.capability !== 'clean_profiles') deny('CAPABILITY_UNSUPPORTED', 'precondition', 'Mixed setting or canary scope');
    if (!underTestId) requireCapability(registry, 'clean_profiles', true);
    const prefs = request.preferences;
    if ((!rooms.length && (!homeGeometry || prefs.profiles || prefs.ordered || prefs.repeats)) || !reviewedRooms(registry, rooms) ||
        (prefs.ordered && rooms.length < 2) ||
        (prefs.profiles && (new Set(prefs.profiles.map(p => p.room)).size !== prefs.profiles.length ||
          prefs.profiles.some(p => !rooms.some(r => r.slug === p.room) || !Object.keys(p.settings).length)))) {
      deny('SETTING_UNSUPPORTED', 'precondition', 'Profile must bind only selected reviewed rooms');
    }
    profile = decode(ProfileSchema, profileEvidence, 'profile_evidence_invalid');
    if (underTestId && scope?.capability === 'clean_profiles' &&
        1 + profile.fields.filter(f => !isDeepStrictEqual(f.value, f.previous)).length * (prefs.lifetime === 'temporary' ? 2 : 1) > scope.maxDispatches)
      deny('CAPABILITY_UNSUPPORTED', 'precondition', 'Cleaning and restoration exceed approved dispatch count');
    if (!isDeepStrictEqual(profile.preferences, prefs) || (!profile.fields.length && !profile.repeats) ||
        profile.fields.some(field => field.segment !== null && !rooms.some(room => room.segmentId === field.segment)) ||
        profile.repeats && profile.repeats.length !== rooms.length)
      deny('SETTING_UNVERIFIED', 'precondition', 'Profile has no exact device binding');
  }
  return {profile, homeGeometry, underTestId};
}

export function assertRestorationScope(registry: Registry, plan: ExecutePlan, now: Date) {
  if (plan.operation !== 'clean' || !plan.targetKind || !plan.profile || plan.profile.preferences.lifetime !== 'temporary' ||
      plan.settings || registry.mapFingerprint !== plan.mapFingerprint || registry.mapBinding.generation !== plan.mapGeneration)
    deny('SETTING_UNVERIFIED', 'precondition', 'Invalid restoration scope');
  const target = plan.targetKind === 'home' ? {kind:'home' as const} : {kind:'rooms' as const, rooms:plan.rooms.map(r => r.slug)};
  const rooms = target.kind === 'rooms' ? resolveRooms(registry, target.rooms) : [];
  const current = cleanScope(registry, {operation:'clean', target, preferences:plan.profile.preferences},
    rooms, plan.requesterSubject, plan.profile, now);
  if (current.underTestId !== plan.underTestId || current.homeGeometry !== plan.homeGeometrySha256 ||
      !isDeepStrictEqual(rooms.map(({slug, segmentId}) => ({slug, segmentId})), plan.rooms))
    deny('CAPABILITY_UNSUPPORTED', 'precondition', 'Restoration authority changed');
  return plan.profile;
}

export function createDomainCore(registryConfig: unknown, policyConfig: unknown) {
  const registry = loadRegistry(registryConfig), policy = loadPolicy(policyConfig);
  function prepareRead(raw: unknown, identity: unknown, evidence: DomainEvidence = {}, now = new Date()) {
    const request = parseReadRequest(raw), authorization = authorize(policy, identity, 'read');
    requireCapability(registry, `read_${request.operation}`);
    const room = request.operation === 'room_settings' ? resolveRoom(registry, request.room) : null;
    let inventory: { slug: string; label: string; segmentId: number; enabled: boolean }[] | null = null;
    if (request.operation === 'rooms' || room) {
      assertFreshMap(registry, evidence.map, now);
      if (request.operation === 'rooms') {
        const map = decode(Type.Object({ rooms: Type.Array(Type.Object({ id: Positive, name: Nonempty })) }), evidence.map, 'map_invalid');
        inventory = map.rooms.map(live => {
          const approved = registry.rooms.find(item => item.segmentId === live.id);
          if (!approved) deny('ROOM_MAP_MISMATCH', 'precondition', 'Live room lacks a reviewed registry entry');
          return { slug: approved.slug, label: live.name, segmentId: live.id, enabled: approved.enabled };
        });
      }
    }
    return freeze({ operation: request.operation, room: room?.slug ?? null, roomInventory: inventory,
      capabilityInventory: request.operation === 'capabilities' ? structuredClone(registry.capabilities) : null,
      mapFingerprint: room || request.operation === 'rooms' ? registry.mapFingerprint : null,
      registryVersion: registry.version, policyVersion: authorization.policyVersion, requesterSubject: authorization.subject });
  }
  function prepareExecute(raw: unknown, identity: unknown, evidence: DomainEvidence = {}, now = new Date(),
    owned?: { binding: import('./operation-state.js').OperationCorrelation; paused: boolean }): ExecutePlan {
    const request = parseExecuteRequest(raw), authorization = authorize(policy, identity, 'control');
    const scope = registry.underTest;
    let profile: Profile | undefined, homeGeometry: string | undefined;
    let rooms: Room[] = [], underTestId: string | null = null, roomTaskSignal = false, mapGeneration: string | null = null;
    const liveScope = scope !== null && now.getTime() < Date.parse(scope.expiresAt);
    if (request.operation === 'station') {
      const action = request.target.action, stop = action === 'stop_drying';
      if (!liveScope || scope?.capability !== 'station_action' || scope.subject !== authorization.subject ||
          (stop ? scope.action !== 'start_drying' || scope.maxDispatches !== 2 : scope.action !== action))
        deny('CAPABILITY_UNSUPPORTED','precondition','Station action outside the approved trial');
      mapGeneration = assertFreshMap(registry,evidence.map,now);
      const original = owned?.binding;
      if (stop ? !original || original.plan.stationAction !== 'start_drying' || original.plan.underTestId !== scope.id ||
          original.owner.requesterId !== authorization.subject || original.plan.mapGeneration !== mapGeneration ||
          original.plan.mapFingerprint !== registry.mapFingerprint : !!original)
        deny('NO_ACTIVE_TASK','precondition','Drying identity unavailable');
      return freeze({operation:'station',targetKind:'station',stationAction:action,rooms:[],workflowId:null,settings:null,
        mapFingerprint:registry.mapFingerprint,mapGeneration,registryVersion:registry.version,policyVersion:authorization.policyVersion,
        requesterSubject:authorization.subject,underTestId:scope.id,roomTaskSignal:false,
        ...(original ? {controlOf:original.owner.operationId} : {})});
    }
    if (owned?.binding.plan.operation === 'station') deny('NO_ACTIVE_TASK','precondition','Not a cleaning operation');
    if (request.operation === 'clean') {
      if (request.target.kind === 'rooms') rooms = resolveRooms(registry, request.target.rooms);
      mapGeneration = assertFreshMap(registry, evidence.map, now);
      ({profile, homeGeometry, underTestId} = cleanScope(registry, request, rooms, authorization.subject, evidence.profile, now));
      roomTaskSignal = request.target.kind === 'rooms';
      if (request.settings !== undefined) {
        const first = rooms[0];
        const settingMatch = (room: string, suction: string) => request.target.kind === 'rooms' && rooms.length === 1 &&
          roomTaskSignal && first?.slug === room && Object.keys(request.settings ?? {}).length === 1 && request.settings?.suction === suction;
        const verified = registry.capabilities.find(cap => cap.name === 'clean_settings')?.verifiedSettings?.some(item => settingMatch(item.room, item.settings.suction));
        const scoped = liveScope && scope?.capability === 'clean_settings' &&
          registry.capabilities.find(cap => cap.name === 'clean_settings')?.support === 'reported' && settingMatch(scope.room, scope.settings.suction);
        if (scoped && scope) underTestId = scope.id;
        else if (!verified) requireCapability(registry, 'clean_settings', true);
        validateOptions(request.settings, evidence.options, now);
      }
    } else if (owned) {
      const { binding, paused } = owned, parent = binding.plan, operation = request.operation;
      if (operation === 'resume' || paused && operation === 'pause') deny('VERIFICATION_UNAVAILABLE', 'precondition', 'Same-task resume is unavailable');
      mapGeneration = assertFreshMap(registry, evidence.map, now);
      if (parent.mapGeneration !== mapGeneration || parent.mapFingerprint !== registry.mapFingerprint ||
          parent.underTestId && (!liveScope || parent.underTestId !== scope?.id)) deny('MAP_CHANGED','precondition','Original cleaning scope expired');
      const home = parent.targetKind === 'home';
      rooms = home ? [] : resolveRooms(registry, parent.rooms.map(room => room.slug));
      if (!reviewedRooms(registry, rooms) || !isDeepStrictEqual(parent.rooms, rooms.map(({slug,segmentId}) => ({slug,segmentId}))))
        deny('ROOM_MAP_MISMATCH','precondition','Original rooms changed');
      const cap = registry.capabilities.find(item => item.name === operation);
      const trial = liveScope && scope?.capability === operation && scope.subject === authorization.subject &&
        (home ? 'reviewedGeometrySha256' in scope && scope.reviewedGeometrySha256 === parent.homeGeometrySha256 :
          'rooms' in scope ? sameRooms(scope.rooms, rooms) : 'room' in scope && sameRooms([scope.room], rooms));
      const verified = !home && cap?.support === 'verified' && (rooms.length === 1 ?
        cap.verifiedRooms?.some(item => item.room === rooms[0]!.slug) : cap.verifiedRoomSets?.some(set => sameRooms(set.rooms, rooms)));
      if (!trial && !verified) deny('CAPABILITY_UNSUPPORTED','precondition','Control scope not reviewed');
      return freeze({ operation, controlOf: binding.owner.operationId, ...(paused ? { fromPause: true as const } : {}),
        targetKind: null, rooms: parent.rooms, workflowId: null, settings: null, mapFingerprint: registry.mapFingerprint,
        mapGeneration, registryVersion: registry.version, policyVersion: authorization.policyVersion, requesterSubject: authorization.subject,
        underTestId: trial && scope ? scope.id : null, ...(parent.homeGeometrySha256 ? { homeGeometrySha256:parent.homeGeometrySha256 } : {}), roomTaskSignal: true });
    } else if (request.operation === 'pause' || request.operation === 'dock') {
      mapGeneration = assertFreshMap(registry, evidence.map, now);
      let status;
      try { status = decode(ActiveSchema, evidence.status, 'active_invalid'); }
      catch { return deny('NO_ACTIVE_TASK', 'precondition', 'One reviewed active task is required'); }
      rooms = status.activeSegments.map(segment => {
        const room = registry.rooms.find(item => item.enabled && item.segmentId === segment);
        if (!room) deny('CAPABILITY_UNSUPPORTED', 'precondition', 'Active room is not reviewed'); return room;
      });
      const cap = registry.capabilities.find(item => item.name === request.operation), first = rooms[0];
      const verified = rooms.length === 1 ? cap?.verifiedRooms?.some(item => item.room === first?.slug) : cap?.verifiedRoomSets?.some(set => sameRooms(set.rooms, rooms));
      const canary = liveScope && scope?.capability === request.operation && !('owned' in scope) && 'subject' in scope && scope.subject === authorization.subject &&
        ('rooms' in scope ? sameRooms(scope.rooms, rooms) : 'room' in scope && sameRooms([scope.room], rooms));
      if (!canary) requireCapability(registry, request.operation, true);
      if (!verified && !canary) deny('CAPABILITY_UNSUPPORTED', 'precondition', 'Active task is outside reviewed control scope');
      underTestId = canary && scope ? scope.id : null; roomTaskSignal = true;
    } else requireCapability(registry, request.operation, true);
    return freeze({ ...(profile ? { profile } : {}), operation: request.operation, targetKind: request.operation === 'clean' ? request.target.kind : null,
      rooms: rooms.map(({ slug, segmentId }) => ({ slug, segmentId })), workflowId: null,
      settings: request.operation === 'clean' && request.settings !== undefined ? structuredClone(request.settings) : null,
      mapFingerprint: ['clean', 'pause', 'dock'].includes(request.operation) ? registry.mapFingerprint : null,
      mapGeneration, registryVersion: registry.version, policyVersion: authorization.policyVersion, requesterSubject: authorization.subject,
      underTestId, ...(homeGeometry ? { homeGeometrySha256: homeGeometry, ...(!underTestId ? { reviewedHome: true as const } : {}) } : {}), roomTaskSignal });
  }
  return Object.freeze({ prepareRead, prepareExecute });
}
