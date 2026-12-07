import test from 'node:test';
import assert from 'node:assert/strict';
import { createHaTransport, readHaCredential } from '../../../../../agents/jessica-vacuum/lib/adapters/ha-transport.js';
import { createHaDevice } from '../../../../../agents/jessica-vacuum/lib/adapters/ha-device.js';
import { projectMap, projectSensorCollection, projectStatus, selectSensors } from '../../../../../agents/jessica-vacuum/lib/ha-read.js';
import type { MutationGuard } from '../../../../../agents/jessica-vacuum/lib/ports.js';
import { fixture } from './fixtures/domain-state.js';
test('shared credential acquisition carries cancellation without reading a real secret', async () => {
  const aborted = AbortSignal.abort();
  assert.throws(() => readHaCredential(aborted), { name: 'AbortError' });
  const f = fixture(); let received: AbortSignal | undefined;
  const transport = createHaTransport({ async readCredential(signal) { received = signal; return 'fixture-only'; },
    fetchImpl: async () => new Response('{}') });
  await transport.get('/api/states/vacuum.jesica_jesica', f.authority);
  assert.equal(received, f.authority.signal);
});
test('retiring the invocation during credential acquisition prevents the HA read', async () => {
  const f = fixture();
  let requests = 0;
  const transport = createHaTransport({ async readCredential() { f.retire(); return 'fixture-only'; },
    async fetchImpl() { requests++; return new Response('{}'); } });
  await assert.rejects(transport.get('/api/states/vacuum.jesica_jesica', f.authority));
  assert.equal(requests, 0);
});
test('HA status and maintenance retain typed values, source time and unavailable readings', () => {
  const f = fixture(), observedAt = f.clock().toISOString();
  const old = new Date(f.clock().getTime() - 60_000).toISOString();
  const future = new Date(f.clock().getTime() + 1).toISOString();
  const vacuum = { entity_id: 'vacuum.jesica_jesica', state: 'docked', last_updated: old,
    attributes: { battery: 100, current_segment: 8 } };
  const status = projectStatus(vacuum, observedAt);
  assert.equal(status.batteryLevel, 100);
  assert.equal(status.currentSegment, 8);
  assert.ok('locationMeaning' in status);
  assert.equal(status.locationMeaning, 'map_localization');
  assert.equal(status.sourceUpdatedAt, old);
  assert.throws(() => projectStatus({ ...vacuum, last_updated: future }, observedAt), { code: 'READ_INVALID' });

  const filter = { entity_id: 'sensor.jesica_filter_left', state: '16', attributes: {}, last_updated: old };
  const maintenance = (state: typeof filter) => projectSensorCollection(selectSensors([state]), 'maintenance', observedAt);
  const items = maintenance(filter);
  assert.deepEqual(items.find(item => item.name === 'filterPercent'), { name: 'filterPercent', value: 16, unit: '%',
    availability: 'available', sourceUpdatedAt: old, sourceKind: 'ha_cached_entity' });
  assert.deepEqual(items.find(item => item.name === 'dustBag'), { name: 'dustBag', value: null, unit: null,
    availability: 'unavailable', sourceUpdatedAt: null, sourceKind: 'ha_cached_entity' });
  assert.throws(() => maintenance({ ...filter, last_updated: future }), { code: 'READ_INVALID' });
  assert.throws(() => maintenance({ ...filter, state: '101' }), { code: 'READ_INVALID' });
});
test('HA map projection retains only canonical selected-map fields before closed validation', () => {
  const f = fixture(), map = f.evidence.map;
  assert.ok(map);
  const shortcuts = Object.fromEntries(map.shortcuts.map(shortcut => [String(shortcut.id), { id: shortcut.id, map_id: shortcut.mapId,
    tasks: shortcut.tasks.map(pass => pass.map(task => ({ ...task, vendor_extra: true }))), vendor_extra: true }]));
  const raw = { entity_id: 'vacuum.jesica_jesica', state: 'docked', attributes: { selected_map_id: map.mapId, selected_map: map.mapName,
    rooms: { [map.mapName]: map.rooms.map(room => ({ ...room, vendor_extra: true })), unused_map: null },
    shortcuts: { ...shortcuts, unused_map: { map_id: map.mapId + 1, tasks: null } } } };
  assert.deepEqual(projectMap(raw, f.clock().toISOString()), map);
  assert.throws(() => projectMap({ ...raw, attributes: { ...raw.attributes, rooms: { [map.mapName]: null } } }, f.clock().toISOString()), /Selected Home Assistant map/);
});
test('final POST fence runs after credential await, with no request after cancellation or owner loss', async () => {
  for (const stale of ['invocation', 'mutation', 'abort'] as const) {
    const f = fixture(); let posts = 0, owner = true;
    const guard: MutationGuard = { ...f.authority, async assertMutationCurrent() { if (!owner) throw new Error('stale owner'); } };
    const transport = createHaTransport({ async readCredential() { if (stale === 'invocation') f.retire(); else if (stale === 'mutation') owner = false; else f.abort.abort(); return 'fixture-credential'; },
      fetchImpl: async () => { posts++; return new Response('{}'); } });
    await assert.rejects(transport.post('/api/services/vacuum/start', {}, guard)); assert.equal(posts, 0);
  }
});
test('HA dispatch is allowlisted and preserves scalar/ordered collection payload semantics', async () => {
  const f = fixture(), effects: { path: string; body: unknown }[] = [];
  const transport = { async get() { throw new Error('unexpected GET'); }, async post(path: string, body: unknown) { effects.push({ path, body }); return { accepted: true }; } };
  const guard = { ...f.authority, async assertMutationCurrent() {} };
  for (const segments of [[8], [8, 11, 12]]) {
    const driver = createHaDevice(transport, { segments });
    await driver.dispatch({ kind: 'command', operation: 'clean', targetKind: 'rooms', workflowId: null, segments }, guard);
    assert.deepEqual(effects.at(-1)?.body, { entity_id: 'vacuum.jesica_jesica', segments: segments.length === 1 ? segments[0] : segments });
    await assert.rejects(driver.dispatch({ kind: 'command', operation: 'clean', targetKind: 'rooms', workflowId: null, segments: [999] }, guard), /unapproved/);
  }
  assert.equal(effects.length, 2);
});

test('device reads bind selector, task, progress, charging and home geometry to the reviewed scope', async () => {
  const f = fixture(), at = f.clock().toISOString(), map = f.evidence.map!;
  const entity = 'vacuum.jesica_jesica', signals: Record<string, unknown> = {};
  const geometry = { availability: 'available', sha256: 'de38293681d645b1b6ef43435140650b0857745e22beab905b2dbd4f2e69aa7c',
    map_id: map.mapId, device_map_list_read_at: at, saved_map_loaded_at: at, visible_segment_ids: map.rooms.map(room => room.id),
    hidden_segment_ids: [3, 9, 15, 17], no_go_count: 1, no_mop_count: 0, virtual_wall_count: 5 };
  const attributes = { battery: 97, active_segments: null, current_segment: 8, has_error: false, suction_level: 'Standard',
    selected_map_id: map.mapId, selected_map: map.mapName, rooms: { [map.mapName]: map.rooms },
    shortcuts: Object.fromEntries(map.shortcuts.map(item => [String(item.id), {id:item.id,map_id:item.mapId,tasks:item.tasks}])),
    task_status_device_observation: {value: 0, source_read_at: at}, selected_map_geometry_observation: geometry };
  signals[entity] = {entity_id: entity, state:'docked', last_updated:at, attributes};
  for (const [name, state] of Object.entries({ task_status: 'completed', cleaned_area: '1', cleaning_time: '2', charging_status: 'charging' })) {
    const id = 'sensor.jesica_' + name;
    signals[id] = {entity_id:id, state, last_updated:at};
  }
  const selector = {entity_id:'select.jesica_suction_level', state:'standard', last_updated:at, attributes:{options:['standard','strong']}};
  signals[selector.entity_id] = selector;
  const transport = { async get(path: string) { return signals[path.slice('/api/states/'.length)]; },
    async post() { throw Error('unexpected POST'); } };
  const read = (scope: Parameters<typeof createHaDevice>[1]) => createHaDevice(transport, scope, f.clock).read(f.authority);
  const home = await read({segments:[],home:true});
  assert.equal(home.taskDevice?.value, 0);
  assert.deepEqual(home.homeGeometry?.hiddenSegmentIds, geometry.hidden_segment_ids);
  assert.equal(home.homeGeometry?.noGoCount, 1);
  assert.equal(home.homeGeometry?.virtualWallCount, 5);
  const dock = await read({segments:[10], control:'dock'});
  assert.equal(dock.taskStatus?.state,'completed');
  assert.equal(dock.currentArea?.value,1);
  assert.equal(dock.currentTime?.value,2);
  assert.equal(dock.chargingStatus?.value,'charging');
  const suction = await read({segments:[10],suction:'strong'});
  assert.equal(suction.settings?.suction,'standard');
  assert.equal(suction.deviceSuction,'standard');
  assert.deepEqual(suction.options?.suction, selector.attributes.options);
  assert.equal(suction.settingSources?.suction?.sourceUpdatedAt,at);
  selector.attributes.options = ['standard'];
  await assert.rejects(read({segments:[10],suction:'strong'}));
  attributes.has_error = true;
  assert.equal((await read({segments:[10]})).error, 'DEVICE_ERROR_OR_UNKNOWN');
  delete signals['sensor.jesica_task_status'];
  await assert.rejects(read({segments:[10]}));
});

test('home, suction and controls issue only the reviewed POST and target set', async () => {
  const f = fixture(), posts: {path:string; body:unknown}[] = [];
  const guard = {...f.authority, async assertMutationCurrent() {}};
  const transport = { async get() { throw Error('unexpected GET'); }, async post(path:string, body:unknown) {
    posts.push({path,body}); return {accepted:true};
  }};
  const device = (scope: Parameters<typeof createHaDevice>[1]) => createHaDevice(transport, scope);
  const cmd = (operation: 'pause'|'dock'|'clean', targetKind: 'rooms'|'home'|null, segments:number[]) =>
    ({kind:'command' as const, operation, targetKind, segments, workflowId:null});
  const home = device({segments:[], home:true});
  await assert.rejects(home.dispatch(cmd('clean','rooms',[8]), guard));
  await assert.rejects(home.dispatch(cmd('dock',null,[]), guard));
  assert.throws(() => device({segments:[],home:true,suction:'strong'}));
  await home.dispatch(cmd('clean','home',[]), guard);
  const suction = device({segments:[8],suction:'strong'});
  await assert.rejects(suction.dispatch({kind:'setting',name:'suction',value:'quiet'},guard));
  await suction.dispatch({kind:'setting',name:'suction',value:'strong'},guard);
  for (const operation of ['pause','dock'] as const) {
    const driver = device({segments:[8,7,10],control:operation,...operation === 'pause' ? {pauseSets:[[8,7]]} : {}});
    for (const ids of [[8,10],[8,7,10],[8,8],[999]]) await assert.rejects(driver.dispatch(cmd(operation,null,ids),guard));
    if (operation === 'dock') await assert.rejects(driver.dispatch(cmd(operation,null,[7,8]),guard));
    await driver.dispatch(cmd(operation,null,operation === 'pause' ? [7,8] : [10]),guard);
  }
  assert.throws(() => device({segments:[7,8],control:'dock',pauseSets:[[7,8]]}));
  const rooms = device({segments:[7,8]});
  for (const ids of [[8,7],[7]]) await assert.rejects(rooms.dispatch(cmd('clean','rooms',ids),guard));
  const vacuum = {entity_id:'vacuum.jesica_jesica'};
  assert.deepEqual(posts, [
    {path:'/api/services/vacuum/start',body:vacuum},
    {path:'/api/services/select/select_option',body:{entity_id:'select.jesica_suction_level',option:'strong'}},
    {path:'/api/services/vacuum/pause',body:vacuum},
    {path:'/api/services/vacuum/return_to_base',body:vacuum},
  ]);
});
