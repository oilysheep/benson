import { isDeepStrictEqual } from 'node:util';
import Type, { type Static } from 'typebox';
import { decode, object, plain, fail, freeze, timestamp } from '../../../integrations/openclaw/benson-routing/core/value.js';
import { assertFreshMap, type Registry } from './registry.js';
import { MapSchema, Positive, SafeInteger, Nonempty, ShortcutTaskSchema, type MapEvidence } from './schemas.js';
import { deny } from './errors.js';
import type { ReadData, ReadItem } from './results.js';

export const VACUUM_ENTITY = 'vacuum.jesica_jesica';
// Source-only FC7 policy: freshness of the HA observation, not a claim that
// hardware was independently sampled. No numeric fault semantics are inferred.
export const WARNING_EVENT_MAX_AGE_MS = 30_000;
const WarningEventRequestSchema = object({ schemaVersion: Type.Literal(1), kind: Type.Literal('jessica.warning-event'),
  deviceEntity: Type.String(), state: Type.String(), hasError: Type.Boolean(),
  timeFired: Type.String(), lastUpdated: Type.String() });
/** Reduce only an authenticated native event selected by ingress. Authority and
 * original-frame identity remain outside this domain-owned payload. */
export function prepareJessicaWarningEvent(raw: unknown): string {
  if (!plain(raw) || raw.type !== 'event' || !plain(raw.event) ||
      raw.event.event_type !== 'state_changed' || !plain(raw.event.data)) fail('jessica_warning_event_invalid');
  const event = raw.event, data = raw.event.data, state = data.new_state;
  if (!plain(state) || state.entity_id !== data.entity_id || !plain(state.attributes)) fail('jessica_warning_device_or_signal_invalid');
  return JSON.stringify({ schemaVersion: 1, kind: 'jessica.warning-event', deviceEntity: data.entity_id,
    state: state.state, hasError: state.attributes.has_error, timeFired: event.time_fired, lastUpdated: state.last_updated });
}
/** Only projection v1 is admitted: legacy raw events and unknown versions fail
 * closed. Freshness and device semantics remain this domain's responsibility. */
export function projectJessicaWarningEvent(raw: unknown, registry: Registry, now: number) {
  const input = decode(WarningEventRequestSchema, raw, 'jessica_warning_projection_invalid');
  if (!Number.isSafeInteger(now) || registry.mapBinding.deviceEntity !== VACUUM_ENTITY ||
      input.deviceEntity !== registry.mapBinding.deviceEntity ||
      ['unknown', 'unavailable'].includes(input.state)) fail('jessica_warning_device_or_signal_invalid');
  if (!timestamp(input.timeFired) || !timestamp(input.lastUpdated)) fail('jessica_warning_timestamp_invalid');
  const fired = Date.parse(input.timeFired), updated = Date.parse(input.lastUpdated);
  if (updated > fired || fired > now || now - updated > WARNING_EVENT_MAX_AGE_MS) fail('jessica_warning_evidence_not_fresh');
  return freeze({ kind: 'device-warning' as const, deviceEntity: VACUUM_ENTITY,
    condition: 'device-reports-error' as const, active: input.hasError,
    severity: input.hasError ? 'warning' as const : null,
    observedAt: input.lastUpdated, sourceKind: 'ha_event' as const, taskCorrelation: 'unknown' as const });
}
export const HaEntitySchema = Type.Object({ entity_id: Nonempty, state: Type.String(),
  attributes: Type.Record(Type.String(), Type.Unknown()), last_updated: Type.Optional(Nonempty) });
export type HaEntity = Static<typeof HaEntitySchema>;
export const SENSOR_FIELDS = Object.freeze({ chargingStatus: 'sensor.jesica_charging_status', error: 'sensor.jesica_error',
  lowWaterWarning: 'sensor.jesica_low_water_warning', taskStatus: 'sensor.jesica_task_status', dustBag: 'sensor.jesica_dust_bag_status',
  cleanWaterTank: 'sensor.jesica_clean_water_tank_status', dirtyWaterTank: 'sensor.jesica_dirty_water_tank_status', detergent: 'sensor.jesica_detergent_status',
  mainBrushPercent: 'sensor.jesica_main_brush_left', mainBrushHours: 'sensor.jesica_main_brush_time_left',
  sideBrushPercent: 'sensor.jesica_side_brush_left', sideBrushHours: 'sensor.jesica_side_brush_time_left',
  filterPercent: 'sensor.jesica_filter_left', filterHours: 'sensor.jesica_filter_time_left',
  sensorCarePercent: 'sensor.jesica_sensor_dirty_left', sensorCareHours: 'sensor.jesica_sensor_dirty_time_left',
  totalCleaningMinutes: 'sensor.jesica_total_cleaning_time', cleaningCount: 'sensor.jesica_cleaning_count', totalCleanedArea: 'sensor.jesica_total_cleaned_area',
  currentCleaningMinutes: 'sensor.jesica_cleaning_time', currentCleanedArea: 'sensor.jesica_cleaned_area' });
type Sensor = keyof typeof SENSOR_FIELDS;
type SensorSpec = readonly [Sensor, string | null, 'number' | 'text'];
const MAINTENANCE: readonly SensorSpec[] = [['mainBrushPercent', '%', 'number'], ['mainBrushHours', 'h', 'number'],
  ['sideBrushPercent', '%', 'number'], ['sideBrushHours', 'h', 'number'], ['filterPercent', '%', 'number'], ['filterHours', 'h', 'number'],
  ['sensorCarePercent', '%', 'number'], ['sensorCareHours', 'h', 'number'], ['dustBag', null, 'text'], ['cleanWaterTank', null, 'text'], ['dirtyWaterTank', null, 'text'], ['detergent', null, 'text']];
const STATISTICS: readonly SensorSpec[] = [['totalCleaningMinutes', 'min', 'number'], ['cleaningCount', 'count', 'number'],
  ['totalCleanedArea', 'm²', 'number'], ['currentCleaningMinutes', 'min', 'number'], ['currentCleanedArea', 'm²', 'number']];
export function selectSensors(raw: unknown): ReadonlyMap<string, HaEntity> {
  if (!Array.isArray(raw)) return deny('READ_INVALID', 'verification', 'Home Assistant sensor inventory is invalid');
  const allowed = new Set<string>(Object.values(SENSOR_FIELDS)), selected = new Map<string, HaEntity>();
  for (const value of raw) {
    if (!plain(value) || typeof value.entity_id !== 'string' || !allowed.has(value.entity_id)) continue;
    if (selected.has(value.entity_id)) deny('READ_INVALID', 'verification', 'Duplicate Jessica sensor identity');
    selected.set(value.entity_id, decode(HaEntitySchema, value, 'ha_sensor_invalid'));
  }
  return selected;
}
function sensorEvidence(states: ReadonlyMap<string, HaEntity>, name: Sensor, type: 'number' | 'text', unit: string | null, observedAt: string): ReadItem {
  const entity = states.get(SENSOR_FIELDS[name]), raw = entity?.state, updated = entity?.last_updated ?? null;
  if (entity && (!updated || !Number.isFinite(Date.parse(updated)) || Date.parse(updated) > Date.parse(observedAt))) deny('READ_INVALID', 'verification', 'Invalid sensor source timestamp');
  const unavailable = !entity || raw === 'unknown' || raw === 'unavailable' || raw === null;
  let value: string | number | null = null;
  if (!unavailable) {
    if (typeof raw !== 'string' || !raw.trim() || type === 'text' && raw.length > 80) deny('READ_INVALID', 'verification', 'Invalid sensor value');
    value = type === 'number' ? Number(raw) : raw;
    if (typeof value === 'number' && (!Number.isFinite(value) || value < 0 || unit === '%' && value > 100)) deny('READ_INVALID', 'verification', 'Invalid sensor value');
  }
  return { name, value, unit, availability: unavailable ? 'unavailable' : 'available', sourceUpdatedAt: updated, sourceKind: 'ha_cached_entity' };
}
export const projectHealth = (states: ReadonlyMap<string, HaEntity>, observedAt: string): ReadItem[] =>
  (['chargingStatus', 'error', 'lowWaterWarning', 'taskStatus'] as const).map(name => sensorEvidence(states, name, 'text', null, observedAt));
export function projectSensorCollection(states: ReadonlyMap<string, HaEntity>, operation: string, observedAt: string): ReadItem[] {
  const spec = operation === 'maintenance' ? MAINTENANCE : operation === 'statistics' ? STATISTICS : null;
  if (!spec) return deny('READ_INVALID', 'verification', 'Unsupported sensor collection');
  return spec.map(([name, unit, type]) => sensorEvidence(states, name, type, unit, observedAt));
}
const RawMapSchema = Type.Object({ selected_map_id: Positive, selected_map: Nonempty,
  rooms: Type.Record(Type.String(), Type.Unknown()), shortcuts: Type.Record(Type.String(), Type.Unknown()) });
const RawRoomsSchema = Type.Array(Type.Object({ id: Positive, name: Nonempty }));
const RawShortcutSchema = Type.Object({ id: Positive, map_id: Positive,
  tasks: Type.Array(Type.Array(Type.Object(ShortcutTaskSchema.properties))) });
export function projectMap(raw: unknown, observedAt: string): MapEvidence {
  try {
    const state = decode(HaEntitySchema, raw, 'ha_entity_invalid'), attrs = decode(RawMapSchema, state.attributes, 'ha_map_invalid');
    const rooms = decode(RawRoomsSchema, attrs.rooms[attrs.selected_map], 'ha_rooms_invalid').map(({ id, name }) => ({ id, name }));
    const shortcuts = Object.values(attrs.shortcuts).filter(item => plain(item) && item.map_id === attrs.selected_map_id)
      .map(item => {
        const shortcut = decode(RawShortcutSchema, item, 'ha_shortcut_invalid');
        return { id: shortcut.id, mapId: shortcut.map_id, tasks: shortcut.tasks.map(pass => pass.map(task => ({
          order: task.order, segment_id: task.segment_id, suction_level: task.suction_level, water_volume: task.water_volume,
          cleaning_times: task.cleaning_times, cleaning_mode: task.cleaning_mode, wetness_level: task.wetness_level,
          mopping_settings: task.mopping_settings, cleaning_route: task.cleaning_route, task_type: task.task_type,
        }))) };
      });
    return decode(MapSchema, { observedAt, mapId: attrs.selected_map_id, mapName: attrs.selected_map,
      rooms, shortcuts }, 'ha_map_invalid');
  } catch { return deny('INVALID_MAP', 'precondition', 'Selected Home Assistant map is unavailable'); }
}
const StatusAttributes = Type.Object({ battery: Type.Optional(Type.Union([Type.Null(), Type.Integer({ minimum: 0, maximum: 100 })])),
  active_segments: Type.Optional(Type.Union([Type.Null(), Type.Array(Positive)])), current_segment: Type.Optional(Type.Union([Type.Null(), Positive])) });
export function projectStatus(raw: unknown, observedAt: string): Extract<ReadData, { kind: 'status' }> {
  try {
    const state = decode(HaEntitySchema, raw, 'ha_entity_invalid'), attrs = decode(StatusAttributes, state.attributes, 'ha_status_invalid');
    if (state.last_updated !== undefined && (!Number.isFinite(Date.parse(state.last_updated)) || Date.parse(state.last_updated) > Date.parse(observedAt))) throw new Error('invalid timestamp');
    return { kind: 'status', observedAt, sourceUpdatedAt: state.last_updated ?? null, freshness: 'fresh', state: state.state,
      batteryLevel: attrs.battery ?? null, activeSegments: attrs.active_segments ?? null, currentSegment: attrs.current_segment ?? null,
      sourceKind: 'ha_cached_entity', locationMeaning: state.state === 'docked' ? 'map_localization' : 'reported_current_segment', health: [] };
  } catch { return deny('READ_INVALID', 'verification', 'Home Assistant status values are invalid'); }
}

/** Private completion projection. HA context/task booleans are observations,
 * never an original operation identity or an independent success receipt. */
const CompletionEventSchema = object({ schemaVersion: Type.Literal(1), kind: Type.Literal('jessica.completion-event'),
  deviceEntity: Nonempty, timeFired: Nonempty, lastUpdated: Nonempty, hasError: Type.Boolean(),
  task: object({ value: SafeInteger, sourceReadAt: Nonempty }) });
export function prepareJessicaCompletionEvent(raw: unknown): string {
  if (!plain(raw) || raw.type !== 'event' || !plain(raw.event) || raw.event.event_type !== 'state_changed' ||
    !plain(raw.event.data) || !plain(raw.event.data.new_state)) fail('jessica_completion_event_invalid');
  const event = raw.event, data = event.data;
  if (!plain(data)) fail('jessica_completion_event_invalid');
  const state = data.new_state;
  if (!plain(state) || state.entity_id !== data.entity_id || !plain(state.attributes) ||
    !plain(state.attributes.task_status_device_observation)) fail('jessica_completion_event_invalid');
  const task = state.attributes.task_status_device_observation;
  return JSON.stringify({ schemaVersion: 1, kind: 'jessica.completion-event', deviceEntity: state.entity_id,
    timeFired: event.time_fired, lastUpdated: state.last_updated, hasError: state.attributes.has_error,
    task: { value: task.value, sourceReadAt: task.source_read_at } });
}
export function projectJessicaCompletionEvent(raw: unknown, registry: Registry, now: number) {
  const event = decode(CompletionEventSchema, raw, 'jessica_completion_projection_invalid');
  const times = [event.task.sourceReadAt, event.lastUpdated, event.timeFired];
  if (event.deviceEntity !== registry.mapBinding.deviceEntity || !Number.isSafeInteger(now) ||
    !times.every(timestamp) || Date.parse(times[0]!) > Date.parse(times[1]!) ||
    Date.parse(times[1]!) > Date.parse(times[2]!) || Date.parse(times[2]!) > now ||
    now - Date.parse(times[0]!) > WARNING_EVENT_MAX_AGE_MS) fail('jessica_completion_event_not_current');
  return freeze(event);
}
// Installed Dreame uses minute labels for display and CLEANING_START_TIME for the row timestamp.
export const COMPLETION_HISTORY_ENTITY = 'sensor.jesica_cleaning_history';
const HISTORY_LIMIT = 30; // Installed device history fetch limit.
const isCompletionHistoryTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && Number.isSafeInteger(value * 1000);

export function projectCompletionHistory(raw: unknown, now: number) {
  const entity = decode(HaEntitySchema, raw, 'jessica_history_entity_invalid');
  if (entity.entity_id !== COMPLETION_HISTORY_ENTITY || !timestamp(entity.state) || !timestamp(entity.last_updated) ||
    Date.parse(entity.last_updated) > now) fail('jessica_history_entity_invalid');
  const rows = new Map<number, Readonly<Record<string, unknown>>>();
  // Rows use date/minute keys. Other attributes are HA entity metadata.
  for (const [key, row] of Object.entries(entity.attributes)) {
    if (!/^(?:\d{4}-)?\d{2}-\d{2} \d{2}:\d{2}$/.test(key)) continue;
    if (!plain(row) || !isCompletionHistoryTimestamp(row.timestamp) || row.timestamp * 1000 > Date.parse(entity.last_updated) ||
      rows.has(row.timestamp) || rows.size >= HISTORY_LIMIT) fail('jessica_history_row_invalid');
    rows.set(row.timestamp, freeze(structuredClone(row)));
  }
  // The entity state publishes the timestamp of the first vendor history item.
  if (rows.size === 0 || Math.max(...rows.keys()) !== Date.parse(entity.state) / 1000)
    fail('jessica_history_head_unproven');
  return { rows, updatedAt: Date.parse(entity.last_updated) };
}

const completionFields = {
  level: Type.Enum(['simulated', 'authenticated']), sourceRef: Nonempty, inputId: Nonempty,
  operationId: Nonempty, ownerGeneration: SafeInteger, requestHash: Nonempty, planHash: Nonempty,
  mapId: Positive, mapFingerprint: Nonempty, mapGeneration: Nonempty, segments: Type.Array(Positive, { minItems: 1, maxItems: 1 }),
  start: object({ observedAt: Nonempty, sourceReadAt: Nonempty, positiveProgress: Type.Number({ exclusiveMinimum: 0 }) }),
  terminal: object({ observedAt: Nonempty, sourceReadAt: Nonempty, successful: Type.Boolean(), interrupted: Type.Boolean(),
    historyRef: Nonempty, mapId: Positive, segments: Type.Array(Positive, { minItems: 1, maxItems: 1 }) }) };
const exclusiveProof = object({ ...completionFields, version: Type.Literal('1'),
  identity: object({ kind: Type.Literal('single-active-operation'), sourceGeneration: Nonempty,
    observedFrom: Nonempty, observedThrough: Nonempty, gap: Type.Boolean(), replaced: Type.Boolean(), rebooted: Type.Boolean() }),
});
const inferredIdentity = object({ kind: Type.Literal('inferred-composite'), dispatchedAt: Nonempty,
  serviceAt: Nonempty, nativeStartAt: Nonempty, firstProgressAt: Nonempty, nativeTerminalAt: Nonempty, historyUpdatedAt: Nonempty,
  historyStart: Positive, previousHistoryHead: Positive, area: Type.Number({ exclusiveMinimum: 0 }), minutes: Positive,
  terminalRoomReported: Type.Boolean(), eventArea: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  eventMinutes: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]) });
const inferredProof = object({ ...completionFields, version: Type.Literal('2'), level: Type.Literal('authenticated'), identity: inferredIdentity });
export const JessicaCompletionProofSchema = Type.Union([exclusiveProof, inferredProof]);
export type JessicaCompletionProof = Static<typeof JessicaCompletionProofSchema>;
export function completionIdentityValid(proof: JessicaCompletionProof, createdAt: string): boolean {
  const { start, terminal } = proof;
  if (proof.version === '1') {
    const id = proof.identity;
    return !id.gap && !id.replaced && !id.rebooted && timestamp(id.observedFrom) && timestamp(id.observedThrough) &&
      Date.parse(id.observedFrom) <= Date.parse(createdAt) && Date.parse(id.observedThrough) === Date.parse(terminal.observedAt);
  }
  const id = proof.identity;
  const ordered = (...times: string[]) => times.every((time, n) => timestamp(time) && (!n || Date.parse(times[n-1]!) <= Date.parse(time)));
  return ordered(createdAt, id.dispatchedAt, id.serviceAt, id.nativeStartAt, id.firstProgressAt, start.sourceReadAt, start.observedAt, id.nativeTerminalAt) &&
    ordered(start.observedAt, id.historyUpdatedAt) && id.previousHistoryHead < id.historyStart &&
    id.historyStart >= Math.floor(Date.parse(id.serviceAt) / 1000) && id.historyStart * 1000 <= Date.parse(id.firstProgressAt) &&
    terminalMetricsMatch(id.area, id.minutes, id.eventArea, id.eventMinutes, id.terminalRoomReported) &&
    id.minutes <= Math.ceil((Math.min(Date.parse(id.nativeTerminalAt), Date.parse(id.historyUpdatedAt)) - id.historyStart * 1000) / 60_000) &&
    terminal.historyRef === `ha:${COMPLETION_HISTORY_ENTITY}:${id.historyStart}`;
}
export function verifyJessicaCompletionProof(raw: unknown, event: ReturnType<typeof projectJessicaCompletionEvent>,
  binding: import('./operation-state.js').OperationCorrelation, source: { ref: string; inputId: string },
  startObservedAt: string, registry: Registry) {
  const proof = decode(JessicaCompletionProofSchema, raw, 'jessica_completion_proof_invalid');
  const { start, terminal } = proof;
  const times = [start.sourceReadAt, start.observedAt, terminal.sourceReadAt, terminal.observedAt, startObservedAt, binding.createdAt];
  if (!times.every(timestamp) || event.task.value !== 0 || event.hasError ||
    proof.sourceRef !== source.ref || proof.inputId !== source.inputId || proof.operationId !== binding.owner.operationId ||
    proof.ownerGeneration !== binding.owner.generation || proof.requestHash !== binding.requestHash || proof.planHash !== binding.planHash ||
    !completionIdentityValid(proof, binding.createdAt) || !terminal.successful || terminal.interrupted ||
    proof.mapId !== registry.mapBinding.mapId || proof.mapFingerprint !== binding.plan.mapFingerprint ||
    proof.mapFingerprint !== registry.mapFingerprint || proof.mapGeneration !== binding.plan.mapGeneration ||
    proof.mapGeneration !== registry.mapBinding.generation || terminal.mapId !== proof.mapId ||
    binding.plan.rooms.length !== 1 || proof.segments[0] !== binding.plan.rooms[0]?.segmentId ||
    terminal.segments[0] !== proof.segments[0] ||
    Date.parse(start.sourceReadAt) < Date.parse(binding.createdAt) ||
    Date.parse(start.sourceReadAt) > Date.parse(start.observedAt) ||
    Date.parse(start.observedAt) < Date.parse(startObservedAt) ||
    Date.parse(start.observedAt) >= Date.parse(terminal.sourceReadAt) ||
    Date.parse(terminal.sourceReadAt) > Date.parse(terminal.observedAt) ||
    terminal.sourceReadAt !== event.task.sourceReadAt || terminal.observedAt !== event.timeFired) return null;
  return freeze(proof);
}

// An independent device read after the terminal hint. A terminal event, cached
// docked state or successful history row cannot provide this release evidence.
export const JessicaCompletionReadinessSchema = object({
  deviceEntity: Nonempty, observedAt: Nonempty, sourceReadAt: Nonempty,
  state: Type.Literal('docked'), task: Type.Literal(0),
  charging: Type.Enum(['charging', 'charging_completed']),
  hasError: Type.Literal(false), pendingTask: Type.Literal(false), stationIdle: Type.Literal(true),
});
export type JessicaCompletionReadiness = Static<typeof JessicaCompletionReadinessSchema>;
export function completionReadinessCurrent(value: JessicaCompletionReadiness, deviceEntity: string, terminalAt: string, now: number): boolean {
  return value.deviceEntity === deviceEntity && Number.isSafeInteger(now) &&
    [terminalAt, value.observedAt, value.sourceReadAt].every(timestamp) &&
    Date.parse(terminalAt) < Date.parse(value.sourceReadAt) &&
    Date.parse(value.sourceReadAt) <= Date.parse(value.observedAt) && Date.parse(value.observedAt) <= now &&
    now - Date.parse(value.sourceReadAt) <= WARNING_EVENT_MAX_AGE_MS;
}

// The device publishes rounded history timestamps and minute-labelled rows. The
// match is an inference about one ordinary room request, scoped to notification.
type CleaningHistory = ReturnType<typeof projectCompletionHistory>;
type Dispatch = import('./operation-state.js').Active;
type OwnedRoom = import('./operation-state.js').OperationCorrelation;
type ReadAuthority = import('./ports.js').InvocationAuthority;
type TaskEvent = { at: string; data: Record<string, unknown> };
interface ObservedCleaning {
  mapId: number; dispatch: Dispatch; at: string; segment: number; baseline: CleaningHistory;
  candidate?: readonly [number, Readonly<Record<string, unknown>>];
  candidatePublishedAt?: number;
  invalid: boolean; leaving: boolean; lastRoomReadAt?: number; firstProgressAt?: string; serviceAt?: string; start?: TaskEvent; end?: TaskEvent;
  progress?: { sourceReadAt: string; observedAt: string; area: number; minutes: number };
}
const taskAlias = 'vacuum.jesica';
const oneSegment = (value: unknown, segment: number) => Array.isArray(value) && value.length === 1 && value[0] === segment;
const emptyScope = (value: unknown) => value == null || (Array.isArray(value) && value.length === 0);
const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const otherScope = (data: Record<string, unknown>) => ['active_areas', 'active_points', 'active_cruise_points', 'blocked_segments', 'blocked_rooms']
  .some(key => !emptyScope(data[key]));

function terminalMetricsMatch(area: number, minutes: number, eventArea: unknown, eventMinutes: unknown, roomReported: boolean) {
  if ((eventArea != null && eventArea !== area) || (eventMinutes != null && eventMinutes !== minutes)) return false;
  return roomReported ? eventArea != null || eventMinutes != null : eventArea != null && eventMinutes != null;
}
function recordHistory(run: ObservedCleaning, history: CleaningHistory) {
  const baseline = run.baseline.rows;
  const added = [...history.rows].filter(([key]) => !baseline.has(key));
  const changed = [...baseline].some(([key, row]) => history.rows.has(key) ? !isDeepStrictEqual(row, history.rows.get(key)) :
    !(baseline.size === 30 && added.length === 1 && history.rows.size === 30 && key === Math.min(...baseline.keys())));
  if (changed || added.length > 1 || (run.candidate && !isDeepStrictEqual(run.candidate, added[0]))) run.invalid = true;
  else if (added[0] && !run.candidate) {
    run.candidate = added[0];
    run.candidatePublishedAt = history.updatedAt;
  }
}
function matchingHistory(run: ObservedCleaning, history: CleaningHistory) {
  const { start, end, progress, baseline } = run;
  if (run.invalid || !run.serviceAt || !start || !end || !progress || !run.firstProgressAt || !run.candidate ||
      run.candidatePublishedAt === undefined || run.candidatePublishedAt <= baseline.updatedAt ||
      run.candidatePublishedAt < Date.parse(progress.observedAt)) return null;
  const from = Math.floor(Date.parse(run.serviceAt) / 1000);
  const [key, row] = run.candidate;
  if (!isDeepStrictEqual(row, history.rows.get(key))) return null;
  if (key !== Math.max(...history.rows.keys()) || key < from || key * 1000 > Date.parse(run.firstProgressAt) ||
      row.completed !== true || row.status !== 'Room cleaning' || row.interrupt_reason != null || row.task_interrupt_reason != null || row.interrupted === true || row.abnormal_end === true || otherScope(row) ||
      (row.active_segments != null && !oneSegment(row.active_segments, run.segment)) ||
      (row.saved_map_id != null && row.saved_map_id !== run.mapId) ||
      typeof row.cleaned_area !== 'string' || typeof row.cleaning_time !== 'string') return null;
  const area = /^(\d+(?:\.\d+)?) m²$/.exec(row.cleaned_area), minutes = /^(\d+) min$/.exec(row.cleaning_time);
  if (!area || !minutes) return null;
  const a = Number(area[1]), m = Number(minutes[1]), e = end.data;
  if (!(Number.isFinite(a) && a > 0 && Number.isSafeInteger(m) && m > 0) || progress.area > a || progress.minutes > m ||
      !terminalMetricsMatch(a, m, e.cleaned_area, e.cleaning_time, oneSegment(e.active_segments, run.segment))) return null;
  return { key, area: a, minutes: m, publishedAt: run.candidatePublishedAt };
}

/** One subscription lifetime. A restart drops unfinished inference. An archived
 * send can still settle on an independent fresh readiness read. */
export function createJessicaCompositeSource(registry: Registry, subject: string, now: () => number,
  readEntity: (id: string, authority: ReadAuthority) => Promise<unknown>) {
  let history: CleaningHistory | undefined, authority: ReadAuthority | undefined, run: ObservedCleaning | undefined;
  const lastFired = new Map<string, number>();
  let idle: ReturnType<typeof projectJessicaCompletionEvent> | undefined, readinessRevision = 0;
  const device = registry.mapBinding.deviceEntity;
  let readinessAfter = 0, activityPending = false, activeSeen = false;
  function activityBarrier(at: number) {
    readinessRevision++;
    readinessAfter = Math.max(readinessAfter, at);
  }
  function updateHistory(raw: unknown) {
    const next = projectCompletionHistory(raw, now());
    if (history && (next.updatedAt < history.updatedAt || (next.updatedAt === history.updatedAt && !isDeepStrictEqual(next.rows, history.rows)))) {
      if (run) run.invalid = true;
      return;
    }
    if (run) recordHistory(run, next);
    history = next;
  }
  function observeTask(event: TaskEvent, active: ObservedCleaning) {
    const d = event.data;
    if (otherScope(d) || (!emptyScope(d.active_segments) && !oneSegment(d.active_segments, active.segment)) ||
        d.interrupt_reason != null || d.task_interrupt_reason != null) { active.invalid = true; return; }
    if (d.completed === false) {
      if (d.status !== 'SEGMENT_CLEANING' || !oneSegment(d.active_segments, active.segment) || active.end ||
          (active.start && !isDeepStrictEqual(active.start, event))) active.invalid = true;
      else active.start = event;
      return;
    }
    if (d.completed !== true || (d.status !== 'CHARGING' && d.status !== 'BACK_HOME') || !active.start ||
        Date.parse(event.at) < Date.parse(active.start.at) ||
        ['did', 'cleaning_mode', 'mop_pad'].some(k => active.start!.data[k] != null && d[k] != null && active.start!.data[k] !== d[k])) {
      active.invalid = true; return;
    }
    if (!active.end) { active.end = event; return; }
    const fields = { ...active.end.data };
    for (const key of ['active_segments', 'cleaned_area', 'cleaning_time']) {
      if (emptyScope(d[key])) continue;
      if (!emptyScope(fields[key]) && !isDeepStrictEqual(fields[key], d[key])) active.invalid = true;
      fields[key] = d[key];
    }
    active.end = { at: active.end.at, data: fields };
  }
  function observeVacuum(frame: unknown, at: string, state: Record<string, unknown>, a: Record<string, unknown>) {
    const active = run;
    const task = a.task_status_device_observation;
    idle = undefined; readinessRevision++;
    if (active && (state.state === 'unavailable' || state.state === 'unknown' || state.state === 'paused' || a.has_error !== false ||
        a.scheduled_clean === true || otherScope(a) ||
        (a.selected_map_id != null && a.selected_map_id !== registry.mapBinding.mapId) ||
        (a.selected_map != null && a.selected_map !== registry.mapBinding.mapName) ||
        (!emptyScope(a.active_segments) && !oneSegment(a.active_segments, active.segment)))) active.invalid = true;
    if (active && a.rooms !== undefined) {
      try { assertFreshMap(registry, projectMap(state, at), new Date(at)); }
      catch { active.invalid = true; }
    }
    const sourceReadAt = plain(task) ? task.source_read_at : undefined;
    const freshTask = plain(task) && timestamp(sourceReadAt) && timestamp(state.last_updated) &&
      Date.parse(sourceReadAt) <= Date.parse(state.last_updated) && Date.parse(state.last_updated) <= Date.parse(at) &&
      now() - Date.parse(sourceReadAt) <= WARNING_EVENT_MAX_AGE_MS;
    if (active && state.state === 'cleaning' && freshTask && Date.parse(sourceReadAt) < Date.parse(active.at)) {
      // At room launch HA can report a pause alongside the previous idle device sample.
      const previousIdle = task.value === 0 && a.cleaning_paused === 0 && oneSegment(a.active_segments, active.segment);
      if (active.lastRoomReadAt !== undefined || active.end || (a.paused === true && !previousIdle)) active.invalid = true;
      return;
    }
    if (active && a.paused === true) active.invalid = true;
    if (!freshTask) return;
    const stationMaintenance = state.state === 'cleaning' && active?.end && Date.parse(sourceReadAt) >= Date.parse(active.end.at) &&
      a.docked === true && a.started === false && a.running === false && emptyScope(a.active_segments) && (a.washing === true || a.drying === true);
    if ((state.state === 'docked' || stationMaintenance) && task.value === 0 && a.has_error === false) {
      if (active?.progress) active.leaving = true;
      idle = projectJessicaCompletionEvent(JSON.parse(prepareJessicaCompletionEvent(frame)), registry, now()); return;
    }
    if (!active) return;
    if (state.state === 'returning' && active.progress) active.leaving = true;
    if (state.state !== 'cleaning') return;
    const sampledAt = Date.parse(sourceReadAt);
    if (active.leaving || active.end || (active.lastRoomReadAt !== undefined && sampledAt < active.lastRoomReadAt) || a.selected_map_id !== registry.mapBinding.mapId ||
        !oneSegment(a.active_segments, active.segment) || task.value !== 3) { active.invalid = true; return; }
    active.lastRoomReadAt = sampledAt;
    if (!nonnegative(a.cleaned_area) || !nonnegative(a.cleaning_time)) return;
    if (active.progress && (a.cleaned_area < active.progress.area || a.cleaning_time < active.progress.minutes)) { active.invalid = true; return; }
    if (a.cleaned_area === 0 && a.cleaning_time === 0) return;
    active.firstProgressAt ??= sourceReadAt;
    active.progress = { sourceReadAt, observedAt: at, area: a.cleaned_area, minutes: a.cleaning_time };
  }
  return {
    entityIds: [device, taskAlias, COMPLETION_HISTORY_ENTITY, SENSOR_FIELDS.chargingStatus],
    async onSubscribed(signal: AbortSignal, assertCurrent: () => void) {
      const bound = { signal, assertCurrent };
      const baseline = projectCompletionHistory(await readEntity(COMPLETION_HISTORY_ENTITY, bound), now());
      assertCurrent(); if (!history || history.updatedAt < baseline.updatedAt) history = baseline;
      authority = bound; activityBarrier(now());
    },
    dispatch(active: Dispatch) {
      idle = undefined;
      if (run?.dispatch.operationId === active.operationId) { run.invalid = true; return; }
      run = undefined;
      if (!authority || authority.signal.aborted || !history || active.requesterId !== subject || !timestamp(active.dispatchStartedAt) ||
          active.plan.operation !== 'clean' || active.plan.targetKind !== 'rooms' || active.plan.settings !== null || active.plan.rooms.length !== 1 ||
          history.updatedAt > Date.parse(active.dispatchStartedAt)) return;
      run = { mapId: registry.mapBinding.mapId, dispatch: active, at: active.dispatchStartedAt, segment: active.plan.rooms[0]!.segmentId, baseline: history, invalid: false, leaving: false };
    },
    observeServiceCall(raw: unknown) {
      if (!plain(raw) || !plain(raw.data)) return;
      const d = raw.data;
      if (!['vacuum', 'dreame_vacuum', 'select', 'button', 'switch'].includes(String(d.domain))) return;
      const body = d.service_data, target = plain(body) && body.entity_id;
      const targets = Array.isArray(target) ? target : typeof target === 'string' ? [target] : [];
      if (targets.length && targets.every(id => typeof id === 'string' && id !== 'all' && !id.includes('.jesica'))) return;
      idle = undefined;
      activityBarrier(timestamp(raw.time_fired) ? Date.parse(raw.time_fired) : now()); activityPending = true; activeSeen = false;
      if (!run) return;
      if (!run.serviceAt && timestamp(raw.time_fired) && Date.parse(raw.time_fired) >= Date.parse(run.at) && Date.parse(raw.time_fired) <= now() &&
          plain(raw.context) && typeof raw.context.user_id === 'string' && raw.context.user_id.length > 0 && raw.context.parent_id === null &&
          d.domain === 'dreame_vacuum' && d.service === 'vacuum_clean_segment' && plain(body) &&
          Object.keys(body).length === 2 && body.entity_id === device && body.segments === run.segment) {
        run.serviceAt = raw.time_fired;
      } else run.invalid = true;
    },
    prepareRequest(frame: unknown): string | null {
      if (!plain(frame) || !plain(frame.event) || !plain(frame.event.data) || !timestamp(frame.event.time_fired)) fail('jessica_completion_event_invalid');
      const event = frame.event, d = event.data, at = event.time_fired;
      if (!plain(d) || !timestamp(at) || Date.parse(at) > now()) fail('jessica_completion_event_invalid');
      if (typeof d.entity_id !== 'string') fail('jessica_completion_event_invalid');
      const key = `${event.event_type}/${d.entity_id}`, fired = Date.parse(at);
      if (run && fired < (lastFired.get(key) ?? 0)) run.invalid = true;
      lastFired.set(key, fired);
      if (event.event_type === 'dreame_vacuum_task_status') {
        if (d.entity_id !== taskAlias) return null;
        const afterBarrier = fired >= readinessAfter;
        activityBarrier(fired);
        if (d.completed === false) { idle = undefined; activityPending = true; activeSeen = afterBarrier; }
        else if (activeSeen && afterBarrier && d.completed === true && (d.status === 'CHARGING' || d.status === 'BACK_HOME')) {
          activityPending = false; activeSeen = false;
        } else if (d.completed !== true) { activityPending = true; activeSeen = false; }
        if (run) {
          if (Date.parse(at) < Date.parse(run.at) || now() - Date.parse(at) > WARNING_EVENT_MAX_AGE_MS) run.invalid = true;
          else observeTask({ at, data: d }, run);
        }
      } else if (event.event_type === 'state_changed' && d.entity_id === COMPLETION_HISTORY_ENTITY) {
        updateHistory(d.new_state);
      } else if (event.event_type === 'state_changed' && d.entity_id === SENSOR_FIELDS.chargingStatus) {
        readinessRevision++;
      } else if (event.event_type === 'state_changed' && d.entity_id === device) {
        const state = d.new_state;
        if (!plain(state) || state.entity_id !== device || !plain(state.attributes)) fail('jessica_completion_event_invalid');
        observeVacuum(frame, at, state, state.attributes);
      } else return null;
      if (!idle || now() - Date.parse(idle.task.sourceReadAt) > WARNING_EVENT_MAX_AGE_MS) return null;
      return JSON.stringify(idle);
    },
    async readEvidence(input: { request: string; source: { ref: string; inputId: string } }, binding: OwnedRoom, verifiedStartAt: string | null | undefined) {
      const active = run;
      if (!authority || !active || !verifiedStartAt || active.dispatch.operationId !== binding.owner.operationId ||
          active.dispatch.resourceGeneration !== binding.owner.generation || active.dispatch.requestHash !== binding.requestHash ||
          active.dispatch.planHash !== binding.planHash || !active.serviceAt || !active.start || !active.end || !active.firstProgressAt || !active.progress || !history ||
          !matchingHistory(active, history)) return null;
      const event = projectJessicaCompletionEvent(JSON.parse(input.request), registry, now());
      const snapshot = projectCompletionHistory(await readEntity(COMPLETION_HISTORY_ENTITY, authority), now());
      recordHistory(active, snapshot);
      const match = matchingHistory(active, snapshot), progress = active.progress, end = active.end;
      if (!match || Date.parse(progress.observedAt) < Date.parse(verifiedStartAt) || Date.parse(progress.observedAt) >= Date.parse(event.task.sourceReadAt)) return null;
      const proof: JessicaCompletionProof = { version: '2', level: 'authenticated', sourceRef: input.source.ref, inputId: input.source.inputId,
        operationId: binding.owner.operationId, ownerGeneration: binding.owner.generation, requestHash: binding.requestHash, planHash: binding.planHash,
        identity: { kind: 'inferred-composite', dispatchedAt: active.at, serviceAt: active.serviceAt, nativeStartAt: active.start.at,
          firstProgressAt: active.firstProgressAt, nativeTerminalAt: end.at, historyUpdatedAt: new Date(match.publishedAt).toISOString(), historyStart: match.key,
          previousHistoryHead: Math.max(...active.baseline.rows.keys()), area: match.area, minutes: match.minutes,
          terminalRoomReported: oneSegment(end.data.active_segments, active.segment),
          eventArea: nonnegative(end.data.cleaned_area) ? end.data.cleaned_area : null,
          eventMinutes: nonnegative(end.data.cleaning_time) ? end.data.cleaning_time : null },
        mapId: registry.mapBinding.mapId, mapFingerprint: registry.mapFingerprint, mapGeneration: registry.mapBinding.generation, segments: [active.segment],
        start: { observedAt: progress.observedAt, sourceReadAt: progress.sourceReadAt, positiveProgress: Math.max(progress.area, progress.minutes) },
        terminal: { observedAt: event.timeFired, sourceReadAt: event.task.sourceReadAt, successful: true, interrupted: false,
          historyRef: `ha:${COMPLETION_HISTORY_ENTITY}:${match.key}`, mapId: registry.mapBinding.mapId, segments: [active.segment] } };
      function assertCurrent(candidate: unknown) {
        authority!.assertCurrent();
        if (run !== active || !history || !isDeepStrictEqual(snapshot.rows, history.rows) || !matchingHistory(active!, history) ||
            !isDeepStrictEqual(proof, candidate)) fail('jessica_completion_witness_changed');
      }
      assertCurrent(proof); return { proof: freeze(proof), assertCurrent };
    },
    async readReadiness() {
      if (!authority || activityPending) return null;
      const revision = readinessRevision;
      const [vacuum, charge] = await Promise.all([readEntity(device, authority), readEntity(SENSOR_FIELDS.chargingStatus, authority)]);
      const observedAt = new Date(now()).toISOString();
      if (activityPending || revision !== readinessRevision || !plain(vacuum) || vacuum.entity_id !== device || vacuum.state !== 'docked' || !plain(vacuum.attributes) ||
          !plain(charge) || charge.entity_id !== SENSOR_FIELDS.chargingStatus || !timestamp(charge.last_updated) || Date.parse(charge.last_updated) > now() || !['charging', 'charging_completed'].includes(String(charge.state))) return null;
      const a = vacuum.attributes, t = a.task_status_device_observation;
      if (!plain(t) || t.value !== 0 || !timestamp(t.source_read_at) || !timestamp(vacuum.last_updated) ||
          Date.parse(t.source_read_at) <= readinessAfter || Date.parse(t.source_read_at) > Date.parse(vacuum.last_updated) || Date.parse(vacuum.last_updated) > now() ||
          a.docked !== true || a.has_error !== false || a.error !== 'No error' || a.cleaning_paused !== 0 || !emptyScope(a.active_segments) ||
          a.selected_map_id !== registry.mapBinding.mapId || !Array.isArray(a.schedule) || a.schedule.length ||
          ['started','paused','running','returning','washing','washing_paused','drying','returning_to_wash','returning_to_wash_paused','returning_paused','scheduled_clean'].some(k => a[k] !== false)) return null;
      const observation = { deviceEntity: device, observedAt, sourceReadAt: t.source_read_at, state: 'docked', task: 0,
        charging: charge.state, hasError: false, pendingTask: false, stationIdle: true };
      return { observation, assertCurrent(value: JessicaCompletionReadiness) {
        authority!.assertCurrent();
        if (activityPending || readinessRevision !== revision || !isDeepStrictEqual(value, observation)) fail('jessica_readiness_changed');
      } };
    },
  };
}
