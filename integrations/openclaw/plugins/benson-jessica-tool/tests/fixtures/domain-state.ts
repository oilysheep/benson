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

export function profileFixture(locks = false, f = fixture(), advance = f.tick) {
  const map = f.evidence.map!, registry = loadRegistry(f.registry);
  const entity = 'vacuum.jesica_jesica';
  const attrs = { battery: 97, active_segments: [] as number[], current_segment: 8, has_error: false,
    selected_map_id: map.mapId, selected_map: map.mapName, rooms: { [map.mapName]: map.rooms },
    shortcuts: Object.fromEntries(map.shortcuts.map(item => [String(item.id), { id:item.id,map_id:item.mapId,tasks:item.tasks }])),
    cleaning_mode: 'Sweeping and mopping', wetness_level: 25, suction_level: 'Standard',
    cleaning_sequence: map.rooms.map(r => r.id).sort((a,b) => a-b) };
  const original = structuredClone(attrs);
  const activeOptions = { customized_cleaning:false, cleangenius:'Off', cleangenius_cleaning:false,
    cleaning_route:'Quick', self_clean_frequency:'By area' };
  const selectors: Record<string, [string, object]> = {
    'select.jesica_cleangenius': ['off',{options:['off','routine_cleaning','deep_cleaning']}],
    'switch.jesica_customized_cleaning': ['off', {}], 'switch.jesica_self_clean': ['on', {}],
    'select.jesica_cleaning_mode': ['sweeping_and_mopping', {options:['sweeping','mopping','sweeping_and_mopping','mopping_after_sweeping']}],
    'select.jesica_self_clean_frequency': ['by_area', {options:['by_area','by_time','by_room']}],
    'number.jesica_self_clean_area': ['20', { min:10, max:35, step:1 }],
    'select.jesica_cleaning_route': ['standard', {options:['standard','quick']}],
    'select.jesica_suction_level': ['standard', {options:['quiet','standard','strong','turbo']}],
    'number.jesica_wetness_level': ['25', { min:1, max:32, step:1 }],
  };
  const effects: string[] = [];
  const starts: unknown[] = [];
  const timestamps = new Map<string,string>(), initial = f.clock().toISOString();
  const transport = {
    async get(path: string) {
      const entity_id = path.slice('/api/states/'.length), last_updated = f.clock().toISOString();
      const cleaning = !!attrs.active_segments.length;
      if (entity_id === entity) return { entity_id, last_updated, attributes: { ...structuredClone(attrs),
        error:'No error',task_status_device_observation:{value:cleaning ? 3 : 0,source_read_at:last_updated},
        ...(cleaning ? { ...activeOptions, current_segment:attrs.active_segments[0] } : {}) }, state: cleaning ? 'cleaning' : 'docked' };
      if (entity_id === 'sensor.jesica_task_status') return { entity_id, last_updated, state: cleaning ? 'room_cleaning' : 'completed' };
      const [state, attributes] = selectors[entity_id]!;
      if (locks && cleaning && ['switch.jesica_customized_cleaning','select.jesica_cleangenius','select.jesica_cleaning_route',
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
      } else if (path.endsWith('vacuum_set_cleaning_sequence')) attrs.cleaning_sequence = body.cleaning_sequence;
      else {
        timestamps.set(body.entity_id, f.clock().toISOString());
        selectors[body.entity_id]![0] = String(body.option ?? body.value);
        if (body.entity_id === 'number.jesica_wetness_level') attrs.wetness_level = body.value;
        if (body.entity_id === 'select.jesica_cleaning_mode') attrs.cleaning_mode = body.option[0]!.toUpperCase() + body.option.slice(1).replaceAll('_', ' ');
        if (body.entity_id === 'select.jesica_suction_level') attrs.suction_level = body.option[0]!.toUpperCase() + body.option.slice(1);
      }
      return { accepted: true };
    },
  };
  return { f, registry, transport, selectors, activeOptions, attrs, original, effects, starts, timestamps };
}
