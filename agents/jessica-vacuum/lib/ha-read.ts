import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Type, { type Static } from 'typebox';
import { decode, object, plain, fail, freeze, timestamp } from '../../../integrations/openclaw/benson-routing/core/value.js';
import { assertFreshMap, reviewedRooms, type Registry } from './registry.js';
import { changedFields, sampledLocks, CLEAN_START_WINDOW_MS } from './verification.js';
import { MapSchema, Positive, SafeInteger, Nonempty, ShortcutTaskSchema, RECENT_HISTORY_LIMIT, type MapEvidence,
  ScheduleEntry, switchKeys, RecoveryKinds, DEVICE_LIST_LIMIT, StationSample, StationStart, stationState } from './schemas.js';
import { deny } from './errors.js';
import type { HistorySummary, Observation, ReadData, ReadItem } from './results.js';

export const VACUUM_ENTITY = 'vacuum.jesica_jesica';
// Dreame v2.0.0b23 excludes WARNING_ERROR_CODE from has_error. Use the
// integration's public attribute names. Two mop rotation codes share a name.
const deviceWarnings = ['Remove mop','Mop removed','Clean mop pad','Blocked','Water tank dry','Mop pad stop rotate',
  'Station disconnected','Dust bag full','Self test failed','Low battery turn off','No tank box','Water box empty',
  'Filter blocked','Check mop install','Wash failed','Laser','Battery low','Slippery floor',
  'Onboard water tank empty','Onboard dirty water tank full'] as const;
const waterWarnings = ['No water left','No water left after clean','No water for clean','Low water','Tank not installed'] as const;
export type JessicaWarning = typeof deviceWarnings[number] | typeof waterWarnings[number] | 'Brush';
export const waterWarning = (name:string) => waterWarnings.some(value => value === name);
export const FaultConditionSchema = Type.Union([Type.Enum([...deviceWarnings,...waterWarnings,'Brush','device']),
  Type.String({pattern:'^device-[a-f0-9]{64}$'})]);

export function deviceWarningsAt(state:unknown, a:Record<string,unknown>) {
  const conditions = new Set<string>();
  const known = (name:unknown): name is typeof deviceWarnings[number] => deviceWarnings.some(value => value === name);
  if (known(a.error)) conditions.add(a.error);
  else if (a.has_error === true) {
    // Only the flag authorizes an unlisted error. Never relay provider text.
    const name = a.error;
    conditions.add(name === 'Brush' ? name : typeof name === 'string' && name && name !== 'No error'
      ? 'device-' + createHash('sha256').update(name).digest('hex') : 'device');
  }
  // The provider's error and has_error describe only the first fault.
  if (plain(a.faults)) for (const [code,name] of Object.entries(a.faults)) {
    if (Number.isSafeInteger(Number(code)) && Number(code) > 0 && String(Number(code)) === code &&
        (known(name) || name === 'Brush')) conditions.add(name);
  }
  if (typeof a.low_water_warning === 'string' && waterWarning(a.low_water_warning)) conditions.add(a.low_water_warning);
  const waterInactive = a.low_water === undefined || a.low_water === false;
  const waterClear = a.low_water_warning === 'No warning' && waterInactive;
  const clear = !conditions.size && a.has_error === false && a.error === 'No error' && state !== 'error' &&
    (a.faults === undefined || plain(a.faults) && !Object.keys(a.faults).length) &&
    (waterClear || a.low_water_warning === undefined && waterInactive);
  const paused = a.running === false && (a.paused === true || a.washing_paused === true ||
    a.returning_paused === true || a.returning_to_wash_paused === true);
  return {conditions:[...conditions].sort(), clear, waterClear, paused};
}

export const WARNING_EVENT_MAX_AGE_MS = 30_000;
const WarningEventRequestSchema = object({ schemaVersion: Type.Literal(2), kind: Type.Literal('jessica.warning-event'),
  deviceEntity: Type.String(), state: Type.String(), hasError: Type.Boolean(),
  conditions: Type.Array(FaultConditionSchema), clear:Type.Boolean(), waterClear:Type.Boolean(), paused:Type.Boolean(),
  timeFired: Type.String(), lastUpdated: Type.String() });
/** Reduce only an authenticated native event selected by ingress. Authority and
 * original-frame identity remain outside this domain-owned payload. */
export function prepareJessicaWarningEvent(raw: unknown): string {
  if (!plain(raw) || raw.type !== 'event' || !plain(raw.event) ||
      raw.event.event_type !== 'state_changed' || !plain(raw.event.data)) fail('jessica_warning_event_invalid');
  const event = raw.event, data = raw.event.data, state = data.new_state;
  if (!plain(state) || state.entity_id !== data.entity_id || !plain(state.attributes)) fail('jessica_warning_device_or_signal_invalid');
  return JSON.stringify({ schemaVersion: 2, kind: 'jessica.warning-event', deviceEntity: data.entity_id,
    state: state.state, hasError: state.attributes.has_error,
    ...deviceWarningsAt(state.state,state.attributes),
    timeFired: event.time_fired, lastUpdated: state.last_updated });
}
/** Ephemeral projection. Raw events and unsupported versions fail closed. */
export function projectJessicaWarningEvent(raw: unknown, registry: Registry, now: number) {
  const input = decode(WarningEventRequestSchema, raw, 'jessica_warning_projection_invalid');
  if (!Number.isSafeInteger(now) || registry.mapBinding.deviceEntity !== VACUUM_ENTITY ||
      input.deviceEntity !== registry.mapBinding.deviceEntity ||
      !input.state || ['unknown', 'unavailable'].includes(input.state) ||
      input.clear && (input.state === 'error' || input.hasError || input.conditions.length) ||
      input.hasError && !input.conditions.length) fail('jessica_warning_device_or_signal_invalid');
  if (!timestamp(input.timeFired) || !timestamp(input.lastUpdated)) fail('jessica_warning_timestamp_invalid');
  const fired = Date.parse(input.timeFired), updated = Date.parse(input.lastUpdated);
  if (updated > fired || fired > now || now - updated > WARNING_EVENT_MAX_AGE_MS) fail('jessica_warning_evidence_not_fresh');
  const active = input.conditions.length > 0;
  return freeze({ kind: 'device-warning' as const, deviceEntity: VACUUM_ENTITY,
    conditions: input.conditions, active, clear:input.clear, waterClear:input.waterClear, paused:input.paused,
    severity: active ? 'warning' as const : null,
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
export function selectSensors(raw: unknown, includeHistory = false): ReadonlyMap<string, HaEntity> {
  if (!Array.isArray(raw)) return deny('READ_INVALID', 'verification', 'Home Assistant sensor inventory is invalid');
  const allowed = new Set<string>(Object.values(SENSOR_FIELDS)), selected = new Map<string, HaEntity>();
  if (includeHistory) allowed.add(COMPLETION_HISTORY_ENTITY);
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
  // A mapped unit covers an omitted HA attribute, never a contradictory one.
  const nativeUnit = entity?.attributes.unit_of_measurement;
  // Dreame's UNIT_TIMES is the native spelling of the canonical count unit.
  const reportedUnit = nativeUnit === 'x' ? 'count' : nativeUnit;
  const unavailable = !entity || raw === 'unknown' || raw === 'unavailable' || raw === null ||
    (reportedUnit != null && reportedUnit !== unit);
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
  active_segments: Type.Optional(Type.Union([Type.Null(), Type.Array(Positive)])), current_segment: Type.Optional(Type.Union([Type.Null(), Type.Literal(0), Positive])) });
export function projectStatus(raw: unknown, observedAt: string, purpose: 'read' | 'action' = 'action'): Extract<ReadData, { kind: 'status'; sourceKind: 'ha_cached_entity' }> {
  try {
    const state = decode(HaEntitySchema, raw, 'ha_entity_invalid'), attrs = decode(StatusAttributes, state.attributes, 'ha_status_invalid');
    // Dreame reports zero when it cannot localize. Preserve the stricter action snapshot.
    if (attrs.current_segment === 0 && purpose !== 'read') throw new Error('missing action location');
    if (state.last_updated !== undefined && (!Number.isFinite(Date.parse(state.last_updated)) || Date.parse(state.last_updated) > Date.parse(observedAt))) throw new Error('invalid timestamp');
    return { kind: 'status', observedAt, sourceUpdatedAt: state.last_updated ?? null, freshness: 'fresh', state: state.state,
      batteryLevel: attrs.battery ?? null, activeSegments: attrs.active_segments ?? null, currentSegment: attrs.current_segment || null,
      sourceKind: 'ha_cached_entity', locationMeaning: state.state === 'docked' ? 'map_localization' : 'reported_current_segment', health: [] };
  } catch { return deny('READ_INVALID', 'verification', 'Home Assistant status values are invalid'); }
}

export function requireReportedState(state: HaEntity) {
  if (!state.last_updated || !['idle', 'cleaning', 'returning', 'paused', 'docked', 'stopped', 'error'].includes(state.state))
    deny('READ_UNAVAILABLE', 'verification', 'Device metadata is unavailable');
}

/** An empty cached schedule is not proof that no device jobs exist. */
export function projectSchedules(state: HaEntity) {
  requireReportedState(state);
  const entries = state.attributes.schedule;
  if (!Array.isArray(entries) || entries.length > DEVICE_LIST_LIMIT) return null;
  try {
    return entries.map(item => {
      if (!plain(item) || item.enabled && item.invalid) throw new Error('invalid schedule');
      const { time, enabled, invalid, once } = item;
      return decode(ScheduleEntry, { time, enabled, invalid, once }, 'invalid_schedule');
    });
  } catch { return null; }
}

function selectedSavedMap(state: HaEntity, map: MapEvidence) {
  const maps = state.attributes.maps;
  if (!Array.isArray(maps)) return null;
  const selected = maps.filter(plain).filter(item => item.id === map.mapId);
  return selected.length === 1 && selected[0]?.name === map.mapName ? selected[0] : null;
}

/** Dreame's recovery names include locale-dependent dates. Expose only indexed types. */
export function projectBackups(state: HaEntity, map: MapEvidence) {
  const entries = selectedSavedMap(state, map)?.recovery_map;
  if (!Array.isArray(entries) || entries.length > DEVICE_LIST_LIMIT) return null;
  const kinds: (typeof RecoveryKinds[number])[] = [];
  for (const [i, entry] of entries.entries()) {
    const kind = RecoveryKinds.find(name => typeof entry === 'string' && entry.endsWith(': Map' + (i + 1) + ' (' + name + ')'));
    if (!kind) return null;
    kinds.push(kind);
  }
  return kinds;
}

/** The robot position comes from the current map, which can differ from the selected saved map. */
export function projectLocation(state: HaEntity, observedAt: string, map: MapEvidence) {
  const status = projectStatus(state, observedAt, 'read'), attrs = state.attributes;
  if (!status.sourceUpdatedAt) return null;
  if (status.state === 'docked') return attrs.docked === false || status.activeSegments?.length ? null : 'dock' as const;
  if (!['idle', 'cleaning', 'returning', 'paused', 'error'].includes(status.state) || attrs.docked === true ||
      !status.currentSegment || attrs.has_temporary_map !== false || !Array.isArray(attrs.maps) ||
      typeof attrs.selected_map_index !== 'number' || !Number.isSafeInteger(attrs.selected_map_index) || attrs.selected_map_index <= 0) return null;
  const current = attrs.maps.filter(item => plain(item) && item.index === attrs.selected_map_index);
  return current.length === 1 && current[0] === selectedSavedMap(state, map) &&
    map.rooms.some(room => room.id === status.currentSegment) ? status.currentSegment : null;
}

/** Private completion projection. HA context/task booleans are observations,
 * never an original operation identity or an independent success receipt. */
const CompletionEventSchema = object({ schemaVersion: Type.Literal(1), kind: Type.Literal('jessica.completion-event'),
  deviceEntity: Nonempty, timeFired: Nonempty, lastUpdated: Nonempty, hasError: Type.Boolean(),
  task: object({ value: SafeInteger, sourceReadAt: Nonempty }) });
export const COMPLETION_HISTORY_ENTITY = 'sensor.jesica_cleaning_history';
const HistoryEventSchema = object({ schemaVersion: Type.Literal(1), kind: Type.Literal('jessica.history-event'),
  entity: Type.Literal(COMPLETION_HISTORY_ENTITY), timeFired: Nonempty, lastUpdated: Nonempty });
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
  if (plain(raw) && raw.kind === 'jessica.history-event') {
    const event = decode(HistoryEventSchema, raw, 'jessica_history_event_invalid');
    if (!timestamp(event.lastUpdated) || !timestamp(event.timeFired) || Date.parse(event.lastUpdated) > Date.parse(event.timeFired) ||
        Date.parse(event.timeFired) > now || now - Date.parse(event.lastUpdated) > WARNING_EVENT_MAX_AGE_MS) fail('jessica_history_event_not_current');
    return freeze(event);
  }
  const event = decode(CompletionEventSchema, raw, 'jessica_completion_projection_invalid');
  const times = [event.task.sourceReadAt, event.lastUpdated, event.timeFired];
  if (event.deviceEntity !== registry.mapBinding.deviceEntity || !Number.isSafeInteger(now) ||
    !times.every(timestamp) || Date.parse(times[0]!) > Date.parse(times[1]!) ||
    Date.parse(times[1]!) > Date.parse(times[2]!) || Date.parse(times[2]!) > now ||
    now - Date.parse(times[0]!) > WARNING_EVENT_MAX_AGE_MS) fail('jessica_completion_event_not_current');
  return freeze(event);
}
// Installed Dreame uses minute labels for display and CLEANING_START_TIME for the row timestamp.
export const HISTORY_LIMIT = 30; // Installed device history fetch limit.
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

// The integration keeps at most 30 starts and keys them by local minute. Even
// a fresh non-full page cannot prove complete coverage of a calendar day.
export function projectCleaningHistory(raw: unknown, window: HistorySummary['window'], observedAt: string):
  { history: HistorySummary; sourceUpdatedAt: string | null } {
  let page;
  try { page = projectCompletionHistory(raw, Date.parse(observedAt)); }
  catch { return { history: { window, coverage: 'unavailable' }, sourceUpdatedAt: null }; }
  const sourceUpdatedAt = new Date(page.updatedAt).toISOString();
  const quantity = (value: unknown, pattern: RegExp) => {
    const n = typeof value === 'string' ? Number(pattern.exec(value)?.[1]) : NaN;
    return Number.isSafeInteger(n) ? n : null;
  };
  const rows = [...page.rows].sort(([a],[b]) => b - a).map(([seconds, row]) => {
    const minutes = quantity(row.cleaning_time, /^(\d+) min$/u);
    const consistent = historyDurationFits(seconds * 1000, page.updatedAt, minutes);
    return {
      startedAt: new Date(seconds * 1000).toISOString(),
      completed: consistent && typeof row.completed === 'boolean' ? row.completed : null,
      areaM2: consistent ? quantity(row.cleaned_area, /^(\d+) m²$/u) : null,
      minutes: consistent ? minutes : null,
      linked: row.multiple_cleaning_time != null,
    };
  });
  if (window === 'recent') {
    const entries = rows.slice(0, RECENT_HISTORY_LIMIT).map(({ linked, ...entry }) => entry);
    return { sourceUpdatedAt, history: { window, coverage: 'partial', entries } };
  }
  const localDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' });
  const today = localDay.format(Date.parse(observedAt));
  let completed = 0, areaM2 = 0, minutes = 0;
  for (const row of rows) {
    // A linked or unfinished row cannot independently add to the subtotal.
    if (!row.completed || row.linked || row.areaM2 === null || row.minutes === null ||
        localDay.format(Date.parse(row.startedAt)) !== today) continue;
    completed++;
    areaM2 += row.areaM2;
    minutes += row.minutes;
  }
  return { sourceUpdatedAt, history: completed && Number.isSafeInteger(areaM2) && Number.isSafeInteger(minutes)
    ? { window, coverage: 'partial', completed, areaM2, minutes } : { window, coverage: 'unavailable' } };
}

const completionFields = {
  level: Type.Enum(['simulated', 'authenticated']), sourceRef: Nonempty, inputId: Nonempty,
  operationId: Nonempty, ownerGeneration: SafeInteger, requestHash: Nonempty, planHash: Nonempty,
  mapId: Positive, mapFingerprint: Nonempty, mapGeneration: Nonempty, segments: Type.Array(Positive, { minItems: 1, maxItems: 1 }),
  terminal: object({ observedAt: Nonempty, sourceReadAt: Nonempty, successful: Type.Boolean(), interrupted: Type.Boolean(),
    historyRef: Nonempty, mapId: Positive, segments: Type.Array(Positive, { minItems: 1, maxItems: 1 }) }) };
const progressStart = object({ observedAt: Nonempty, sourceReadAt: Nonempty, positiveProgress: Type.Number({ exclusiveMinimum: 0 }) });
const exclusiveProof = object({ ...completionFields, start: progressStart, version: Type.Literal('1'),
  identity: object({ kind: Type.Literal('single-active-operation'), sourceGeneration: Nonempty,
    observedFrom: Nonempty, observedThrough: Nonempty, gap: Type.Boolean(), replaced: Type.Boolean(), rebooted: Type.Boolean() }),
});
const inferredIdentity = object({ kind: Type.Literal('inferred-composite'), dispatchedAt: Nonempty,
  serviceAt: Nonempty, nativeStartAt: Nonempty, firstProgressAt: Nonempty, nativeTerminalAt: Nonempty, historyUpdatedAt: Nonempty,
  historyStart: Positive, previousHistoryHead: Positive, area: Type.Number({ exclusiveMinimum: 0 }), minutes: Positive,
  terminalRoomReported: Type.Boolean(), eventArea: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  eventMinutes: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]) });
const inferredProof = object({ ...completionFields, start: progressStart, version: Type.Literal('2'), level: Type.Literal('authenticated'), identity: inferredIdentity });
const observedRoom = Type.Array(Positive, { minItems: 1, maxItems: 1 });
const historyProof = object({ ...completionFields, version: Type.Literal('3'), level: Type.Literal('authenticated'),
  start: object({ observedAt: Nonempty, segments: observedRoom }),
  identity: object({ kind: Type.Literal('inferred-room-history'), dispatchedAt: Nonempty, historyStart: Positive,
    previousHistoryHead: Positive, historySegment: Type.Union([Positive, Type.Null()]), minutes: Type.Union([SafeInteger, Type.Null()]) }),
});
// The extra scope comes from a verified launch and an observed matching HA
// command. History alone carries neither segment IDs nor the saved map.
const scopeSegments = Type.Array(Positive, { uniqueItems: true });
const scopedHistory = object({ ...completionFields, version: Type.Literal('4'), level: Type.Literal('authenticated'),
  segments: scopeSegments, terminal: object({ ...completionFields.terminal.properties, segments: scopeSegments }),
  start: object({ observedAt: Nonempty, segments: scopeSegments, geometry: Type.Union([Nonempty,Type.Null()]) }),
  identity: object({ ...historyProof.properties.identity.properties, kind: Type.Literal('inferred-cleaning-history'),
    serviceAt: Nonempty, historySegment: Type.Null() }) });
// A negative outcome is a notification witness, never a successful completion.
// Old readers reject this proof even though the surrounding grant is unchanged.
const unsuccessfulHistory = object({ ...scopedHistory.properties, version: Type.Literal('5'),
  outcome: Type.Enum(['failed','interrupted','uncertain']),
  terminal: object({ ...scopedHistory.properties.terminal.properties, successful: Type.Literal(false) }) });
const observedEnd = object({ ...unsuccessfulHistory.properties, outcome:Type.Enum(['interrupted','uncertain']),
  terminal:object({ ...unsuccessfulHistory.properties.terminal.properties, historyRef: Type.Null() }),
  identity:object({ kind:Type.Literal('observed-end'), control:Type.Union([Type.Null(),object({id:Nonempty,at:Nonempty})]) }) });
// A witnessed room end can settle custody while coverage remains uncertain.
const verifiedRoomEnd = object({ ...observedEnd.properties, outcome: Type.Literal('uncertain'), segments: observedRoom,
  start: object({observedAt: Nonempty, segments: observedRoom, geometry: Type.Null()}),
  terminal: object({...observedEnd.properties.terminal.properties, segments: observedRoom, interrupted: Type.Literal(false)}),
  identity: object({kind: Type.Literal('verified-room-end'), dispatchedAt: Nonempty, serviceAt: Nonempty, nativeStartAt: Nonempty,
    returnAt: Nonempty, chargingAt: Nonempty, corroboration: Type.Enum(['segment-docking-paused','station-work']), corroboratedAt: Nonempty}) });
// A directional station cycle has no room or cleaning-history row. Preserve
// the service, observed transition and later idle as separate evidence.
const stationCycle = object({ ...scopedHistory.properties, version: Type.Literal('6'),
  start: object({observedAt:Nonempty, sourceReadAt:Nonempty, geometry:Type.Null()}),
  terminal: object({...scopedHistory.properties.terminal.properties, historyRef:Type.Null(),
    successful:Type.Literal(true), interrupted:Type.Literal(false)}),
  identity: object({kind:Type.Literal('station-cycle'),action:StationStart,dispatchedAt:Nonempty,serviceAt:Nonempty,
    control:observedEnd.properties.identity.properties.control, stopServiceAt: Type.Union([Type.Null(),Nonempty])}) });
export const JessicaCompletionProofSchema = Type.Union([exclusiveProof, inferredProof, historyProof, scopedHistory, unsuccessfulHistory, observedEnd, verifiedRoomEnd, stationCycle]);
export type JessicaCompletionProof = Static<typeof JessicaCompletionProofSchema>;
function historyDurationFits(rowStart: number, published: number, minutes: number | null) {
  // The history reports whole start seconds and whole elapsed minutes.
  return rowStart <= published &&
    (minutes === null || (minutes >= 0 && minutes <= Math.ceil((published - rowStart) / 60_000)));
}
function historyWindow(dispatchedAt: string, historyStart: number, publishedAt: string, minutes: number | null) {
  const rowStart = historyStart * 1000;
  return Number.isSafeInteger(rowStart) && historyStart >= Math.floor(Date.parse(dispatchedAt) / 1000) &&
    rowStart <= Date.parse(dispatchedAt) + CLEAN_START_WINDOW_MS && historyDurationFits(rowStart, Date.parse(publishedAt), minutes);
}
export function completionIdentityValid(proof: JessicaCompletionProof, createdAt: string): boolean {
  const { terminal } = proof;
  if (proof.version === '6') {
    const { identity: id, start } = proof;
    const times = [createdAt,id.dispatchedAt,id.serviceAt,start.sourceReadAt,start.observedAt,
      ...(id.stopServiceAt ? [id.stopServiceAt] : []),terminal.sourceReadAt,terminal.observedAt];
    return !proof.segments.length && !terminal.segments.length &&
      times.every((at,i)=>timestamp(at) && (!i || Date.parse(times[i-1]!)<=Date.parse(at))) &&
      Date.parse(start.sourceReadAt)>Date.parse(id.serviceAt) &&
      Date.parse(terminal.sourceReadAt)>Date.parse(id.stopServiceAt ?? start.observedAt) &&
      (id.control ? id.action==='start_drying' && !!id.stopServiceAt && timestamp(id.control.at) &&
        Date.parse(terminal.sourceReadAt)>=Date.parse(id.control.at) : id.stopServiceAt===null);
  }
  if (proof.version === '5' ? terminal.successful || terminal.interrupted !== (proof.outcome === 'interrupted')
    : !terminal.successful || terminal.interrupted) return false;
  if (proof.version === '3' || proof.version === '4' || proof.version === '5') {
    if (proof.version !== '3' && (!isDeepStrictEqual(proof.segments, proof.start.segments) ||
        !isDeepStrictEqual(proof.segments, terminal.segments) ||
        (proof.segments.length === 0) !== (proof.start.geometry !== null))) return false;
    const { identity, start } = proof;
    if (identity.kind === 'verified-room-end') {
      const {dispatchedAt,serviceAt,nativeStartAt,returnAt,chargingAt,corroboratedAt} = identity;
      const times = [createdAt,dispatchedAt,serviceAt,nativeStartAt,returnAt,chargingAt,terminal.sourceReadAt,terminal.observedAt];
      const paused = identity.corroboration === 'segment-docking-paused';
      return times.every((at,i)=>timestamp(at) && (!i || Date.parse(times[i-1]!) <= Date.parse(at))) &&
        Date.parse(nativeStartAt) <= Date.parse(dispatchedAt) + CLEAN_START_WINDOW_MS &&
        timestamp(start.observedAt) && Date.parse(serviceAt) <= Date.parse(start.observedAt) && Date.parse(start.observedAt) < Date.parse(returnAt) &&
        timestamp(corroboratedAt) && Date.parse(paused ? returnAt : chargingAt) < Date.parse(corroboratedAt) &&
        Date.parse(corroboratedAt) < Date.parse(paused ? chargingAt : terminal.sourceReadAt) &&
        Date.parse(chargingAt) < Date.parse(terminal.sourceReadAt);
    }
    if (identity.kind === 'observed-end') {
      const control = identity.control;
      return proof.version === '5' && terminal.historyRef === null && !!control === terminal.interrupted &&
        [createdAt,start.observedAt,terminal.sourceReadAt,terminal.observedAt].every(timestamp) &&
        Date.parse(createdAt) <= Date.parse(start.observedAt) && Date.parse(start.observedAt) < Date.parse(terminal.sourceReadAt) &&
        Date.parse(terminal.sourceReadAt) <= Date.parse(terminal.observedAt) && (!control || timestamp(control.at) && control.at === terminal.sourceReadAt &&
          Date.parse(start.observedAt) <= Date.parse(control.at) && Date.parse(control.at) <= Date.parse(terminal.observedAt));
    }
    if (identity.kind === 'inferred-cleaning-history' && !(Date.parse(identity.serviceAt) >= Date.parse(identity.dispatchedAt) &&
        Date.parse(identity.serviceAt) <= Date.parse(start.observedAt))) return false;
    const times = [createdAt, identity.dispatchedAt, start.observedAt, terminal.sourceReadAt, terminal.observedAt];
    return times.every((at, n) => timestamp(at) && (n === 0 || Date.parse(times[n-1]!) <= Date.parse(at))) &&
      identity.previousHistoryHead < identity.historyStart && start.segments[0] === proof.segments[0] &&
      (identity.historySegment === null || identity.historySegment === start.segments[0]) &&
      historyWindow(identity.dispatchedAt, identity.historyStart, terminal.sourceReadAt, identity.minutes) &&
      terminal.historyRef === 'ha:' + COMPLETION_HISTORY_ENTITY + ':' + identity.historyStart;
  }
  const { start } = proof;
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
    terminalScopeCorroborated(id.terminalRoomReported, id.area, id.minutes, id.eventArea, id.eventMinutes) &&
    id.minutes <= Math.ceil((Math.min(Date.parse(id.nativeTerminalAt), Date.parse(id.historyUpdatedAt)) - id.historyStart * 1000) / 60_000) &&
    terminal.historyRef === `ha:${COMPLETION_HISTORY_ENTITY}:${id.historyStart}`;
}
export function historyStartMatches(proof: Extract<JessicaCompletionProof, {version: '3' | '4' | '5' | '6'}>, observation: Observation | null | undefined) {
  if (proof.version === '6') return observation?.observedAt === proof.start.observedAt &&
    observation.station?.action === proof.identity.action && observation.station.state === stationState[proof.identity.action] &&
    observation.station.sourceReadAt === proof.start.sourceReadAt && emptyScope(observation.activeSegments);
  return observation?.state === 'cleaning' && observation.observedAt === proof.start.observedAt &&
    (proof.identity.kind !== 'verified-room-end' || observation.deviceTask?.value === 3 &&
      Date.parse(observation.deviceTask.sourceReadAt) > Date.parse(proof.identity.dispatchedAt) &&
      Date.parse(observation.deviceTask.sourceReadAt) >= Date.parse(proof.identity.serviceAt) &&
      Date.parse(observation.deviceTask.sourceReadAt) <= Date.parse(observation.observedAt)) &&
    (proof.version !== '3' && proof.start.geometry !== null ?
      observation.homeTask?.geometrySha256 === proof.start.geometry && emptyScope(observation.activeSegments) :
      matchesSegments(observation.activeSegments, proof.start.segments));
}
export function verifyJessicaCompletionProof(raw: unknown, event: ReturnType<typeof projectJessicaCompletionEvent>,
  binding: import('./operation-state.js').OperationCorrelation, source: { ref: string; inputId: string },
  observed: Observation, registry: Registry) {
  const proof = decode(JessicaCompletionProofSchema, raw, 'jessica_completion_proof_invalid');
  const { terminal } = proof;
  if ((proof.version === '6') !== (binding.plan.operation === 'station') || proof.version === '2' || proof.sourceRef !== source.ref || proof.inputId !== source.inputId || proof.operationId !== binding.owner.operationId ||
    proof.ownerGeneration !== binding.owner.generation || proof.requestHash !== binding.requestHash || proof.planHash !== binding.planHash ||
    !completionIdentityValid(proof, binding.createdAt) ||
    proof.mapId !== registry.mapBinding.mapId || proof.mapFingerprint !== binding.plan.mapFingerprint ||
    proof.mapFingerprint !== registry.mapFingerprint || proof.mapGeneration !== binding.plan.mapGeneration ||
    proof.mapGeneration !== registry.mapBinding.generation || terminal.mapId !== proof.mapId ||
    !isDeepStrictEqual(proof.segments, binding.plan.rooms.map(r => r.segmentId)) ||
    !isDeepStrictEqual(terminal.segments, proof.segments) ||
    (proof.version === '4' || proof.version === '5' ? proof.start.geometry !== (binding.plan.homeGeometrySha256 ?? null) : !!binding.plan.profile)) return null;
  if (proof.version === '6') {
    if (proof.identity.action !== binding.plan.stationAction || !historyStartMatches(proof,observed) ||
        event.kind !== 'jessica.completion-event' || event.hasError || event.task.value !== 0 ||
        event.timeFired !== terminal.observedAt || Date.parse(event.task.sourceReadAt)<Date.parse(terminal.sourceReadAt)) return null;
  } else if (proof.version === '3' || proof.version === '4' || proof.version === '5') {
    if (!historyStartMatches(proof, observed) || Date.parse(terminal.observedAt) > Date.parse(event.timeFired)) return null;
    if ((proof.identity.kind === 'observed-end' || proof.identity.kind === 'verified-room-end') && (event.timeFired !== terminal.observedAt ||
        (proof.identity.kind === 'observed-end' && proof.identity.control ? terminal.sourceReadAt !== proof.identity.control.at :
          event.kind !== 'jessica.completion-event' || event.hasError || event.task.value !== 0 ||
          event.task.sourceReadAt !== terminal.sourceReadAt))) return null;
  } else {
    const { start } = proof;
    const times = [start.sourceReadAt, start.observedAt, terminal.sourceReadAt, terminal.observedAt, observed.observedAt, binding.createdAt];
    if (event.kind !== 'jessica.completion-event' || event.task.value !== 0 || event.hasError || !times.every(timestamp) ||
        Date.parse(start.sourceReadAt) < Date.parse(binding.createdAt) || Date.parse(start.sourceReadAt) > Date.parse(start.observedAt) ||
        Date.parse(start.observedAt) < Date.parse(observed.observedAt) || Date.parse(start.observedAt) >= Date.parse(terminal.sourceReadAt) ||
        terminal.sourceReadAt !== event.task.sourceReadAt || terminal.observedAt !== event.timeFired) return null;
  }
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
// Match the verified history across a restart. Ignore publication time and
// JSON key order, keep every projected row and its original contents.
function historyDigest(rows: CleaningHistory['rows']) {
  const data = JSON.stringify([...rows].sort(([a],[b])=>a-b), (_key,value:unknown) =>
    plain(value) ? Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])) : value);
  return createHash('sha256').update(data).digest('hex');
}
type Dispatch = import('./operation-state.js').Active;
type OwnedRoom = import('./operation-state.js').OperationCorrelation;
type ReadAuthority = import('./ports.js').InvocationAuthority;
interface ObservedCleaning {
  dispatch: Dispatch; dispatchedAt: string; segments: number[]; baseline: CleaningHistory;
  station?: StationSample;
  unlocks: Map<string, { locked: string; restored: string } | null>;
  candidate?: { key: number; row: Readonly<Record<string, unknown>>; publishedAt: number; observedAt: string };
  control?: Dispatch; controlSeen?: string; stopClearedAt?: number;
  ended?: boolean;
  // Ephemeral. Only the original subscribed launch can open this interval.
  room?: { device: string; lastEvent: number; sample?: {at:string;value:number}; returnAt?: string; pausedAt?: string; chargingAt?: string };
  pause?: { episode:string; since:string; latest?:string };
  intervened?: boolean;
  faultPause?: { at: string; area: number; resumed: boolean; nativeResume: boolean; water: boolean };
  maintenanceAt?: string; settledAt?: string; faultAt?: string; interruption?: boolean; blocked?: boolean;
  // A pause alone excludes terminal success. Contradictory evidence also
  // excludes requester-specific pause attribution for the rest of the run.
  invalid: false | 'pause' | 'conflict'; sequenceChanged?: boolean; modeSelected?: boolean; serviceAt?: string; nativeStartAt?: string;
}
export const profileFields = { mode: 'cleaning_mode', suction: 'suction_level', wetness: 'wetness_level', route: 'cleaning_route', roomRoute: 'cleaning_route',
  repeats: 'cleaning_times', carpetBoost:'carpet_boost', intensiveCarpet:'intensive_carpet_cleaning', carpetsFirst:'clean_carpets_first',
  maxSuction:'max_suction_power', collisionAvoidance:'collision_avoidance', obstacleAvoidance:'obstacle_avoidance',
  mopExtend:'mop_extend', gapExtension:'gap_cleaning_extension', underFurniture:'mopping_under_furnitures',
  cleangenius:'cleangenius', extensionFrequency:'mop_extend_frequency', washLevel: 'mop_wash_level', frequency: 'self_clean_frequency', area: 'self_clean_area', time: 'self_clean_time' } as const;
const roomFields = ['suction','mode','wetness','repeats','roomRoute'] as const;
export function profileEntityId(key: keyof typeof profileFields, segment: number | null) {
  if (segment === null ? key === 'roomRoute' : !roomFields.some(field => field === key))
    throw new Error('Invalid room profile field');
  const domain = switchKeys.some(k => k === key) ? 'switch' :
    ['wetness','area','time'].includes(key) ? 'number' : 'select';
  return domain + '.jesica_' + (segment === null ? '' : 'room_' + segment + '_') + profileFields[key];
}
// Describe the exact HA request for both dispatch and event correlation.
export function profileCommand({ key, segment, value }: import('./schemas.js').Field) {
  if (key === 'sequence') return { path: '/api/services/dreame_vacuum/vacuum_set_cleaning_sequence',
    body: { entity_id: VACUUM_ENTITY, cleaning_sequence: value } };
  const entity_id = profileEntityId(key, segment);
  if (entity_id.startsWith('switch.')) {
    if (value !== 'on' && value !== 'off') deny('SETTING_UNSUPPORTED','precondition','Invalid switch value');
    return {path:'/api/services/switch/turn_' + value, body:{entity_id}};
  }
  return typeof value === 'number' ? { path: '/api/services/number/set_value', body: { entity_id, value } } :
    { path: '/api/services/select/select_option', body: { entity_id, option: value } };
}

const lockedSelectors = {route:profileEntityId('route',null),frequency:profileEntityId('frequency',null),mode:profileEntityId('mode',null)};
const switchIds = new Set(switchKeys.map(key => profileEntityId(key,null)));
function lockId({key,segment}: import('./schemas.js').Field) {
  if (segment !== null) return key === 'mode' || key === 'repeats' ? profileEntityId(key,segment) : undefined;
  const locked = sampledLocks.find(option => option === key);
  if (locked) return profileEntityId(locked,null);
  return key === 'route' || key === 'frequency' || key === 'mode' ? lockedSelectors[key] : undefined;
}
const taskAlias = 'vacuum.jesica';
const matchesSegments = (value: unknown, ids: number[]) => Array.isArray(value) && value.length === ids.length &&
  new Set(value).size === value.length && ids.every(id => value.includes(id));
const emptyScope = (value: unknown) => value == null || (Array.isArray(value) && value.length === 0);
const nonnegative = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const otherScope = (data: Record<string, unknown>) => ['active_areas', 'active_points', 'active_cruise_points', 'blocked_segments', 'blocked_rooms']
  .some(key => !emptyScope(data[key]));

/** One b24 property response. Cached status and service acknowledgments cannot establish station activity. */
export function stationSample(state:Record<string,unknown>, now:number): StationSample | null {
  const a = state.attributes;
  if (!plain(a) || state.entity_id !== VACUUM_ENTITY || !timestamp(state.last_updated) ||
      Date.parse(state.last_updated)>now || !deviceWarningsAt(state.state,a).clear || !emptyScope(a.active_segments) ||
      otherScope(a) || interrupted(a) ||
      ['draining','draining_complete','dust_bag_drying','dust_bag_drying_paused'].some(k=>a[k]!==undefined && a[k]!==false) ||
      ['drainage_status','station_drainage_status','dust_bag_drying_status'].some(k=>a[k]!==undefined && a[k]!=='Idle') ||
      !Array.isArray(a.schedule) || a.schedule.length || a.cleaning_paused !== 0 ||
      ['paused','returning','returning_paused','washing_paused','returning_to_wash','returning_to_wash_paused','scheduled_clean'].some(k=>a[k]!==false)) return null;
  const frame = a.station_device_observation, task = a.task_status_device_observation;
  if (!plain(frame) || !plain(task) || frame.interlocks_clear !== true || frame.error !== 0 || !timestamp(frame.source_read_at) || !timestamp(task.source_read_at) ||
      task.value !== frame.task_status || Date.parse(task.source_read_at) < Date.parse(frame.source_read_at) ||
      Date.parse(task.source_read_at)>Date.parse(state.last_updated) || now-Date.parse(frame.source_read_at)>WARNING_EVENT_MAX_AGE_MS) return null;
  const {state:code,charging_status:charge,self_wash_base_status:base,auto_empty_status:empty,source_read_at:sourceReadAt} = frame;
  if (a.docked === false && charge === 2 && base === 0 && empty === 0 && a.washing === false && a.drying === false) {
    if (code===30 && task.value===27) return {state:'tray',sourceReadAt};
    if (code===2 && task.value===0 && a.started===false && a.running===false) return {state:'away',sourceReadAt};
  }
  if (a.docked !== true || charge!==1 && charge!==3 || task.value!==0 || a.started!==false || a.running!==false) return null;
  const charged = code===6 || code===13;
  if (base===0 && a.washing===false && a.drying===false) {
    if (empty===1 && (charged || code===22)) return {state:'emptying',sourceReadAt};
    if (empty===0 && charged && state.state==='docked') return {state:'idle',sourceReadAt};
  }
  if (empty===0 && base===1 && (charged || code===9) && a.washing===true && a.drying===false) return {state:'washing',sourceReadAt};
  if (empty===0 && base===2 && (charged || code===8) && a.washing===false && a.drying===true) return {state:'drying',sourceReadAt};
  return null;
}
function terminalScopeCorroborated(roomReported: boolean, area: number, minutes: number, eventArea: unknown, eventMinutes: unknown) {
  if ((eventArea != null && !nonnegative(eventArea)) || (eventMinutes != null && !nonnegative(eventMinutes))) return false;
  // Return-to-dock counters describe the current phase. Only a terminal without its room needs both totals as corroboration.
  return roomReported || (eventArea === area && eventMinutes === minutes);
}
function recordHistory(run: ObservedCleaning, history: CleaningHistory, observedAt: string) {
  const baseline = run.baseline.rows;
  const added = [...history.rows].filter(([key]) => !baseline.has(key));
  const changed = [...baseline].some(([key, row]) => history.rows.has(key) ? !isDeepStrictEqual(row, history.rows.get(key)) :
    !(baseline.size === HISTORY_LIMIT && added.length === 1 && history.rows.size === HISTORY_LIMIT && key === Math.min(...baseline.keys())));
  const next = added[0], first = run.candidate;
  if (changed || added.length > 1 || (first && (!next || next[0] !== first.key || !isDeepStrictEqual(next[1], first.row)))) run.invalid = 'conflict';
  else if (next && !first) run.candidate = { key: next[0], row: next[1], publishedAt: history.updatedAt, observedAt };
}
const interrupted = (data: Record<string, unknown>) => data.interrupt_reason != null || data.task_interrupt_reason != null ||
  data.interrupted === true || data.abnormal_end === true;
const conflictingRoom = (data: Record<string, unknown>, segments: number[]) => otherScope(data) ||
  (!emptyScope(data.active_segments) && !matchesSegments(data.active_segments, segments));

// Dreame reports blocked destinations as a segment-to-reason dictionary. It is
// negative evidence only. Never include untrusted provider text in a message.
function blockedDestinations(blocked: unknown, permitted: number[]) {
  return plain(blocked) && Object.keys(blocked).length > 0 && Object.entries(blocked).every(([key,reason]) =>
    permitted.some(id => String(id) === key) && typeof reason === 'string' && reason.trim());
}
function observeScope(run: ObservedCleaning, data: Record<string, unknown>, registry: Registry) {
  const { blocked_rooms: blocked, ...rest } = data;
  if (conflictingRoom(rest, run.segments)) run.invalid = 'conflict';
  if (emptyScope(blocked)) return;
  const permitted = run.segments.length ? run.segments : registry.rooms.filter(r => r.enabled).map(r => r.segmentId);
  if (!blockedDestinations(blocked,permitted)) run.invalid = 'conflict';
  else run.blocked = true;
}

// Stopped reconciliation can establish that the cycle ended. This is not
// notification evidence and does not synthesize a missing service event.
export function stoppedRoomEnd(raw: unknown, priorHead: number, dispatchedAt: string, mapId: number, segments: number[], now: number,
  cycle?: { taskEndedAt: string } | { prior:Extract<JessicaCompletionProof,{version:'3'}> }) {
  const { rows, updatedAt } = projectCompletionHistory(raw, now);
  const key = Math.max(...rows.keys()), row = rows.get(key)!;
  const published = new Date(updatedAt).toISOString();
  const minutes = typeof row.cleaning_time === 'string' ? /^(\d+) min$/u.exec(row.cleaning_time) : null;
  const {blocked_rooms:blocked,...scope} = row;
  if (cycle && 'prior' in cycle) {
    const {identity,terminal} = cycle.prior;
    if (identity.historyStart !== key || Date.parse(terminal.sourceReadAt) > updatedAt ||
        identity.historySegment !== (emptyScope(row.active_segments) ? null : segments[0]) ||
        identity.minutes !== (minutes ? Number(minutes[1]) : null))
      throw new Error('Jessica stopped terminal evidence changed');
  }
  const matches = !cycle || 'prior' in cycle ? row.completed === true && emptyScope(blocked) :
    timestamp(cycle.taskEndedAt) && key * 1000 <= Date.parse(cycle.taskEndedAt) &&
    row.completed === false && row.cleaned_area === '0 m²' && minutes && rows.size >= 2 &&
    new Set(segments).size === segments.length && plain(blocked) && Object.keys(blocked).length === segments.length &&
    blockedDestinations(blocked,segments);
  if (!matches || !rows.has(priorHead) || [...rows.keys()].filter(k => k > priorHead).length !== 1 ||
      !historyWindow(dispatchedAt, key, published, minutes ? Number(minutes[1]) : null) ||
      row.cleaning_time != null && !minutes || row.status !== 'Room cleaning' ||
      interrupted(row) || conflictingRoom(scope, segments) || row.saved_map_id != null && row.saved_map_id !== mapId)
    throw new Error('Jessica stopped cycle end unverified');
  return published;
}

/** One subscription lifetime. A restart drops unfinished inference. An archived
 * send can still settle on an independent fresh readiness read. */
export function createJessicaCompositeSource(registry: Registry, subject: string | readonly string[], now: () => number,
  readEntity: (id: string, authority: ReadAuthority) => Promise<unknown>) {
  const subjects = new Set(typeof subject === 'string' ? [subject] : subject);
  const selectors = new Set(Object.values(lockedSelectors));
  const profiles = registry.capabilities.some(c => c.name === 'clean_profiles' && c.support === 'verified');
  const trial = registry.underTest?.capability === 'clean_profiles' ? registry.underTest : null;
  if (profiles || trial) for (const key of Object.keys(profileFields) as (keyof typeof profileFields)[]) {
    if (key !== 'roomRoute' && key !== 'repeats') selectors.add(profileEntityId(key,null));
  }
  for (const room of registry.rooms) {
    if (!(profiles || trial?.rooms.includes(room.slug)) || !reviewedRooms(registry,[room])) continue;
    for (const key of roomFields) selectors.add(profileEntityId(key,room.segmentId));
  }
  let history: CleaningHistory | undefined, authority: ReadAuthority | undefined, run: ObservedCleaning | undefined;
  let profileMarker: Pick<Dispatch, 'operationId'|'stepIndex'> | undefined;
  const selections = new Map<string, { operation: string; start: number; command: ReturnType<typeof profileCommand>; seen?: number }>();
  let historyUnavailableAt = 0;
  let idle: Static<typeof CompletionEventSchema> | undefined, readinessRevision = 0;
  let readyAttributes: Record<string, unknown> | undefined;
  let dockedEnd: symbol | undefined;
  const device = registry.mapBinding.deviceEntity;
  let readinessAfter = 0, activityPending = false, activeSeen = false;
  function activityBarrier(at: number) {
    readinessRevision++;
    readinessAfter = Math.max(readinessAfter, at);
  }
  function updateHistory(raw: unknown, observedAt: string) {
    const next = projectCompletionHistory(raw, now());
    if (next.updatedAt <= historyUnavailableAt) return;
    if (history && (next.updatedAt < history.updatedAt || (next.updatedAt === history.updatedAt && !isDeepStrictEqual(next.rows, history.rows)))) {
      if (run) run.invalid = 'conflict';
      return;
    }
    if (run) recordHistory(run, next, observedAt);
    history = next;
  }
  function readySample(state: Record<string, unknown>, a: Record<string, unknown>) {
    const t = a.task_status_device_observation;
    if (state.state !== 'docked' || !plain(t) || t.value !== 0 || !timestamp(t.source_read_at) || !timestamp(state.last_updated) ||
        Date.parse(t.source_read_at) <= readinessAfter || Date.parse(t.source_read_at) > Date.parse(state.last_updated) || Date.parse(state.last_updated) > now() ||
        a.docked !== true || !deviceWarningsAt(state.state,a).clear || a.cleaning_paused !== 0 || !emptyScope(a.active_segments) || otherScope(a) ||
        a.selected_map_id !== registry.mapBinding.mapId || !Array.isArray(a.schedule) || a.schedule.length ||
        ['started','paused','running','returning','washing','washing_paused','drying','returning_to_wash','returning_to_wash_paused','returning_paused','scheduled_clean'].some(k => a[k] !== false)) return null;
    return t.source_read_at;
  }
  function sameMap(data: Record<string,unknown>) {
    return (data.map_id === undefined || data.map_id === registry.mapBinding.mapId) &&
      (data.saved_map_id === undefined || data.saved_map_id === registry.mapBinding.mapId) &&
      (data.selected_map_id === undefined || data.selected_map_id === registry.mapBinding.mapId) &&
      (data.selected_map === undefined || data.selected_map === registry.mapBinding.mapName);
  }
  function roomsMatch(state: unknown, attributes: Record<string,unknown>, at:string) {
    if (attributes.rooms === undefined) return true;
    try { assertFreshMap(registry,projectMap(state,at),new Date(at)); return true; }
    catch { return false; }
  }
  // Direct TASK_STATUS 17 is a segment docking pause. It can preserve
  // physical continuity only after a scoped return, never prove success.
  function observeReturn(active: ObservedCleaning, state: unknown, a: Record<string,unknown>,
    sample: unknown, fired: number, fresh: boolean, signal: ReturnType<typeof deviceWarningsAt>) {
    const room = active.room;
    if (!room) return false;
    const discard = () => {
      if (room.pausedAt) active.invalid = 'conflict';
      delete active.room;
      return false;
    };
    if (active.invalid || active.control || active.blocked || active.interruption || active.intervened ||
        fired < room.lastEvent || !plain(sample) || !timestamp(sample.source_read_at) || typeof sample.value !== 'number' ||
        a.selected_map_id !== registry.mapBinding.mapId || !sameMap(a) ||
        otherScope(a) || a.scheduled_clean === true) return discard();
    const at = sample.source_read_at, previous = room.sample;
    room.lastEvent = fired;
    // The launch can still carry the preceding idle sample. It precedes
    // this operation and cannot establish any part of its end.
    if (!previous && sample.value === 0 && Date.parse(at) < Date.parse(active.dispatchedAt) &&
        state === 'cleaning' && matchesSegments(a.active_segments,active.segments)) return false;
    // A repeated old value may accompany a fault clear. Only new, fresh
    // observations can establish a transition.
    const samePause = !!room.pausedAt && sample.value === 17 && at === previous?.at;
    const elapsed = Date.parse(at) - Date.parse(previous?.at ?? active.dispatchedAt);
    if (!fresh && !samePause || elapsed < 0 || elapsed === 0 && previous && sample.value !== previous.value) return discard();
    room.sample = {at, value:sample.value};
    if (sample.value === 0) {
      if (!room.returnAt || !emptyScope(a.active_segments) || a.started !== false || a.running !== false ||
          a.paused !== false || signal.paused || a.returning === true || a.returning_to_wash === true || !signal.clear ||
          state === 'docked' && room.pausedAt && (!room.chargingAt || Date.parse(at) <= Date.parse(room.chargingAt))) return discard();
      // During the transition the entity label can still read paused.
      return !!room.pausedAt && state === 'paused';
    }
    if (previous?.value === 0 || room.chargingAt || a.started !== true || !matchesSegments(a.active_segments,active.segments)) return discard();
    // Charging clears returning_paused before the next direct task read.
    // Retain the same pause only. It cannot supply a terminal or readiness.
    if (samePause && a.docked === true && a.returning_paused === false && state === 'paused' &&
        a.paused === true && signal.paused && signal.clear) return true;
    if (a.docked !== false) return discard();
    if (sample.value === 3 && !room.pausedAt) {
      if (state === 'returning' && a.returning === true && a.returning_to_wash !== true && a.paused === false && signal.clear && !active.faultAt)
        room.returnAt ??= at;
      else if (room.returnAt && !(signal.conditions.length && signal.paused && a.returning_paused === true))
        return discard();
      return false;
    }
    if (sample.value !== 17 || !room.returnAt || !signal.paused || a.paused !== true || a.returning_paused !== true ||
        typeof a.has_error !== 'boolean' || !signal.clear && !signal.conditions.length ||
        !room.pausedAt && (!signal.conditions.length ||
          Date.parse(at) <= Date.parse(room.returnAt))) return discard();
    room.pausedAt ??= at;
    active.faultAt ??= at;
    return true;
  }
  function observeStation(active: ObservedCleaning, state: Record<string,unknown>, a: Record<string,unknown>, at: string) {
    const action = active.dispatch.plan.stationAction!, sample = stationSample(state,now());
    const previous = active.station;
    if (!sample || !timestamp(state.last_updated) || Date.parse(state.last_updated)>Date.parse(at) ||
        a.selected_map_id!==registry.mapBinding.mapId || !sameMap(a) || !roomsMatch(state,a,at) ||
        previous && (Date.parse(sample.sourceReadAt)<Date.parse(previous.sourceReadAt) ||
          previous.sourceReadAt===sample.sourceReadAt && previous.state!==sample.state)) {
      active.invalid='conflict'; return;
    }
    if (!active.serviceAt || Date.parse(sample.sourceReadAt)<=Date.parse(active.serviceAt)) {
      if (sample.state!==active.dispatch.before.station?.state) active.invalid='conflict';
      return;
    }
    if (sample.state===stationState[action]) {
      if (active.ended) active.invalid='conflict';
      active.station=sample;
    } else if (sample.state===(action==='clean_tray'?'away':'idle') ||
        action==='clean_tray' && active.ended && sample.state==='idle') {
      if (!previous) return; // idle alone cannot prove any effect
      if (active.control && (!active.controlSeen || Date.parse(sample.sourceReadAt)<=Date.parse(active.controlSeen)))
        active.invalid='conflict';
      active.ended=true;
      active.station=sample;
      activityPending=false;
    } else active.invalid='conflict';
  }
  function observeVacuum(frame: unknown, at: string, state: Record<string, unknown>, a: Record<string, unknown>) {
    const task = a.task_status_device_observation;
    const sourceAt = plain(task) ? task.source_read_at : undefined;
    const updated = state.last_updated;
    const orderedTask = plain(task) && timestamp(sourceAt) && timestamp(updated) &&
      Date.parse(sourceAt) <= Date.parse(updated) && Date.parse(updated) <= Date.parse(at);
    const fresh = orderedTask && now() - Date.parse(sourceAt) <= WARNING_EVENT_MAX_AGE_MS;
    if (run?.dispatch.plan.operation==='station') observeStation(run,state,a,at);
    else if (run && Date.parse(at) >= Date.parse(run.dispatchedAt)) {
      const signal = deviceWarningsAt(state.state,a);
      const returnPause = observeReturn(run,state.state,a,orderedTask ? task : null,Date.parse(at),fresh,signal);
      const warning = signal.conditions.length > 0;
      const taskMatches = fresh && Date.parse(sourceAt) >= Date.parse(run.dispatchedAt) &&
        task.value === (run.segments.length ? 3 : 1) && a.started === true &&
        (run.segments.length ? matchesSegments(a.active_segments,run.segments) : emptyScope(a.active_segments));
      const faultPause = taskMatches && signal.paused && (a.docked === false || a.docked === true && a.washing_paused === true) &&
        (warning || run.faultPause && !run.faultPause.resumed && !run.ended && !run.candidate);
      // A standalone pause never restores task continuity. Two independent
      // direct samples spanning a freshness window can justify a notice only.
      const paused = taskMatches && run.serviceAt && !run.control && !run.intervened && !run.ended &&
        !run.candidate && !run.interruption && (!run.faultPause || run.faultPause.resumed) && signal.clear && signal.paused &&
        (state.state === 'paused' || state.state === 'cleaning') &&
        a.paused === true && a.selected_map_id === registry.mapBinding.mapId && !otherScope(a) &&
        (a.docked === false || a.docked === true && a.washing_paused === true) &&
        a.washing !== true && a.drying !== true && a.returning !== true && a.returning_to_wash !== true && a.scheduled_clean !== true;
      if (paused) {
        if (!run.pause?.latest) run.pause = {episode:run.pause?.episode ?? sourceAt,since:sourceAt,latest:sourceAt};
        else if (Date.parse(sourceAt) > Date.parse(run.pause.latest)) run.pause.latest = sourceAt;
      } else if (run.pause) {
        // Missing or contradictory telemetry cancels eligibility, never re-arms
        // an already reported episode. Require fresh evidence of running again.
        if (taskMatches && state.state === 'cleaning' && a.running === true && a.paused === false &&
            a.docked === false && signal.clear && Date.parse(sourceAt) > Date.parse(run.pause.latest ?? run.pause.since))
          delete run.pause;
        else delete run.pause.latest;
      }
      if (!returnPause && (state.state === 'error' || warning)) {
        if (fresh && Date.parse(sourceAt) >= Date.parse(run.dispatchedAt) && warning && typeof a.has_error === 'boolean' &&
            (task.value === 0 || task.value === (run.segments.length ? 3 : 1))) {
          run.faultAt ??= sourceAt;
          if (faultPause && !run.control && !run.candidate && typeof a.cleaned_area === 'number' && a.cleaned_area >= 0) {
            if (!run.faultPause || run.faultPause.resumed)
              run.faultPause = {at:sourceAt,area:a.cleaned_area,resumed:false,nativeResume:false,water:false};
            run.faultPause.water ||= signal.conditions.some(waterWarning);
          } else if (run.faultPause) delete run.faultPause;
        }
        else run.invalid = 'conflict';
      }
      // Even a pause with a stale task sample excludes its area from later progress.
      if (signal.paused && run.faultPause && !run.faultPause.resumed) {
        if (!timestamp(updated) || Date.parse(updated) > Date.parse(at) ||
            typeof a.cleaned_area !== 'number' || a.cleaned_area < 0) run.invalid = 'conflict';
        else {
          if (Date.parse(updated) > Date.parse(run.faultPause.at)) run.faultPause.at = updated;
          run.faultPause.area = Math.max(run.faultPause.area,a.cleaned_area);
        }
      }
      if (interrupted(a)) run.interruption = true;
      if (['unavailable','unknown'].includes(String(state.state)) || a.scheduled_clean === true || (a.selected_map_id != null && a.selected_map_id !== registry.mapBinding.mapId) ||
          (a.selected_map != null && a.selected_map !== registry.mapBinding.mapName)) run.invalid = 'conflict';
      const currentSample = fresh && Date.parse(sourceAt) >= Date.parse(run.dispatchedAt);
      const currentTask = currentSample && task.value !== 0;
      // Dreame clears segment targets before STOP reaches the device. Bind
      // that transition to a new sample following the witnessed service call.
      if (run.controlSeen && run.control?.plan.operation === 'stop' && run.segments.length &&
          currentSample && Date.parse(sourceAt) > Date.parse(run.controlSeen)) {
        if (task.value === 0) run.ended = true;
        else if (task.value === 3 && state.state === 'cleaning' && Array.isArray(a.active_segments) && !a.active_segments.length) {
          if (run.ended) run.invalid = 'conflict';
          run.stopClearedAt = Date.parse(sourceAt);
        } else if (run.stopClearedAt || run.ended) run.invalid = 'conflict';
      }
      const running = state.state === 'cleaning' && a.running === true && timestamp(state.last_updated) &&
        Date.parse(run.dispatchedAt) <= Date.parse(state.last_updated) && Date.parse(state.last_updated) <= Date.parse(at);
      if (run.faultPause && run.ended && (currentTask || running)) run.invalid = 'conflict';
      if (currentTask && task.value === (run.segments.length ? 1 : 3)) run.invalid = 'conflict';
      const order = run.dispatch.plan.profile?.fields.find(field => field.key === 'sequence');
      if (order && a.cleaning_sequence !== undefined && !isDeepStrictEqual(a.cleaning_sequence, order.value)) run.sequenceChanged = true;
      for (const field of run.dispatch.plan.profile?.fields ?? []) {
        if (field.key !== 'route' && field.key !== 'frequency') continue;
        const v = field.key === 'route' ? a.cleaning_route : a.self_clean_frequency;
        if (v !== undefined && (typeof v !== 'string' || v.toLowerCase().replaceAll(' ', '_') !== field.value))
          run.unlocks.set(lockedSelectors[field.key], null);
      }
      if (!run.control && !returnPause && (!faultPause && (state.state === 'paused' || currentTask && a.paused === true) ||
          run.faultPause?.resumed && signal.paused)) run.invalid ||= 'pause';
      // A fault clear alone proves no continuity. Require fresh positive progress
      // in the original scope and a history start preceding the fault.
      if (run.faultPause && !run.candidate && taskMatches && a.docked === false && running && a.paused === false &&
          a.washing_paused !== true && a.returning_paused !== true && a.returning_to_wash_paused !== true && signal.clear &&
          (!run.faultPause.water || signal.waterClear) && Date.parse(sourceAt) > Date.parse(run.faultPause.at) &&
          typeof a.cleaned_area === 'number' && a.cleaned_area > run.faultPause.area)
        run.faultPause.resumed = true;
      if (currentSample || running) observeScope(run,a,registry);
      if (!roomsMatch(state,a,at)) run.invalid = 'conflict';
    }
    // A fresh dock corroborates an unresolved outcome. During handoff only
    // consecutive, ordered, clear dock readings can preserve that observation.
    const docked = fresh && state.state === 'docked' && a.docked === true && a.started === false &&
      a.running === false && a.paused === false && a.washing === false && a.drying === false && task.value === 0;
    const sample = fresh && !interrupted(a) && readySample(state, a);
    const ordered = idle && fresh && Date.parse(sourceAt) >= Date.parse(idle.task.sourceReadAt) &&
      Date.parse(updated) >= Date.parse(idle.lastUpdated) && Date.parse(at) >= Date.parse(idle.timeFired);
    if (!docked) dockedEnd = undefined;
    else if (!dockedEnd || !ordered || !sample) dockedEnd = Symbol();
    // Physical readiness still requires the same direct sample and an intact run.
    const ready = !run?.invalid && sample;
    if (!ready || !readyAttributes || !idle || ready !== idle.task.sourceReadAt || !ordered) readinessRevision++;
    // A physical settings write also depends on attributes outside the idle predicate.
    if (!ready) readyAttributes = undefined;
    else if (!isDeepStrictEqual(readyAttributes, a)) readyAttributes = a;
    idle = undefined;
    const maintenance = state.state === 'cleaning' && a.docked === true && a.started === false && a.running === false &&
      emptyScope(a.active_segments) && (a.washing === true || a.drying === true);
    const stopped = run?.controlSeen && run.control?.plan.operation === 'stop' && ['stopped','idle'].includes(String(state.state));
    if (fresh && task.value === 0 && a.has_error === false && (state.state === 'docked' || maintenance || stopped)) {
      const event = projectJessicaCompletionEvent(JSON.parse(prepareJessicaCompletionEvent(frame)), registry, now());
      if (event.kind === 'jessica.completion-event') {
        idle = event;
        if (run && run.dispatch.plan.operation!=='station' && Date.parse(sourceAt) > Date.parse(run.dispatchedAt)) run.ended = true;
        // Docking can precede history. Only a later end of station work
        // independently closes a cycle with no published result.
        if (run && !activityPending && run.nativeStartAt && Date.parse(sourceAt) > Date.parse(run.nativeStartAt)) {
          if (maintenance) run.maintenanceAt = sourceAt;
          else if (run.maintenanceAt && Date.parse(sourceAt) > Date.parse(run.maintenanceAt) &&
              state.state === 'docked' && a.washing === false && a.drying === false) run.settledAt = sourceAt;
        }
      }
    }
  }
  function assertControlCurrent(active: Dispatch, phase: 'prepare'|'verified', observed?: Observation) {
    if (active.plan.operation==='station') {
      const stop = active.plan.stationAction==='stop_drying';
      const sample = phase==='prepare' ? active.before.station : observed?.station;
      if (!authority || authority.signal.aborted || !run || run.invalid || !run.serviceAt || run.candidate ||
          run.dispatch.operationId !== (active.plan.controlOf ?? active.operationId) ||
          run.dispatch.resourceGeneration !== active.resourceGeneration || run.dispatch.requesterId!==active.requesterId ||
          !sample || !run.station || run.station.sourceReadAt!==sample.sourceReadAt || run.station.state!==sample.state ||
          (stop && phase==='verified' ? run.control?.operationId!==active.operationId || !run.controlSeen || !run.ended :
            !!run.control || run.ended || run.station.state!==stationState[run.dispatch.plan.stationAction!]))
        fail('jessica_station_source_unavailable');
      authority.assertCurrent();
      return;
    }
    if (!authority || authority.signal.aborted || !run || !run.serviceAt || run.invalid || run.faultAt || run.blocked || run.interruption ||
        (run.candidate && (phase === 'prepare' || !run.controlSeen || active.plan.operation === 'pause')) ||
        run.dispatch.operationId !== active.plan.controlOf || run.dispatch.resourceGeneration !== active.resourceGeneration ||
        !isDeepStrictEqual(run.dispatch.plan.rooms,active.plan.rooms) ||
        (phase === 'verified' ? !run.controlSeen || run.control?.operationId !== active.operationId :
          active.plan.fromPause ? run.control?.plan.operation !== 'pause' || !run.controlSeen : !!run.control))
      fail('jessica_control_source_unavailable');
    authority.assertCurrent();
  }
  return {
    assertControlCurrent,
    entityIds: [device, taskAlias, COMPLETION_HISTORY_ENTITY, SENSOR_FIELDS.chargingStatus, ...selectors],
    assertStartCurrent(requester: string, marked?: Dispatch) {
      if (!authority || !history || authority.signal.aborted || !subjects.has(requester))
        fail('jessica_completion_source_unavailable');
      authority.assertCurrent();
      if (marked?.plan.controlOf) {
        if (!run || run.invalid || run.faultAt || run.blocked || run.interruption || run.candidate || run.control?.operationId !== marked.operationId || run.controlSeen ||
            run.dispatch.operationId !== marked.plan.controlOf || run.dispatch.resourceGeneration !== marked.resourceGeneration)
          fail('jessica_control_dispatch_unbound');
        return;
      }
      if (marked?.plan.profile) {
        if (profileMarker?.operationId !== marked.operationId || profileMarker.stepIndex !== marked.stepIndex)
          fail('jessica_profile_dispatch_changed');
        if (marked.stepIndex < changedFields(marked.plan.profile).length) return;
      }
      if (marked && (!run || run.invalid || run.modeSelected || run.dispatch.operationId !== marked.operationId ||
          run.dispatch.resourceGeneration !== marked.resourceGeneration || run.serviceAt || run.nativeStartAt || run.candidate))
        fail('jessica_completion_dispatch_unbound');
    },
    async onSubscribed(signal: AbortSignal, assertCurrent: () => void) {
      const bound = { signal, assertCurrent };
      const baseline = projectCompletionHistory(await readEntity(COMPLETION_HISTORY_ENTITY, bound), now());
      signal.throwIfAborted(); assertCurrent();
      if (authority) fail('jessica_completion_source_already_bound');
      if (baseline.updatedAt > historyUnavailableAt && (!history || history.updatedAt < baseline.updatedAt)) history = baseline;
      authority = bound; activityBarrier(now());
    },
    dispatch(active: Dispatch) {
      // Repeating a setting need not advance the HA revision.
      if (run?.dispatch.plan.operation==='station' && !active.plan.controlOf && run.dispatch.operationId!==active.operationId) run=undefined;
      // Keep exactly one service witness per write until launch takes over.
      const profile = active.plan.profile;
      if (profile && !active.plan.controlOf) {
        profileMarker = { operationId: active.operationId, stepIndex: active.stepIndex };
        const writes = changedFields(profile);
        if (active.stepIndex === 0) selections.clear();
        for (const [index,field] of writes.entries()) {
          if (index > active.stepIndex) break;
          const command = profileCommand(field), id = command.body.entity_id;
          if (index === active.stepIndex) {
            if (!timestamp(active.dispatchStartedAt)) fail('jessica_selection_marker_missing');
            selections.set(id,{operation:active.operationId,start:Date.parse(active.dispatchStartedAt),command});
          } else {
            const write = selections.get(id), revision = active.before.profileUpdatedAt?.[profile.fields.indexOf(field)];
            if (write?.operation !== active.operationId || write.seen === undefined ||
                !timestamp(revision) || write.seen > Date.parse(revision)) fail('jessica_selection_unverified');
          }
        }
        if (active.stepIndex < writes.length) return;
      }
      selections.clear();
      idle = undefined;
      if (active.plan.controlOf) {
        assertControlCurrent(active,'prepare');
        if (!run || !timestamp(active.dispatchStartedAt)) fail('jessica_control_marker_missing');
        run.control = active; delete run.controlSeen;
        return;
      }
      if (run?.dispatch.operationId === active.operationId) { run.invalid = 'conflict'; return; }
      run = undefined;
      if (!authority || authority.signal.aborted || !history || !subjects.has(active.requesterId) || !timestamp(active.dispatchStartedAt) ||
          active.plan.settings !== null || !(active.plan.operation==='station' && active.plan.stationAction ||
            active.plan.operation==='clean' && (active.plan.targetKind==='rooms' && active.plan.rooms.length ||
              active.plan.targetKind==='home' && active.plan.homeGeometrySha256)) ||
          history.updatedAt > Date.parse(active.dispatchStartedAt)) return;
      run = { dispatch: active, dispatchedAt: active.dispatchStartedAt, segments: active.plan.rooms.map(room => room.segmentId), baseline: history, invalid: false, unlocks: new Map() };
    },
    // Only a witnessed HA unavailable -> original option transition replaces a
    // launch revision. A gap, edit or restart leaves the original fence intact.
    restorationRevisions(binding: OwnedRoom, revisions: string[]) {
      const active = run?.dispatch.operationId === binding.owner.operationId && !run.invalid ? run : null;
      return revisions.map((stamp, i) => {
        const field = binding.plan.profile?.fields[i], key = field?.key;
        // last_changed alone cannot exclude a same-value selection across a gap.
        if (field?.key === 'mode' && field.segment === null && (!active || active.modeSelected)) return null;
        if (!field || field.key === 'sequence') return stamp;
        const id = profileEntityId(field.key,field.segment), transition = active?.unlocks.get(id);
        if (transition === null || !active && switchIds.has(id)) return null;
        if (!lockId(field)) return stamp;
        if ((field.segment !== null || key === 'mode' && field.value === 'mopping_after_sweeping') && transition?.locked !== stamp) return null;
        return transition?.locked === stamp ? transition.restored : stamp;
      });
    },
    restorationFence(operationId: string, sequence: boolean) {
      const revision = readinessRevision, attributes = readyAttributes;
      return () => {
        if (revision !== readinessRevision || attributes !== readyAttributes || !authority || authority.signal.aborted ||
            sequence && (!run || run.dispatch.operationId !== operationId || run.sequenceChanged))
          fail('jessica_restoration_source_changed');
      };
    },
    observeServiceCall(raw: unknown) {
      if (!plain(raw) || !plain(raw.data)) return;
      const d = raw.data;
      if (!['vacuum', 'dreame_vacuum', 'select', 'number', 'button', 'switch'].includes(String(d.domain))) return;
      const body = d.service_data, target = plain(body) && body.entity_id;
      const targets = Array.isArray(target) ? target : typeof target === 'string' ? [target] : [];
      if (targets.length && targets.every(id => typeof id === 'string' && id !== 'all' && !id.includes('.jesica'))) return;
      // No service for this device may intervene between a profile marker
      // and the synchronous pre-POST check, even a same-value selection.
      profileMarker = undefined;
      if (run?.dispatch.plan.operation === 'station') {
        idle=undefined;
        activityBarrier(timestamp(raw.time_fired) ? Date.parse(raw.time_fired) : now());
        activityPending=true;
        const expected=run.control ?? run.dispatch;
        if (!(run.control ? run.controlSeen : run.serviceAt) && timestamp(expected.dispatchStartedAt) &&
            timestamp(raw.time_fired) && Date.parse(raw.time_fired)>=Date.parse(expected.dispatchStartedAt) &&
            Date.parse(raw.time_fired)<=now() && plain(raw.context) && typeof raw.context.user_id==='string' &&
            raw.context.user_id && raw.context.parent_id===null && d.domain==='dreame_vacuum' && d.service==='vacuum_station_action' &&
            plain(body) && Object.keys(body).length===3 && body.entity_id===device && body.operation===expected.plan.stationAction &&
            typeof body.expires_at_ms==='number' && Number.isSafeInteger(body.expires_at_ms) &&
            body.expires_at_ms>Date.parse(raw.time_fired) && body.expires_at_ms<=Date.parse(raw.time_fired)+8000 &&
            registry.underTest?.id===expected.plan.underTestId && body.expires_at_ms<=Date.parse(registry.underTest.expiresAt)) {
          if (run.control) run.controlSeen=raw.time_fired;
          else run.serviceAt=raw.time_fired;
        } else run.invalid='conflict';
        return;
      }
      // Profile writes are not robot starts. A restore after a terminal must
      // not require a second cleaning event to establish fresh readiness.
      const switchWrite = d.domain === 'switch' && (d.service === 'turn_on' || d.service === 'turn_off') &&
        plain(body) && Object.keys(body).length === 1 && typeof target === 'string' && switchIds.has(target);
      const setting = d.domain === 'number' && d.service === 'set_value' || d.domain === 'select' && d.service === 'select_option' ||
        d.domain === 'dreame_vacuum' && d.service === 'vacuum_set_cleaning_sequence';
      if (setting || d.domain === 'select' || d.domain === 'switch' || d.domain === 'number') {
        const includes = (id: string) => !targets.length || targets.includes('all') || targets.includes(id);
        if (run && includes(lockedSelectors.mode)) run.modeSelected = true;
        for (const [id,write] of selections) {
          if (!includes(id)) continue;
          // The HA ingress copies JSON records with a null prototype. Compare all own payload fields.
          if (write.seen === undefined && write.command.path === '/api/services/' + d.domain + '/' + d.service &&
              plain(body) && isDeepStrictEqual({...body},write.command.body) &&
              plain(raw.context) && typeof raw.context.user_id === 'string' && raw.context.user_id && raw.context.parent_id === null &&
              timestamp(raw.time_fired) && Date.parse(raw.time_fired) >= write.start && Date.parse(raw.time_fired) <= now())
            write.seen = Date.parse(raw.time_fired);
          else selections.delete(id);
        }
        if (run) for (const id of selectors) if (includes(id)) run.unlocks.set(id, null);
      }
      // A targeted profile switch cannot start a task. An edit fences
      // restoration above even while the terminal event is still in flight.
      if (switchWrite || setting && (!run || run.candidate || run.controlSeen && !activityPending)) {
        if (run && d.service === 'vacuum_set_cleaning_sequence') run.sequenceChanged = true;
        readinessRevision++;
        return;
      }
      idle = undefined;
      activityBarrier(timestamp(raw.time_fired) ? Date.parse(raw.time_fired) : now()); activityPending = true; activeSeen = false;
      if (!run || !timestamp(raw.time_fired) || Date.parse(raw.time_fired) < Date.parse(run.dispatchedAt)) return;
      if (run.control && !run.controlSeen && timestamp(run.control.dispatchStartedAt) &&
          Date.parse(raw.time_fired) >= Date.parse(run.control.dispatchStartedAt) && Date.parse(raw.time_fired) <= now() &&
          plain(raw.context) && typeof raw.context.user_id === 'string' && raw.context.user_id && raw.context.parent_id === null &&
          d.domain === 'vacuum' && d.service === (run.control.plan.operation === 'dock' ? 'return_to_base' : run.control.plan.operation) &&
          plain(body) && body.entity_id === device && Object.keys(body).length === 1) {
        run.controlSeen = raw.time_fired; activeSeen = true; return;
      }
      const repeats = run.dispatch.plan.profile?.repeats;
      const expectedRepeats = repeats?.length === 1 ? repeats[0] : repeats;
      if (!run.serviceAt && timestamp(raw.time_fired) && Date.parse(raw.time_fired) >= Date.parse(run.dispatchedAt) && Date.parse(raw.time_fired) <= now() &&
          plain(raw.context) && typeof raw.context.user_id === 'string' && raw.context.user_id.length > 0 && raw.context.parent_id === null &&
          plain(body) && body.entity_id === device && (run.dispatch.plan.targetKind === 'home'
            ? d.domain === 'vacuum' && d.service === 'start' && Object.keys(body).length === 1
            : d.domain === 'dreame_vacuum' && d.service === 'vacuum_clean_segment' && Object.keys(body).length === (repeats ? 3 : 2) &&
              isDeepStrictEqual(body.repeats, expectedRepeats) && isDeepStrictEqual(body.segments, run.segments.length === 1 ? run.segments[0] : run.segments))) {
        run.serviceAt = raw.time_fired;
      } else if (d.domain === 'vacuum' || d.domain === 'dreame_vacuum' || targets.some(id =>
        typeof id === 'string' && /(?:clean|start|stop|pause|resume|dock|shortcut|return)/iu.test(id))) {
        run.invalid = 'conflict';
        run.intervened = true;
        delete run.pause;
      }
    },
    prepareRequest(frame: unknown): string | null {
      if (!plain(frame) || !plain(frame.event) || !plain(frame.event.data) || !timestamp(frame.event.time_fired)) fail('jessica_completion_event_invalid');
      const event = frame.event, d = event.data, at = event.time_fired;
      if (!plain(d) || !timestamp(at) || Date.parse(at) > now()) fail('jessica_completion_event_invalid');
      if (typeof d.entity_id !== 'string') fail('jessica_completion_event_invalid');
      const fired = Date.parse(at);
      if (event.event_type === 'dreame_vacuum_task_status') {
        if (d.entity_id !== taskAlias) return null;
        const afterBarrier = fired >= readinessAfter;
        activityBarrier(fired);
        if (run?.dispatch.plan.operation==='station') {
          if (fired<Date.parse(run.dispatchedAt)) return null;
          // b24 also emits job events for tray work. They cannot prove an effect.
          const tray=run.dispatch.plan.stationAction==='clean_tray' && run.serviceAt && fired>=Date.parse(run.serviceAt) &&
            !run.ended && emptyScope(d.active_segments) && !otherScope(d) && !interrupted(d) &&
            (d.status==='IDLE' || d.status==='STANDBY');
          if (tray && d.completed===false && !run.nativeStartAt && isDeepStrictEqual(d.station_task_transition,[0,27]))
            run.nativeStartAt=at;
          else if (!(tray && d.completed===true && run.station?.state==='tray' &&
              isDeepStrictEqual(d.station_task_transition,[27,0]))) run.invalid='conflict';
          return null;
        }
        if (run && fired >= Date.parse(run.dispatchedAt)) {
          // Dreame task events can carry an empty point dictionary after clearing cruise targets.
          const points = d.active_cruise_points;
          observeScope(run, plain(points) && Object.keys(points).length === 0
            ? { ...d, active_cruise_points: [] } : d, registry);
        }
        const returned = d.completed === true && (d.status === 'CHARGING' || d.status === 'BACK_HOME');
        // Dreame can retain PAUSED on the final task event after an owned
        // return-to-base. This only permits a fresh physical readiness read.
        const terminated = d.completed === true && d.status === 'PAUSED' &&
          run?.control?.plan.operation === 'dock' && run.controlSeen && !run.invalid &&
          !run.blocked && !run.faultAt && !run.interruption;
        if (d.completed === false) { idle = undefined; activityPending = true; activeSeen = afterBarrier; }
        else if (activeSeen && afterBarrier && (returned || terminated)) {
          activityPending = false; activeSeen = false;
        } else if (d.completed !== true) { activityPending = true; activeSeen = false; }
        if (run && fired >= Date.parse(run.dispatchedAt)) {
          if (run.room) {
            if (fired < run.room.lastEvent || d.did !== run.room.device || !sameMap(d) || d.status !== 'CHARGING' || !returned ||
                !matchesSegments(d.active_segments,run.segments) || !run.room.returnAt) {
              if (run.room.pausedAt) run.invalid = 'conflict';
              delete run.room;
            } else {
              run.room.chargingAt ??= at;
              run.room.lastEvent = fired;
            }
          }
          if (returned || run.controlSeen && run.control?.plan.operation === 'stop' && d.completed === true) run.ended = true;
          if (run.faultPause && run.ended && d.completed === false) run.invalid = 'conflict';
          const faultPaused = !run.ended && run.faultPause && !run.faultPause.resumed && !run.candidate &&
            fired >= Date.parse(run.faultPause.at);
          if (!run.control && !faultPaused && /PAUS/iu.test(String(d.status))) run.invalid ||= 'pause';
          if (!run.control && (interrupted(d) || /(?:CANCEL|INTERRUPT|ABORT|STOP)/iu.test(String(d.status)))) run.interruption = true;
          if (!run.control && /(?:FAIL|ERROR)/iu.test(String(d.status))) {
            run.faultAt ??= at;
            if (run.faultPause?.resumed) delete run.faultPause;
          }
          if (d.completed === false && d.status === (run.segments.length ? 'SEGMENT_CLEANING' : 'CLEANING')) {
            if (run.pause) delete run.pause.latest;
            if (run.control) {
              // A scope-free echo during the observed clear is not a new
              // launch. It cannot itself prove stop, readiness or release.
              const clearing = run.stopClearedAt && run.nativeStartAt && !run.ended && !run.candidate &&
                fired >= run.stopClearedAt && fired - run.stopClearedAt <= WARNING_EVENT_MAX_AGE_MS &&
                emptyScope(d.active_segments) && plain(d.active_cruise_points) && !Object.keys(d.active_cruise_points).length;
              if (!clearing) run.invalid = 'conflict';
            } else if (run.nativeStartAt && run.nativeStartAt !== at) {
              if (run.faultPause && faultPaused && !run.faultPause.nativeResume) run.faultPause.nativeResume = true;
              else run.invalid = 'conflict';
            } else {
              if (!run.nativeStartAt && run.serviceAt && run.segments.length === 1 && run.dispatch.plan.roomTaskSignal &&
                  !run.dispatch.plan.profile && sameMap(d) && matchesSegments(d.active_segments,run.segments) && typeof d.did === 'string' && d.did)
                run.room = {device:d.did,lastEvent:fired};
              run.nativeStartAt = at;
            }
          } else if (d.completed === false && /CLEANING/u.test(String(d.status)) && !/PAUSED/u.test(String(d.status))) run.invalid = 'conflict';
        }
      } else if (event.event_type === 'state_changed' && typeof d.entity_id === 'string' && selectors.has(d.entity_id)) {
        const id = d.entity_id, old = d.old_state, next = d.new_state;
        const changed = !plain(old) || !plain(next) || old.state !== next.state;
        // Mode options can change without a new value revision.
        const revision = id === lockedSelectors.mode ? 'last_changed' : 'last_updated';
        if (!changed && id === lockedSelectors.mode && timestamp(old.last_changed) && old.last_changed === next.last_changed) return null;
        // App edits can bypass HA service calls. Both write fences must
        // observe the change even when a restart dropped the original run.
        profileMarker = undefined;
        readinessRevision++;
        if (!run || fired < Date.parse(run.dispatchedAt)) return null;
        const field = run.dispatch.plan.profile?.fields.find(f =>
          f.key !== 'sequence' && profileEntityId(f.key, f.segment) === id);
        if (!field || !lockId(field)) return null;
        if (plain(next) && next.entity_id === id && next.state === 'unavailable' && !run.unlocks.has(id)) return null;
        if (!run.unlocks.has(id) && plain(old) && plain(next) && old.entity_id === id && next.entity_id === id &&
          (id !== lockedSelectors.mode || field.value === 'mopping_after_sweeping') &&
          old.state === 'unavailable' && next.state === field.value && timestamp(old[revision]) && timestamp(next[revision]) &&
          Date.parse(old[revision]) >= Date.parse(run.dispatchedAt) && Date.parse(old[revision]) < Date.parse(next[revision]) &&
          Date.parse(next[revision]) <= fired) {
          run.unlocks.set(id, { locked: old[revision], restored: next[revision] });
        } else run.unlocks.set(id, null);
        return null;
      } else if (event.event_type === 'state_changed' && d.entity_id === COMPLETION_HISTORY_ENTITY) {
        // HA can republish the same history after an availability gap. Only
        // a newer valid baseline can admit a new start. Never bridge a run.
        const state = d.new_state;
        if (plain(state) && state.entity_id === COMPLETION_HISTORY_ENTITY &&
            (state.state === 'unavailable' || state.state === 'unknown') && plain(state.attributes) &&
            timestamp(state.last_updated) && Date.parse(state.last_updated) <= fired) {
          const at = Date.parse(state.last_updated);
          // A delayed gap can intersect this run even after a newer baseline arrived.
          if (run && at >= run.baseline.updatedAt) run.invalid = 'conflict';
          if (at <= historyUnavailableAt || history && at < history.updatedAt) return null;
          historyUnavailableAt = at;
          history = undefined;
          idle = undefined;
          activityBarrier(fired);
          return null;
        }
        updateHistory(d.new_state, at);
        if (run?.candidate && history && now() - history.updatedAt <= WARNING_EVENT_MAX_AGE_MS) {
          return JSON.stringify({ schemaVersion: 1, kind: 'jessica.history-event', entity: COMPLETION_HISTORY_ENTITY,
            timeFired: at, lastUpdated: new Date(history.updatedAt).toISOString() });
        }
      } else if (event.event_type === 'state_changed' && d.entity_id === SENSOR_FIELDS.chargingStatus) {
        readinessRevision++;
      } else if (event.event_type === 'state_changed' && d.entity_id === device) {
        const state = d.new_state;
        if (!plain(state) || state.entity_id !== device || !plain(state.attributes)) fail('jessica_completion_event_invalid');
        observeVacuum(frame, at, state, state.attributes);
        if (run?.pause?.latest && Date.parse(run.pause.latest) - Date.parse(run.pause.since) >= WARNING_EVENT_MAX_AGE_MS)
          return prepareJessicaCompletionEvent(frame);
      } else return null;
      if (!idle || now() - Date.parse(idle.task.sourceReadAt) > WARNING_EVENT_MAX_AGE_MS) return null;
      return JSON.stringify(idle);
    },
    async readEvidence(input: { request: string; source: { ref: string; inputId: string } }, binding: OwnedRoom, observed: Observation | null | undefined,
      control?: {id:string; at:string} | null) {
      const bound = authority, active = run, first = active?.candidate;
      // A verified stop/dock has its own immutable operation result. In the
      // absence of history, a settled return can establish only uncertainty.
      if (!bound || bound.signal.aborted || !observed || binding.plan.operation !== 'station' && observed.state !== 'cleaning') return null;
      const event = projectJessicaCompletionEvent(JSON.parse(input.request), registry, now());
      const segments = binding.plan.rooms.map(r=>r.segmentId), mapId = registry.mapBinding.mapId;
      const common = { level:'authenticated' as const,sourceRef:input.source.ref,inputId:input.source.inputId,
        operationId:binding.owner.operationId,ownerGeneration:binding.owner.generation,requestHash:binding.requestHash,planHash:binding.planHash,
        mapId,mapFingerprint:registry.mapFingerprint,mapGeneration:registry.mapBinding.generation,segments };
      if (binding.plan.operation==='station') {
        const action=binding.plan.stationAction, end=active?.station;
        if (!action || action==='stop_drying' || !observed.station || !active?.ended || !end || end.state!=='idle' ||
            !active.serviceAt || !isDeepStrictEqual(event,idle) || !dockedEnd ||
            active.dispatch.operationId!==binding.owner.operationId || active.dispatch.resourceGeneration!==binding.owner.generation ||
            active.dispatch.planHash!==binding.planHash || active.dispatch.requestHash!==binding.requestHash ||
            active.control?.operationId!==control?.id) return null;
        const proof: Static<typeof stationCycle> = {...common, version:'6',
          start:{observedAt:observed.observedAt,sourceReadAt:observed.station.sourceReadAt,geometry:null},
          terminal:{observedAt:event.timeFired,sourceReadAt:end.sourceReadAt,successful:true,interrupted:false,historyRef:null,mapId,segments},
          identity:{kind:'station-cycle',action,dispatchedAt:active.dispatchedAt,serviceAt:active.serviceAt,
            control:control ?? null,stopServiceAt:active.controlSeen ?? null}};
        const current = () => run===active && !active.invalid && !active.candidate && !activityPending &&
          active.station?.state==='idle' && active.control?.operationId===control?.id;
        if (!current() || !completionIdentityValid(proof,binding.createdAt)) return null;
        return {proof:freeze(proof),assertCurrent(value:unknown) {
          bound.signal.throwIfAborted(); bound.assertCurrent();
          if (!current() || !isDeepStrictEqual(value,proof)) fail('jessica_station_witness_changed');
        }};
      }
      const start = { observedAt: observed.observedAt, segments };
      const scopedStart = { ...start, geometry: binding.plan.homeGeometrySha256 ?? null };
      const endedAt = control?.at ?? idle?.task.sourceReadAt;
      const room = active?.room;
      // A normal dock can precede history. Only a witnessed return pause
      // or the end of actual station work justifies settling without it.
      const corroboratedAt = room?.pausedAt ?? (active?.settledAt === endedAt ? active?.maintenanceAt : undefined);
      if (!control && active && room?.returnAt && room.chargingAt && corroboratedAt && endedAt &&
          active.serviceAt && active.nativeStartAt && dockedEnd && isDeepStrictEqual(event,idle) &&
          !first && !active.invalid && !active.control && !activityPending && !active.interruption && !active.blocked &&
          active.dispatch.operationId === binding.owner.operationId && active.dispatch.resourceGeneration === binding.owner.generation &&
          active.dispatch.planHash === binding.planHash && active.dispatch.requestHash === binding.requestHash) {
        const proof: Static<typeof verifiedRoomEnd> = { ...common, version:'5', start:{...start,geometry:null}, outcome:'uncertain',
          terminal:{observedAt:event.timeFired,sourceReadAt:endedAt,successful:false,interrupted:false,historyRef:null,mapId,segments},
          identity:{kind:'verified-room-end',dispatchedAt:active.dispatchedAt,serviceAt:active.serviceAt,
            nativeStartAt:active.nativeStartAt,returnAt:room.returnAt,chargingAt:room.chargingAt,
            corroboration:room.pausedAt ? 'segment-docking-paused' : 'station-work',corroboratedAt} };
        if (!completionIdentityValid(proof,binding.createdAt) || !historyStartMatches(proof,observed)) return null;
        const end = dockedEnd;
        const current = () => run === active && active.room === room && !active.control && !active.invalid &&
          !active.interruption && !active.blocked && !activityPending && !!idle && dockedEnd === end &&
          !active.candidate && !!history && isDeepStrictEqual(history.rows,active.baseline.rows);
        const snapshot = projectCompletionHistory(await readEntity(COMPLETION_HISTORY_ENTITY,bound),now());
        if (!current() || snapshot.updatedAt < history!.updatedAt || !isDeepStrictEqual(snapshot.rows,active.baseline.rows)) return null;
        return {proof:freeze(proof),historySha256:historyDigest(snapshot.rows),assertCurrent(value:unknown) {
          bound.signal.throwIfAborted(); bound.assertCurrent();
          if (!current() || !isDeepStrictEqual(value,proof)) fail('jessica_completion_witness_changed');
        }};
      }
      if (endedAt && Date.parse(endedAt) > Date.parse(observed.observedAt) && Date.parse(endedAt) <= Date.parse(event.timeFired) &&
          (control || isDeepStrictEqual(event,idle) && active && !first && !active.control && !active.invalid &&
            active.serviceAt && active.settledAt === endedAt && !activityPending &&
            active.dispatch.operationId === binding.owner.operationId &&
            active.dispatch.resourceGeneration === binding.owner.generation)) {
        if (!control) {
          const snapshot = projectCompletionHistory(await readEntity(COMPLETION_HISTORY_ENTITY,bound),now());
          if (!active || !isDeepStrictEqual(idle,event) || active.candidate || !isDeepStrictEqual(snapshot.rows,active.baseline.rows)) return null;
        }
        const proof: Static<typeof observedEnd> = { ...common,version:'5',start:scopedStart,
          terminal:{observedAt:event.timeFired,sourceReadAt:endedAt,successful:false,interrupted:!!control,historyRef:null,mapId,segments},
          outcome:control?'interrupted':'uncertain',identity:{kind:'observed-end',control:control ?? null} };
        return {proof:freeze(proof),assertCurrent(value:unknown) {
          bound.signal.throwIfAborted(); bound.assertCurrent();
          if (run !== active || !isDeepStrictEqual(value,proof) || !control && (active?.candidate || active?.invalid || activityPending))
            fail('jessica_completion_witness_changed');
        }};
      }
      if (control || !active || active.control || active.invalid || !first ||
          (active.segments.length ? !matchesSegments(observed.activeSegments, active.segments) :
            !observed.homeTask || observed.homeTask.geometrySha256 !== binding.plan.homeGeometrySha256) || active.dispatch.operationId !== binding.owner.operationId ||
          active.dispatch.resourceGeneration !== binding.owner.generation || active.dispatch.requestHash !== binding.requestHash ||
          active.dispatch.planHash !== binding.planHash || (active.serviceAt && Date.parse(active.serviceAt) > Date.parse(observed.observedAt)) ||
          (active.nativeStartAt && Date.parse(active.nativeStartAt) > Date.parse(active.dispatchedAt) + CLEAN_START_WINDOW_MS)) return null;
      const snapshot = projectCompletionHistory(await readEntity(COMPLETION_HISTORY_ENTITY, bound), now());
      recordHistory(active, snapshot, new Date(now()).toISOString());
      const { key, row } = first;
      observeScope(active,row,registry);
      if (active.invalid || active.control || !history || !isDeepStrictEqual(history.rows, snapshot.rows) || key !== Math.max(...snapshot.rows.keys()) ||
          first.publishedAt <= active.baseline.updatedAt || row.status !== (active.segments.length ? 'Room cleaning' : 'Cleaning') ||
          (row.saved_map_id != null && row.saved_map_id !== mapId)) return null;
      const duration = row.cleaning_time;
      const minutes = typeof duration === 'string' ? /^(\d+) min$/u.exec(duration) : null;
      if (duration != null && !minutes) return null;
      const terminal = { observedAt: first.observedAt, sourceReadAt: new Date(first.publishedAt).toISOString(), successful: true, interrupted: false,
        historyRef: 'ha:' + COMPLETION_HISTORY_ENTITY + ':' + key, mapId, segments };
      const identity = { dispatchedAt: active.dispatchedAt, historyStart: key, previousHistoryHead: Math.max(...active.baseline.rows.keys()),
        minutes: minutes ? Number(minutes[1]) : null };
      const outcome = () => {
        const stopped = interrupted(row) || active.interruption;
        const continued = active.faultPause?.resumed && active.faultAt && active.serviceAt &&
          key * 1000 < Date.parse(active.faultAt) && Date.parse(active.faultAt) >= Date.parse(observed.observedAt);
        if (row.completed === true && (!active.faultAt || continued) && !active.blocked && !stopped) return 'completed';
        if (row.completed !== false || stopped && (active.faultAt || active.blocked)) return 'uncertain';
        if (stopped) return 'interrupted';
        if (active.blocked) return 'failed';
        return active.faultAt && Date.parse(active.faultAt) >= Date.parse(observed.observedAt) &&
          Date.parse(active.faultAt) <= first.publishedAt ? 'failed' : 'uncertain';
      };
      const result = outcome();
      const ordinary = result === 'completed' && active.segments.length === 1 && !binding.plan.profile;
      if (!ordinary && !active.serviceAt) return null;
      const scoped = { ...common, terminal, start: scopedStart,
        identity: { ...identity, kind: 'inferred-cleaning-history' as const, serviceAt: active.serviceAt!, historySegment: null } };
      const proof: JessicaCompletionProof = ordinary ? { ...common, terminal, version: '3', start,
        identity: { ...identity, kind: 'inferred-room-history', historySegment: emptyScope(row.active_segments) ? null : active.segments[0]! } } :
        result === 'completed' ? { ...scoped, version:'4' } : { ...scoped, version:'5', outcome:result,
          terminal:{ ...terminal, successful:false, interrupted:result === 'interrupted' } };
      if (!completionIdentityValid(proof, binding.createdAt)) return null;
      const assertCurrent = (value: unknown) => {
        bound.signal.throwIfAborted(); bound.assertCurrent();
        if (run !== active || active.invalid || active.control || outcome() !== result || !history || !isDeepStrictEqual(snapshot.rows, history.rows) || !isDeepStrictEqual(value, proof))
          fail('jessica_completion_witness_changed');
      };
      assertCurrent(proof); return { proof: freeze(proof), historySha256:historyDigest(snapshot.rows), assertCurrent };
    },
    // An advisory is never a terminal proof. Preserve the original owner and
    // leave a later, independently admissible resolution possible.
    readAdvisory(event:ReturnType<typeof projectJessicaCompletionEvent>, binding:OwnedRoom, observed:Observation, exhausted:boolean) {
      const active = run, bound = authority;
      if (!bound || event.kind !== 'jessica.completion-event' || event.hasError || binding.plan.operation !== 'station' && observed.state !== 'cleaning' ||
          Date.parse(event.task.sourceReadAt) <= Date.parse(observed.observedAt) ||
          active && (active.control || active.dispatch.operationId !== binding.owner.operationId ||
            active.dispatch.resourceGeneration !== binding.owner.generation || active.dispatch.planHash !== binding.planHash ||
            active.dispatch.requestHash !== binding.requestHash)) return null;
      const current = () => {
        bound.signal.throwIfAborted();
        bound.assertCurrent();
        return run === active && !active?.control;
      };
      const pause = active?.pause;
      const pauseBound = () => active?.invalid !== 'conflict' && !active?.blocked;
      if (pause?.latest && pauseBound() && event.task.sourceReadAt === pause.latest && Date.parse(pause.since) > Date.parse(observed.observedAt) &&
          Date.parse(pause.latest) - Date.parse(pause.since) >= WARNING_EVENT_MAX_AGE_MS)
        return {kind:'pause' as const, episode:pause.episode, current:()=>current() && pauseBound() && active?.pause === pause &&
          !!pause.latest && !active.candidate && !active.ended && !active.interruption && !active.intervened};
      // A dock alone can precede publication. Require loss of continuity,
      // conflicting evidence or a witnessed end of station work without history.
      if (!dockedEnd || !isDeepStrictEqual(idle,event)) return null;
      const end = dockedEnd, candidate = active?.candidate;
      const unresolved = () => !!idle && dockedEnd === end && active?.candidate === candidate &&
        (!active || active.invalid || !!active.candidate || !!active.room?.pausedAt || exhausted);
      return unresolved() ? {kind:'unverified' as const,episode:binding.createdAt,current:()=>current() && unresolved()} : null;
    },
    async readReadiness(_binding?:OwnedRoom, grant?:import('./operation-state.js').NotificationGrant) {
      if (!authority || activityPending || run?.control && (!run.controlSeen || run.invalid)) return null;
      const revision = readinessRevision;
      const expected = grant && 'historySha256' in grant.preparation ? grant.preparation.historySha256 : null;
      const end = grant?.proof.identity.kind === 'verified-room-end' ? grant.proof.identity : null;
      const unchanged = () => grant?.proof.version==='6' ? !run?.invalid && !run?.candidate : !expected || (!run?.invalid && history && historyDigest(history.rows) === expected &&
        (end ? grant!.proof.mapFingerprint === registry.mapFingerprint && grant!.proof.mapGeneration === registry.mapBinding.generation &&
          grant!.proof.mapId === registry.mapBinding.mapId && (!run || run.dispatch.operationId === grant!.proof.operationId &&
            run.room?.chargingAt === end.chargingAt && !run.interruption && !run.blocked && !run.candidate && !run.control)
          : history.updatedAt >= Date.parse(grant!.proof.terminal.sourceReadAt)));
      if (expected) {
        if (!unchanged()) return null;
        const fresh = projectCompletionHistory(await readEntity(COMPLETION_HISTORY_ENTITY,authority),now());
        if (!history || fresh.updatedAt < history.updatedAt || historyDigest(fresh.rows) !== expected) return null;
      }
      const [vacuum, charge] = await Promise.all([readEntity(device, authority), readEntity(SENSOR_FIELDS.chargingStatus, authority)]);
      const observedAt = new Date(now()).toISOString();
      if (activityPending || revision !== readinessRevision || !plain(vacuum) || vacuum.entity_id !== device || !plain(vacuum.attributes) ||
          !plain(charge) || charge.entity_id !== SENSOR_FIELDS.chargingStatus || !timestamp(charge.last_updated) || Date.parse(charge.last_updated) > now() || !['charging', 'charging_completed'].includes(String(charge.state))) return null;
      const sourceReadAt = readySample(vacuum, vacuum.attributes);
      if (grant?.proof.version==='6') {
        const station=stationSample(vacuum,now());
        if (station?.state!=='idle' || !sameMap(vacuum.attributes) ||
            !roomsMatch(vacuum,vacuum.attributes,observedAt) || Date.parse(station.sourceReadAt)<=Date.parse(grant.proof.terminal.observedAt) ||
            grant.proof.mapFingerprint!==registry.mapFingerprint || grant.proof.mapGeneration!==registry.mapBinding.generation) return null;
      }
      if (!sourceReadAt || !unchanged() || end && (Date.parse(charge.last_updated) <= Date.parse(end.returnAt) ||
          interrupted(vacuum.attributes) || !sameMap(vacuum.attributes) || !roomsMatch(vacuum,vacuum.attributes,observedAt))) return null;
      const observation = { deviceEntity: device, observedAt, sourceReadAt, state: 'docked', task: 0,
        charging: charge.state, hasError: false, pendingTask: false, stationIdle: true };
      return { observation, assertCurrent(value: JessicaCompletionReadiness) {
        authority!.assertCurrent();
        if (activityPending || readinessRevision !== revision || !unchanged() || !isDeepStrictEqual(value, observation)) fail('jessica_readiness_changed');
      } };
    },
  };
}
