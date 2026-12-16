import { renderJessicaStartText } from '../../../../../agents/jessica-vacuum/lib/presentation.js';
import { createDomainCore } from '../../../../../agents/jessica-vacuum/lib/domain-core.js';
import { loadRegistry } from '../../../../../agents/jessica-vacuum/lib/registry.js';
import { resolveJessicaRoomAction } from '../../../../../agents/jessica-vacuum/lib/task.js';
import { createJessicaExecutor } from '../../../../../agents/jessica-vacuum/lib/executor.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHaTransport, readHaCredential } from '../../../../../agents/jessica-vacuum/lib/adapters/ha-transport.js';
import { createHaDevice, restoreProfile } from '../../../../../agents/jessica-vacuum/lib/adapters/ha-device.js';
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

test('owned command posts only the exact scoped interruption and never a start', async () => {
  const f = fixture(), guard = {...f.authority, async assertMutationCurrent() {}};
  for (const segments of [[],[10],[8,7],[10,8,7]]) for (const operation of ['pause','stop','dock'] as const) {
    const paths: string[] = [];
    const driver = createHaDevice({ async get() { throw Error('unexpected get'); }, async post(path,body) {
      paths.push(path); assert.deepEqual(body,{entity_id:'vacuum.jesica_jesica'}); return {accepted:true};
    } }, {segments,home:!segments.length,owned:true,control:operation});
    const step = {kind:'command' as const,operation,targetKind:null,segments,workflowId:null};
    await assert.rejects(driver.dispatch({...step,segments:[999]},guard));
    for (const other of ['clean','resume'] as const) await assert.rejects(driver.dispatch({...step,operation:other},guard));
    await driver.dispatch(step,guard);
    assert.deepEqual(paths,['/api/services/vacuum/'+(operation === 'dock' ? 'return_to_base' : operation)]);
  }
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

test('ordinary cleaning admission requires the promoted subset and all room bindings', () => {
  const f = fixture(), registry = f.registry;
  const approved = registry.rooms.filter(r=>r.enabled).reverse();
  const request = (slugs:string[]) => ({operation:'clean',target:{kind:'rooms',rooms:slugs}});
  const prepare = (slugs:string[]) => createDomainCore(registry,f.policy).prepareExecute(request(slugs),f.identity,f.evidence,f.clock());
  assert.throws(()=>prepare(approved.map(r=>r.slug)),{code:'CAPABILITY_UNSUPPORTED'});
  Object.assign(registry.capabilities.find(c=>c.name==='clean_reviewed_rooms')!,{support:'verified',observedAt:f.clock().toISOString()});
  for (const count of [3,approved.length]) {
    const rooms = approved.slice(0,count);
    assert.deepEqual(prepare(rooms.map(r=>r.slug)).rooms.map(r=>r.segmentId),rooms.map(r=>r.segmentId));
  }
  for (const room of registry.rooms.filter(r=>!r.enabled))
    assert.throws(()=>prepare(['kitchen',room.slug]),{code:'ROOM_DISABLED'});
});

test('cleaning profile reports a verified partial change when the next baseline conflicts', async () => {
  const f = fixture();
  Object.assign(f.registry.capabilities.find(c=>c.name==='clean_profiles')!,{support:'verified',observedAt:f.clock().toISOString()});
  const preferences = {lifetime:'temporary' as const,route:'quick' as const,wetness:20};
  const at = f.clock().toISOString();
  let writes = 0, readsSinceWrite = 0;
  const executor = createJessicaExecutor({registryConfig:f.registry,policyConfig:f.policy,store:f.store,clock:f.clock,driver:{
    async read() {
      if (writes) readsSinceWrite++;
      return {...f.evidence,profile:{version:'1',preferences,fields:[
        {key:'route',segment:null,value:'quick',previous:writes ? 'quick':'standard',updatedAt:f.clock().toISOString()},
        {key:'wetness',segment:null,value:20,previous:readsSinceWrite > 1 ? 12 : 14,updatedAt:at}]}};
    },
    async dispatch(step,guard) {
      await guard.assertMutationCurrent(); writes++; f.tick(); return {accepted:true};
    }
  }});
  const result = await executor.execute({...f.request,preferences},{identity:f.identity,authority:f.authority,requestEpoch:'partial'});
  assert.equal(writes,1);
  assert.equal(result.error?.code,'PRECONDITION_CHANGED');
  assert.equal(result.error?.sideEffects,'observed');
  assert(result.data && 'profileChanges' in result.data);
  assert.deepEqual(result.data.profileChanges,[{key:'route',segment:null,value:'quick',status:'verified'}]);
  assert.match(renderJessicaStartText(result), /מסלול \(שינוי אומת\)/u);
});

for (const locks of [false, true]) test('cleaning profile reads live options and verifies each change, Dreame locks=' + locks, async () => {
  const f = fixture(), map = f.evidence.map!, registry = loadRegistry(f.registry);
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
  const timestamps = new Map<string,string>(), initial = f.clock().toISOString();
  const transport = {
    async get(path: string) {
      const entity_id = path.slice('/api/states/'.length), last_updated = f.clock().toISOString();
      const cleaning = !!attrs.active_segments.length;
      if (entity_id === entity) return { entity_id, last_updated, attributes: { ...structuredClone(attrs),
        ...(cleaning ? activeOptions : {}) }, state: cleaning ? 'cleaning' : 'docked' };
      if (entity_id === 'sensor.jesica_task_status') return { entity_id, last_updated, state: cleaning ? 'room_cleaning' : 'completed' };
      const [state, attributes] = selectors[entity_id]!;
      if (locks && cleaning && ['switch.jesica_customized_cleaning','select.jesica_cleangenius','select.jesica_cleaning_route',
        'select.jesica_self_clean_frequency'].includes(entity_id)) return {entity_id,state:'unavailable',attributes,last_updated};
      return { entity_id, last_updated:timestamps.get(entity_id) ?? initial, state, attributes };
    },
    async post(path: string, input: unknown, guard: MutationGuard) {
      await guard.assertMutationCurrent(); guard.assertCurrent();
      const body = input as {entity_id:string;option:string;value:number;cleaning_sequence:number[];segments:number[];repeats:number[]};
      effects.push(path); f.tick();
      if (path.endsWith('vacuum_clean_segment')) {
        assert.deepEqual(body.repeats, [2,2]); assert.deepEqual(body.segments, [8,7]);
        attrs.active_segments = body.segments;
      } else if (path.endsWith('vacuum_set_cleaning_sequence')) attrs.cleaning_sequence = body.cleaning_sequence;
      else {
        timestamps.set(body.entity_id, f.clock().toISOString());
        selectors[body.entity_id]![0] = String(body.option ?? body.value);
        if (body.entity_id.endsWith('wetness_level')) attrs.wetness_level = body.value;
        if (body.entity_id.endsWith('suction_level')) attrs.suction_level = body.option[0]!.toUpperCase() + body.option.slice(1);
      }
      return { accepted: true };
    },
  };
  const { request, rooms } = resolveJessicaRoomAction(registry,
    'Clean the living room then hallway with strong suction, wetness 32, quick route, wash every 15 m², twice');
  const scope = { segments: rooms.map(r => r.segmentId), slugs: rooms.map(r => r.slug), preferences: request.preferences! };
  const driver = createHaDevice(transport, scope, f.clock);
  f.registry.underTest = { id:'profile-test', subject:'oren', capability:'clean_profiles', rooms:scope.slugs,
    preferences:scope.preferences, maxDispatches:11, expiresAt:new Date(f.clock().getTime()+60_000).toISOString() };
  for (const smart of ['routine_cleaning','deep_cleaning','unavailable']) {
    selectors['select.jesica_cleangenius']![0] = smart;
    await assert.rejects(driver.read(f.authority),{code:'SETTING_UNSUPPORTED'});
  }
  selectors['select.jesica_cleangenius']![0] = 'off';
  const evidence = await driver.read(f.authority);
  for (const change of [{subject:'ilana'}, {maxDispatches:10}, {rooms:scope.slugs.slice().reverse()},
    {preferences:{...scope.preferences,lifetime:'persistent'}},{expiresAt:f.clock().toISOString()}]) {
    const config = {...f.registry, underTest:{...f.registry.underTest,...change}};
    assert.throws(() => createDomainCore(config,f.policy).prepareExecute(request,f.identity,evidence,f.clock()), {code:'CAPABILITY_UNSUPPORTED'});
  }
  let reserved: typeof f.intent.plan | undefined;
  const executor = createJessicaExecutor({ hooks: { afterIntent: active => { reserved = active.plan; } }, registryConfig:f.registry, policyConfig:f.policy, store:f.store, driver,
    clock:f.clock, wait:async () => {}, pollCounts:{ setting:1, clean:1 } });
  const context = { identity:f.identity, authority:f.authority, requestEpoch:'profile' };
  const result = await executor.execute(request, context);
  assert.equal(result.status,'success',JSON.stringify(result.error));
  assert.deepEqual(await executor.execute(request, context),result);
  assert.equal(effects.length,6);
  assert(result.data && 'operationId' in result.data);
  if (locks) {
    for (const change of [{cleangenius:'Deep cleaning'}, {cleangenius_cleaning:true}, {cleaning_route:'Unknown'}]) {
      const previous = {...activeOptions};
      Object.assign(activeOptions, change);
      await assert.rejects(driver.read(f.authority), {code:'SETTING_UNSUPPORTED'});
      Object.assign(activeOptions, previous);
    }
    return;
  }
  attrs.active_segments = [];
  const plan = reserved;
  assert(plan?.profile);
  assert.equal(plan.profile.fields.find(f => f.key === 'wetness')?.previous,25);
  const guard = {...f.authority, capture: () => () => {}, async assertMutationCurrent() {}};
  assert('observation' in result.data && result.data.observation?.profileUpdatedAt);
  const revisions = result.data.observation.profileUpdatedAt;
  selectors['select.jesica_cleaning_route']![0] = 'standard';
  await assert.rejects(restoreProfile(transport,loadRegistry(f.registry),plan,()=>revisions,guard,f.clock), /precondition/);
  assert.equal(effects.length,6);
  selectors['select.jesica_cleaning_route']![0] = 'quick';
  await restoreProfile(transport,loadRegistry(f.registry),plan,()=>revisions,guard,f.clock);
  assert.deepEqual(attrs,original);
  assert.equal(effects.length,11);
  assert.equal(selectors['number.jesica_self_clean_area']![0],'20');
  assert.equal(selectors['select.jesica_cleaning_route']![0],'standard');
  for (const preferences of [{...scope.preferences, wash:{by:'area' as const, area:36}},
    {...scope.preferences, mode:'sweeping' as const}, {...scope.preferences, profiles:[{room:'hallway',settings:{wetness:5}}]}])
    await assert.rejects(createHaDevice(transport,{...scope,preferences},f.clock).read(f.authority), {code:'SETTING_UNSUPPORTED'});
  selectors['switch.jesica_customized_cleaning']![0] = 'on';
  for (const segment of [7,8]) {
    selectors['select.jesica_room_'+segment+'_cleaning_mode'] = ['sweeping_and_mopping', {options:['sweeping','mopping','sweeping_and_mopping']}];
    selectors['number.jesica_room_'+segment+'_wetness_level'] = ['12', {min:1,max:32,step:1}];
    selectors['select.jesica_room_'+segment+'_cleaning_times'] = ['1x', {options:['1x','2x','3x']}];
  }
  const mixed = resolveJessicaRoomAction(registry,'Clean living room: wetness 5 and hallway: twice');
  const live = await createHaDevice(transport,{...scope,preferences:mixed.request.preferences!},f.clock).read(f.authority);
  assert.deepEqual(live.profile!.fields.map(({segment,key,value}) => [segment,key,value]),[[8,'wetness',5],[7,'repeats','2x']]);
});
