import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decode } from '../../../../benson-routing/core/value.js';
import { createDomainCore } from '../../../../../../agents/jessica-vacuum/lib/domain-core.js';
import { RegistrySchema, MapSchema } from '../../../../../../agents/jessica-vacuum/lib/schemas.js';
import { preconditions } from '../../../../../../agents/jessica-vacuum/lib/verification.js';
import { loadRegistry } from '../../../../../../agents/jessica-vacuum/lib/registry.js';
import { createOperationState, type Intent, type StateRecords } from '../../../../../../agents/jessica-vacuum/lib/operation-state.js';
import type { AtomicKeyedState, StateObservation, StateWrite, InvocationAuthority, MutationGuard, DeviceSnapshot } from '../../../../../../agents/jessica-vacuum/lib/ports.js';
export class MemoryState implements AtomicKeyedState<StateRecords> {
  readonly data = new Map<string, unknown>();
  readonly tokens = new Map<string, object>();
  writes = 0;
  failWrite = 0;
  beforeLookup: ((key: string) => Promise<void>) | undefined;
  async lookup(key: string): Promise<unknown> { await this.beforeLookup?.(key); return structuredClone(this.data.get(key)); }
  async observe(key: string): Promise<StateObservation<unknown>> {
    let token = this.tokens.get(key); if (!token) { token = {}; this.tokens.set(key, token); }
    return { value: structuredClone(this.data.get(key)), token };
  }
  async compareAndSet(key: string, observed: StateObservation<unknown>, value: unknown): Promise<StateWrite> {
    if (this.tokens.get(key) !== observed.token) return 'conflict';
    this.write(key, value); return 'applied';
  }
  async registerIfAbsent(key: string, value: unknown): Promise<boolean> { if (this.data.has(key)) return false; this.write(key, value); return true; }
  private write(key: string, value: unknown) {
    if (++this.writes === this.failWrite) throw new Error('fixture storage outage');
    this.data.set(key, structuredClone(value)); this.tokens.set(key, {});
  }
}
export function fixture(root = '.', clockSource?: () => Date) {
  const read = (path: string): unknown => JSON.parse(readFileSync(resolve(root, path), 'utf8'));
  let millis = Date.parse('2026-10-17T12:00:00Z');
  const clock = clockSource ?? (() => new Date(millis)), tick = () => { millis += 1_000; };
  const registry = decode(RegistrySchema, read('agents/jessica-vacuum/config/registry.v1.json'), 'fixture_registry');
  const policy = read('agents/jessica-vacuum/config/policy.v2.json');
  const map = decode(MapSchema, read('agents/jessica-vacuum/tests/fixtures/map-stage2-live.json'), 'fixture_map'); map.observedAt = clock().toISOString();
  const identity = { source: 'trusted_runtime', senderId: 'oren', channelKind: 'direct', perSenderVerified: true };
  const room = registry.rooms.find(item => item.slug === 'living_room'); if (!room) throw new Error('fixture room missing');
  const request = { operation: 'clean', target: { kind: 'rooms', rooms: [room.slug] } };
  const at = clock().toISOString();
  const evidence: DeviceSnapshot = { map, status: { observedAt: at, sourceUpdatedAt: at, state: 'docked', activeSegments: [], currentSegment: null },
    taskDevice: { value: 0, sourceReadAt:at },
    taskStatus: { state: 'completed', observedAt: at, sourceUpdatedAt: at }, taskId: null, taskScope: null, settings: {}, settingSources: null, error: null };
  const core = createDomainCore(registry, policy), plan = core.prepareExecute(request, identity, evidence, clock());
  const intent: Intent = { version: '1', requestKey: 'key', requestHash: 'request-hash', planHash: 'plan-hash', requestEpoch: 'epoch', requesterId: 'oren', operationId: 'j4-fixture',
    plan, phase: 'prepared', stepIndex: 0, before: preconditions(plan, evidence, clock(), loadRegistry(registry)), suctionAlreadySet: false,
    appliedSettings: {}, lastObservation: null, createdAt: at };
  const store = new MemoryState(), state = createOperationState(store), abort = new AbortController();
  let live = true;
  const authority: InvocationAuthority = { signal: abort.signal, assertCurrent() { if (!live) throw new Error('invocation retired'); } };
  return { store, state, intent, registry, policy, identity, request, evidence, room, clock, tick, authority, abort, retire: () => { live = false; } };
}

export function allowReadProjections(f: ReturnType<typeof fixture>, ...projections: string[]) {
  for (const projection of projections) {
    f.registry.capabilities.push({ name: 'read_' + projection, support: 'verified',
      observedAt: f.clock().toISOString(), provenance: 'Isolated projection fixture' });
  }
}

export const deviceSettings = (source_read_at:string) => ({version:1,source_read_at,mode:'sweeping_and_mopping',
  suction:'standard',wetness:25,route:'standard',customized:false,cleangenius:'off',self_clean:true,frequency:'by_area',interval:20});

export function profileFixture(locks = false, f = fixture(), advance = f.tick) {
  const map = f.evidence.map!, registry = loadRegistry(f.registry);
  const entity = 'vacuum.jesica_jesica';
  const attrs = { battery: 97, active_segments: [] as number[], current_segment: 8, has_error: false,
    selected_map_id: map.mapId, selected_map: map.mapName, rooms: { [map.mapName]: map.rooms },
    shortcuts: Object.fromEntries(map.shortcuts.map(item => [String(item.id), { id:item.id,map_id:item.mapId,tasks:item.tasks }])),
    cleaning_mode: 'Sweeping and mopping', wetness_level: 25, suction_level: 'Standard',
    cleaning_sequence: map.rooms.map(r => r.id).sort((a,b) => a-b) };
  const original = structuredClone(attrs);
  const activeOptions = { customized_cleaning:false,
    cleaning_route:'Quick', self_clean_frequency:'By area' };
  const selectors: Record<string, [string, object]> = {
    'select.jesica_cleangenius': ['off',{options:['off','routine_cleaning','deep_cleaning']}],
    'switch.jesica_customized_cleaning': ['off', {}], 'switch.jesica_self_clean': ['on', {}],
    'select.jesica_cleaning_mode': ['sweeping_and_mopping', {options:['sweeping','mopping','sweeping_and_mopping','mopping_after_sweeping']}],
    'switch.jesica_mop_extend': ['on',{}], 'switch.jesica_gap_cleaning_extension': ['off',{}],
    'switch.jesica_mopping_under_furnitures': ['on',{}],
    'select.jesica_mop_extend_frequency': ['high',{options:['standard','intelligent','high']}],
    'switch.jesica_clean_carpets_first': ['off',{}],
    'switch.jesica_max_suction_power':['off',{}],
    'switch.jesica_collision_avoidance':['off',{}], 'switch.jesica_obstacle_avoidance':['off',{}],
    'switch.jesica_carpet_boost': ['off',{}], 'switch.jesica_intensive_carpet_cleaning': ['off',{}],
    'select.jesica_mop_wash_level': ['daily', {options:['water_saving','daily','deep']}],
    'select.jesica_self_clean_frequency': ['by_area', {options:['by_area','by_time','by_room']}],
    'number.jesica_self_clean_area': ['20', { min:10, max:35, step:1 }],
    'select.jesica_cleaning_route': ['standard', {options:['standard','quick']}],
    'select.jesica_suction_level': ['standard', {options:['quiet','standard','strong','turbo']}],
    'number.jesica_wetness_level': ['25', { min:1, max:32, step:1 }],
  };
  const effects: string[] = [];
  const starts: unknown[] = [];
  const timestamps = new Map<string,string>(), initial = f.clock().toISOString();
  const launchLock = /^(?:switch\.jesica_(?:intensive_carpet_cleaning|clean_carpets_first)|select\.jesica_(?:mop_extend_frequency|cleangenius)|select\.jesica_room_\d+_cleaning_(mode|times))$/u;
  const observed = { settings: {} as Record<string, unknown>, rooms: {} as Record<string, unknown> };
  const transport = {
    async get(path: string) {
      const entity_id = path.slice('/api/states/'.length), last_updated = f.clock().toISOString();
      const cleaning = !!attrs.active_segments.length;
      const smart = selectors['select.jesica_cleangenius']![0];
      if (entity_id === entity) return { entity_id, last_updated, attributes: {
        cleangenius:smart[0]!.toUpperCase()+smart.slice(1).replaceAll('_',' '), cleangenius_cleaning:smart !== 'off',
        ...structuredClone(attrs),
        room_settings_device_observation:{version:1,source_read_at:last_updated,map_id:map.mapId,sequence:[...attrs.cleaning_sequence],
          rooms:map.rooms.map(({id}) => ({ id, mode:selectors['select.jesica_room_'+id+'_cleaning_mode']?.[0] ?? 'sweeping_and_mopping',
            suction:selectors['select.jesica_room_'+id+'_suction_level']?.[0] ?? 'standard',
            wetness:Number(selectors['number.jesica_room_'+id+'_wetness_level']?.[0] ?? 12),
            ...selectors['select.jesica_room_'+id+'_cleaning_route'] && {roomRoute:selectors['select.jesica_room_'+id+'_cleaning_route']![0]},
            repeats:selectors['select.jesica_room_'+id+'_cleaning_times']?.[0] ?? '1x'})), ...observed.rooms},
        settings_device_observation: {version:1,source_read_at:last_updated,
          mode:selectors['select.jesica_cleaning_mode']![0],suction:selectors['select.jesica_suction_level']![0],
          wetness:Number(selectors['number.jesica_wetness_level']![0]),route:selectors['select.jesica_cleaning_route']![0],
          customized:selectors['switch.jesica_customized_cleaning']![0] === 'on',cleangenius:selectors['select.jesica_cleangenius']![0],
          mopExtend:selectors['switch.jesica_mop_extend']![0] === 'on',
          gapExtension:selectors['switch.jesica_gap_cleaning_extension']![0] === 'on',
          underFurniture:selectors['switch.jesica_mopping_under_furnitures']![0] === 'on',
          extensionFrequency:selectors['select.jesica_mop_extend_frequency']![0],
          carpetsFirst:selectors['switch.jesica_clean_carpets_first']![0] === 'on',
          maxSuction:selectors['switch.jesica_max_suction_power']![0] === 'on',
          collisionAvoidance:selectors['switch.jesica_collision_avoidance']![0] === 'on',
          obstacleAvoidance:selectors['switch.jesica_obstacle_avoidance']![0] === 'on',
          carpetBoost:selectors['switch.jesica_carpet_boost']![0] === 'on',
          intensiveCarpet:selectors['switch.jesica_intensive_carpet_cleaning']![0] === 'on',
          washLevel:selectors['select.jesica_mop_wash_level']![0],
          self_clean:selectors['switch.jesica_self_clean']![0] === 'on',frequency:selectors['select.jesica_self_clean_frequency']![0],
          interval:Number(selectors['number.jesica_self_clean_'+selectors['select.jesica_self_clean_frequency']![0].slice(3)]?.[0] ?? 0),
          ...observed.settings},
        error:'No error',task_status_device_observation:{value:cleaning ? 3 : 0,source_read_at:last_updated},
        ...(cleaning ? { ...activeOptions, current_segment:attrs.active_segments[0] } : {}) }, state: cleaning ? 'cleaning' : 'docked' };
      if (entity_id === 'sensor.jesica_task_status') return { entity_id, last_updated, state: cleaning ? 'room_cleaning' : 'completed' };
      const [state, attributes] = selectors[entity_id]!;
      if (cleaning && launchLock.test(entity_id))
        return {entity_id,state:'unavailable',attributes,last_updated:timestamps.get(entity_id)!};
      if (entity_id === 'select.jesica_cleaning_mode') {
        const last_changed = timestamps.get(entity_id) ?? initial;
        if (cleaning && state === 'mopping_after_sweeping')
          return {entity_id,state:'unavailable',last_changed,last_updated,attributes};
        // Dreame removes the two-phase choice at launch without changing the selected mode.
        const options = (attributes as {options:string[]}).options;
        const restricted = cleaning && state !== 'mopping_after_sweeping';
        return { entity_id, state, last_changed, last_updated: starts.length ? last_updated : last_changed,
          attributes: {options: restricted ? options.filter(v => v !== 'mopping_after_sweeping') : options} };
      }
      if (locks && cleaning && ['switch.jesica_customized_cleaning','select.jesica_cleaning_route',
        'select.jesica_self_clean_frequency'].includes(entity_id)) return {entity_id,state:'unavailable',attributes,last_updated};
      return { entity_id, last_updated:timestamps.get(entity_id) ?? initial, state, attributes };
    },
    async post(path: string, input: unknown, guard: MutationGuard) {
      await guard.assertMutationCurrent(); guard.assertCurrent();
      const body = input as {entity_id:string;option:string;value:number;cleaning_sequence:number[];segments:number[];repeats:number[]};
      effects.push(path); advance();
      if (path.endsWith('vacuum_clean_segment')) {
        starts.push(input);
        attrs.active_segments = [body.segments].flat();
        for (const id of Object.keys(selectors)) if (launchLock.test(id)) timestamps.set(id, f.clock().toISOString());
        if (selectors['select.jesica_cleaning_mode']![0] === 'mopping_after_sweeping')
          timestamps.set('select.jesica_cleaning_mode', f.clock().toISOString());
      } else if (path.endsWith('vacuum_set_cleaning_sequence')) attrs.cleaning_sequence = body.cleaning_sequence;
      else {
        timestamps.set(body.entity_id, f.clock().toISOString());
        selectors[body.entity_id]![0] = path.endsWith('/turn_on') ? 'on' : path.endsWith('/turn_off') ? 'off' : String(body.option ?? body.value);
        if (body.entity_id === 'number.jesica_wetness_level') attrs.wetness_level = body.value;
        if (body.entity_id === 'select.jesica_cleaning_mode') {
          attrs.cleaning_mode = body.option[0]!.toUpperCase() + body.option.slice(1).replaceAll('_', ' ');
          // The installed Dreame integration can reset the global route on a mode change.
          selectors['select.jesica_cleaning_route']![0] = 'standard';
        }
        if (body.entity_id === 'select.jesica_suction_level') attrs.suction_level = body.option[0]!.toUpperCase() + body.option.slice(1);
      }
      return { accepted: true };
    },
  };
  return { f, registry, transport, selectors, activeOptions, attrs, original, effects, starts, timestamps, observed };
}
