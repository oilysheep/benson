import { renderJessicaReadText, renderJessicaStartText } from '../../../../../agents/jessica-vacuum/lib/presentation.js';
import { createDomainCore } from '../../../../../agents/jessica-vacuum/lib/domain-core.js';
import { createJessicaReader } from '../../../../../agents/jessica-vacuum/lib/read-service.js';
import { loadRegistry } from '../../../../../agents/jessica-vacuum/lib/registry.js';
import { resolveJessicaRoomAction } from '../../../../../agents/jessica-vacuum/lib/task.js';
import { createJessicaExecutor } from '../../../../../agents/jessica-vacuum/lib/executor.js';
import { createOperationState } from '../../../../../agents/jessica-vacuum/lib/operation-state.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHaReader, createHaTransport, readHaCredential } from '../../../../../agents/jessica-vacuum/lib/adapters/ha-transport.js';
import { createHaDevice, restoreProfile } from '../../../../../agents/jessica-vacuum/lib/adapters/ha-device.js';
import { HaEntitySchema, projectMap, projectSensorCollection, projectStatus, selectSensors } from '../../../../../agents/jessica-vacuum/lib/ha-read.js';
import { decode } from '../../../benson-routing/core/value.js';
import type { Preferences } from '../../../../../agents/jessica-vacuum/lib/schemas.js';
import type { MutationGuard } from '../../../../../agents/jessica-vacuum/lib/ports.js';
import { allowReadProjections, fixture, profileFixture, deviceSettings } from './fixtures/domain-state.js';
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
  // b24 publishes zero when it has no current room. Preserve the action fence.
  const unknown = { ...vacuum, attributes: { ...vacuum.attributes, current_segment: 0 } };
  assert.throws(() => projectStatus(unknown, observedAt), { code: 'READ_INVALID' });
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

test('idle launch requires affirmative warning clearance even when Dreame reports has_error=false', async () => {
  for (const warning of [{error:'Water tank dry'}, {error:'Mop removed'}, {faults:{12:'Brush'}},
    {low_water_warning:'Tank not installed'}, {error:'Unknown'}]) {
    const { f, registry, transport, effects } = profileFixture();
    const { request } = resolveJessicaRoomAction(registry, 'Clean kitchen');
    const driver = createHaDevice({ ...transport, async get(path) {
      const state = await transport.get(path);
      if (state.entity_id === 'vacuum.jesica_jesica') Object.assign(state.attributes!, warning);
      return state;
    } }, {segments:[12],slugs:['kitchen']}, f.clock);
    const executor = createJessicaExecutor({registryConfig:f.registry, policyConfig:f.policy, store:f.store, driver, clock:f.clock});
    const result = await executor.execute(request,{identity:f.identity,authority:f.authority,requestEpoch:'warning'});
    assert.equal(result.error?.code, 'STATE_UNVERIFIED');
    assert.equal(result.error?.sideEffects, 'none');
    assert.deepEqual(effects, []);
    assert.equal((await executor.state.resource()).owner, null);
  }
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
    task_status_device_observation: {value: 0, source_read_at: at}, selected_map_geometry_observation: geometry,
    settings_device_observation:deviceSettings(at) };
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
  for (const count of [2,3,approved.length]) {
    const rooms = approved.slice(0,count);
    assert.deepEqual(prepare(rooms.map(r=>r.slug)).rooms.map(r=>r.segmentId),rooms.map(r=>r.segmentId));
  }
  for (const room of registry.rooms.filter(r=>!r.enabled))
    assert.throws(()=>prepare(['kitchen',room.slug]),{code:'ROOM_DISABLED'});
});

for (const edit of ['different value', 'same value with new revision'])
test('cleaning profile reports a verified partial change before another write: ' + edit, async () => {
  const f = fixture();
  Object.assign(f.registry.capabilities.find(c=>c.name==='clean_profiles')!,{support:'verified',observedAt:f.clock().toISOString()});
  const preferences = {lifetime:'temporary' as const,route:'quick' as const,wetness:20};
  const at = f.clock().toISOString();
  let writes = 0, readsSinceWrite = 0, appliedAt = '';
  const executor = createJessicaExecutor({registryConfig:f.registry,policyConfig:f.policy,store:f.store,clock:f.clock,driver:{
    async read() {
      if (writes && ++readsSinceWrite === 2 && edit === 'same value with new revision') f.tick();
      return {...f.evidence,settingsReadAt:f.clock().toISOString(),profile:{version:'1',preferences,fields:[
        {key:'route',segment:null,value:'quick',previous:writes ? 'quick':'standard',updatedAt:f.clock().toISOString()},
        {key:'wetness',segment:null,value:20,previous:readsSinceWrite > 1 && edit === 'different value' ? 12 : 14,updatedAt:at}]}};
    },
    async dispatch(step,guard) {
      await guard.assertMutationCurrent(); writes++; f.tick(); appliedAt = f.clock().toISOString(); return {accepted:true};
    }
  }});
  const result = await executor.execute({...f.request,preferences},{identity:f.identity,authority:f.authority,requestEpoch:'partial'});
  assert.equal(writes,1);
  assert.equal(result.error?.code,'PRECONDITION_CHANGED');
  assert.equal(result.error?.sideEffects,'observed');
  assert(result.data && 'profileChanges' in result.data);
  assert.deepEqual(result.data.profileChanges,[{key:'route',segment:null,value:'quick',status:'verified'}]);
  assert.match(renderJessicaStartText(result), /מסלול \(שינוי אומת\)/u);
  const restarted = createOperationState(f.store), stored = await restarted.operation(result.data.operationId);
  assert.equal((await restarted.resource()).owner?.operationId, result.data.operationId);
  assert(stored?.kind === 'terminal' && stored.value.data && 'observation' in stored.value.data);
  assert.deepEqual(stored.value.data.observation?.profileUpdatedAt, [appliedAt, at]);
  const later = await executor.execute(f.request,{identity:f.identity,authority:f.authority,requestEpoch:'later'});
  assert.equal(later.error?.code,'RESOURCE_BUSY');
  assert.equal(writes,1);
});

for (const fault of ['echo','pre-write','future','partial','override'] as const)
test('cached suction cannot authorize a launch without independent device evidence: ' + fault, async () => {
  const { f, registry, transport, observed, attrs, selectors, starts, effects } = profileFixture();
  const { request } = resolveJessicaRoomAction(registry,'Clean kitchen with strong suction');
  const preferences = request.preferences!;
  f.registry.underTest = {id:'profile-test',subject:'oren',capability:'clean_profiles',rooms:['kitchen'],
    preferences,maxDispatches:3,expiresAt:new Date(f.clock().getTime()+60_000).toISOString()};
  const post = transport.post;
  transport.post = async (...args) => {
    const before = f.clock().toISOString(), result = await post(...args);
    observed.settings = fault === 'echo' ? {suction:'standard'} : fault === 'pre-write' ? {source_read_at:before} :
      fault === 'future' ? {source_read_at:new Date(f.clock().getTime()+1_000).toISOString()} :
      fault === 'partial' ? {mode:undefined} : {customized:true};
    return result;
  };
  const driver = createHaDevice(transport,{segments:[12],slugs:['kitchen'],preferences},f.clock);
  const executor = createJessicaExecutor({registryConfig:f.registry,policyConfig:f.policy,store:f.store,driver,
    clock:f.clock,wait:async()=>{},pollCounts:{setting:1,clean:1}});
  const result = await executor.execute(request,{identity:f.identity,authority:f.authority,requestEpoch:'profile'});
  assert.equal(attrs.suction_level,'Strong');
  assert.equal(selectors['select.jesica_suction_level']![0],'strong');
  assert.equal(starts.length,0);
  assert.equal(effects.length,1);
  assert.equal(result.error?.code,'VERIFICATION_TIMEOUT');
  assert((await executor.state.resource()).owner);
});

for (const outcome of ['delayed','revoked','contradicted'] as const)
test('temporary restoration waits for device evidence without a second write: '+outcome, async () => {
  const { f, registry, transport, observed, attrs, effects, starts } = profileFixture();
  const { request } = resolveJessicaRoomAction(registry,'Clean kitchen with strong suction');
  const preferences = request.preferences!;
  f.registry.underTest = {id:'profile-test',subject:'oren',capability:'clean_profiles',rooms:['kitchen'],
    preferences,maxDispatches:3,expiresAt:new Date(f.clock().getTime()+60_000).toISOString()};
  let plan: typeof f.intent.plan | undefined;
  const driver = createHaDevice(transport,{segments:[12],slugs:['kitchen'],preferences},f.clock);
  const executor = createJessicaExecutor({registryConfig:f.registry,policyConfig:f.policy,store:f.store,driver,
    clock:f.clock,hooks:{afterIntent:active=>{ plan=active.plan; }},wait:async()=>{},pollCounts:{setting:1,clean:1}});
  const result = await executor.execute(request,{identity:f.identity,authority:f.authority,requestEpoch:'profile'});
  assert(plan && result.data && 'observation' in result.data && result.data.observation?.profileUpdatedAt);
  const revisions = result.data.observation.profileUpdatedAt;
  attrs.active_segments = [];
  const get = transport.get, before = f.clock().toISOString();
  let reads = 0;
  transport.get = async path => {
    if (effects.length === 3 && path.endsWith('/vacuum.jesica_jesica')) {
      reads++;
      if (outcome === 'revoked') f.abort.abort();
      observed.settings = outcome === 'contradicted' ? {suction:'strong'} :
        reads === 1 ? {source_read_at:before,suction:'strong'} : {};
    }
    return get(path);
  };
  const restore = restoreProfile(transport,loadRegistry(f.registry),plan,()=>revisions,
    {...f.authority,capture:()=>()=>{},async assertMutationCurrent(){}},f.clock);
  if (outcome === 'delayed') await restore;
  else await assert.rejects(restore);
  assert.equal(reads,outcome === 'delayed' ? 2 : 1);
  assert.equal(starts.length,1);
  assert.equal(effects.length,3);
});

for (const edit of ['before','after'] as const)
test('global mode cannot reset a saved route edited ' + edit + ' launch', async () => {
  const { f, registry, transport, selectors, attrs, effects } = profileFixture();
  const { request } = resolveJessicaRoomAction(registry,'שאבי את שירותי האורחים');
  const preferences = request.preferences!;
  f.registry.underTest = { id:'profile-test', subject:'oren', capability:'clean_profiles', rooms:['guest_bathroom'],
    preferences, maxDispatches:3, expiresAt:new Date(f.clock().getTime()+60_000).toISOString() };
  const route = selectors['select.jesica_cleaning_route']!;
  if (edit === 'before') route[0] = 'quick';
  let plan: typeof f.intent.plan | undefined;
  const executor = createJessicaExecutor({ registryConfig:f.registry, policyConfig:f.policy, store:f.store, clock:f.clock,
    driver:createHaDevice(transport,{segments:[10],slugs:['guest_bathroom'],preferences},f.clock),
    hooks:{afterIntent: active => { plan = active.plan; }}, wait:async () => {}, pollCounts:{setting:1,clean:1} });
  const result = await executor.execute(request,{identity:f.identity,authority:f.authority,requestEpoch:'route'});
  if (edit === 'before') {
    assert.equal(result.error?.code,'SETTING_UNSUPPORTED');
    assert.equal(effects.length,0);
  } else {
    assert(plan && result.data && 'observation' in result.data && result.data.observation?.profileUpdatedAt);
    const revisions = result.data.observation.profileUpdatedAt;
    attrs.active_segments = [];
    route[0] = 'quick';
    await assert.rejects(restoreProfile(transport,loadRegistry(f.registry),plan,() => revisions,
      {...f.authority,capture:() => () => {},async assertMutationCurrent() {}},f.clock), /route/);
    assert.equal(effects.length,2);
  }
  assert.equal(route[0],'quick');
});

for (const selector of ['number.jesica_wetness_level','select.jesica_cleaning_route','select.jesica_cleaning_mode'])
test('a same-value edit at launch cannot become a restoration revision: ' + selector, async () => {
  const { f, registry, transport, starts, effects, timestamps } = profileFixture();
  const { request } = resolveJessicaRoomAction(registry, 'Clean kitchen with vacuum and mop, quick route, wetness 15');
  const preferences = request.preferences!;
  f.registry.underTest = { id:'profile-test', subject:'oren', capability:'clean_profiles', rooms:['kitchen'],
    preferences, maxDispatches:5, expiresAt:new Date(f.clock().getTime()+60_000).toISOString() };
  const open = () => createJessicaExecutor({ registryConfig:f.registry, policyConfig:f.policy, store:f.store, clock:f.clock,
    driver:createHaDevice(transport, {segments:[12],slugs:['kitchen'],preferences}, f.clock),
    hooks:{ afterPost() { if (starts.length) timestamps.set(selector, f.clock().toISOString()); } },
    wait:async () => {}, pollCounts:{setting:1,clean:1} });
  const context = {identity:f.identity, authority:f.authority, requestEpoch:'launch'};
  const initial = await open().execute(request,context);
  assert.equal(initial.error?.code,'TARGET_MISMATCH');
  const restarted = open();
  assert.equal((await restarted.reconcile(request,context)).error?.code,'TARGET_MISMATCH');
  const active = await restarted.state.active();
  assert(active && active.phase === 'uncertain');
  assert.equal((await restarted.state.resource()).owner?.operationId,active.operationId);
  assert.equal(starts.length,1);
  assert.equal(effects.length,3);
});

test('room and capability inventory, maintenance and lifetime metrics preserve their evidence limits', async () => {
  const { f, transport, effects } = profileFixture(), at = f.clock().toISOString();
  const reader = createJessicaReader({ registryConfig:f.registry, policyConfig:f.policy, clock:f.clock, source:{
    async readState() {
      const state = decode(HaEntitySchema, await transport.get('/api/states/vacuum.jesica_jesica'), 'fixture_vacuum');
      return {state, observedAt:at};
    },
    async readSensors() { return selectSensors([
      {entity_id:'sensor.jesica_filter_left', state:'unavailable', attributes:{}, last_updated:at},
      {entity_id:'sensor.jesica_total_cleaned_area', state:'340', attributes:{}, last_updated:at},
    ]); },
  }});
  for (const operation of ['rooms','capabilities','maintenance','statistics']) {
    const { data, verified } = await reader({operation}, f.identity, f.authority);
    assert(verified && data && 'kind' in data && data.kind === operation);
    if (data.kind === 'rooms') assert.equal(data.rooms.filter(r => r.enabled).length,13);
    if (data.kind === 'capabilities') assert('liveAvailability' in data && data.liveAvailability === 'not_checked');
    if (data.kind === 'maintenance') assert.equal(data.items.find(i => i.name === 'filterPercent')?.value,null);
    if (data.kind === 'statistics') assert.deepEqual(data.metrics.filter(m => m.value !== null).map(m => [m.name,m.value,m.unit]),
      [['totalCleanedArea',340,'m²']]);
  }
  assert.deepEqual(effects,[]);
});

test('bounded statistics use Israeli calendar days and never promote partial history to a daily total', async () => {
  let now = '2026-10-25T21:59:00Z', reads = 0;
  const f = fixture('.', () => new Date(now));
  const row = (at: string, area: number) => ({timestamp:Date.parse(at)/1000, completed:true,
    cleaned_area:area+' m²', cleaning_time:'4 min', private_note:'not public'});
  const midnight = row('2026-10-24T21:00Z',5), later = row('2026-10-24T23:25Z',7);
  let attrs: Record<string,unknown> = {
    '10-24 23:59':row('2026-10-24T20:59Z',100), '10-25 00:00':midnight, '10-25 01:25':later,
    '10-25 02:10':{...row('2026-10-25T00:10Z',20), completed:false},
    '10-25 03:10':{...row('2026-10-25T01:10Z',70), multiple_cleaning_time:later.timestamp},
    '10-25 04:10':{...row('2026-10-25T02:10Z',80), cleaned_area:'80 ft²'},
  };
  let head = '2026-10-25T02:10Z';
  allowReadProjections(f, 'statistics_today','statistics_recent');
  const reader = createJessicaReader({registryConfig:f.registry, policyConfig:f.policy, clock:f.clock,
    source:createHaReader({async get(path) {
      assert.equal(path,'/api/states'); reads++;
      return [{entity_id:'sensor.jesica_cleaning_history', state:new Date(head).toISOString(), last_updated:f.clock().toISOString(), attributes:attrs},
        {entity_id:'sensor.jesica_total_cleaned_area', state:'0', last_updated:now, attributes:{}}];
    },async post(){return assert.fail('history cannot write');}}, f.clock)});
  const request = {operation:'statistics',window:'today'};
  for (const invalid of [{...request,window:'all'}, {...request,limit:500}, {...request,operation:'status'}])
    assert.equal((await reader(invalid,f.identity,f.authority)).error?.code,'INVALID_REQUEST');
  assert.equal((await reader(request,{...f.identity,channelKind:'group',perSenderVerified:false},f.authority)).error?.code,'IDENTITY_UNTRUSTED');
  assert.equal((await reader(request,{...f.identity,senderId:'unapproved'},f.authority)).error?.code,'NOT_AUTHORIZED');
  assert.equal(reads,0);
  async function read(window = 'today') {
    const result = await reader({...request,window},f.identity,f.authority);
    assert(result.verified && result.data && 'kind' in result.data && result.data.kind === 'statistics' && 'history' in result.data);
    assert.equal(result.data.sourceKind,'ha_cached_entity');
    assert(!JSON.stringify(result).includes('not public'));
    return result.data;
  }
  const daily = await read();
  assert.deepEqual(daily.metrics,[]);
  assert.deepEqual(daily.history,{window:'today',coverage:'partial',completed:2,areaM2:12,minutes:8});
  const delayed = renderJessicaReadText(await reader(request,f.identity,f.authority),new Date('2026-10-25T22:00:01Z'));
  assert.match(delayed,/25 באוקטובר 2026.*12 מ״ר/);
  assert.doesNotMatch(delayed,/היום/);
  const page = await read('recent');
  assert(page.history?.coverage === 'partial' && page.history.window === 'recent');
  assert.deepEqual(page.history.entries.map(r=>[r.areaM2,r.completed]), [[null,true],[70,true],[20,false]]);
  const missing = {window:'today',coverage:'unavailable'};
  attrs['10-25 04:11'] = later;
  assert.deepEqual((await read()).history, missing); // repeated epoch
  attrs = {};
  assert.deepEqual((await read()).history, missing);
  head = '2026-10-25T21:58Z';
  attrs = {'10-25 23:58':{...row(head,7),cleaning_time:'60 min'}};
  assert.deepEqual((await read()).history, missing);
  const impossible = (await read('recent')).history;
  assert(impossible.coverage==='partial' && impossible.window==='recent');
  assert.deepEqual(impossible.entries,[{startedAt:new Date(head).toISOString(),completed:null,areaM2:null,minutes:null}]);
  now = '2026-03-27T20:59:00Z'; head = '2026-03-26T22:00Z';
  attrs = {'03-26 23:59':row('2026-03-26T21:59Z',40),'03-27 00:00':row(head,9)};
  assert.deepEqual((await read()).history,{window:'today',coverage:'partial',completed:1,areaM2:9,minutes:4});
  now = '2026-03-27T21:00:00Z';
  assert.deepEqual((await read()).history,missing); // midnight, not a rolling 24 hours
});

for (const [command, room, segment, settings, changes] of [
  ['שלח את ג׳סיקה לנקות את המטבח במסלול מהיר, שטיפה בלבד, רטיבות 15', 'kitchen', 12,
    { route: 'quick', mode: 'mopping', wetness: 15 }, 3],
  ['שלח את גסיקה לשאוב את הסלון שאיבה בינונית', 'living_room', 8,
    { mode: 'sweeping', suction: 'standard' }, 1],
  ['שלח את גסיקה לשאוב את הסלון שאיבה קלה', 'living_room', 8, { mode: 'sweeping', suction: 'quiet' }, 2],
  ['שלח את גסיקה לשאוב את הסלון שאיבה חזקה', 'living_room', 8, { mode: 'sweeping', suction: 'strong' }, 2],
  ['Vacuum the living room twice with strong suction.', 'living_room', 8,
    { mode:'sweeping', suction:'strong', repeats:2 }, 2],
  ['שלח את גסיקה לשאוב את הסלון שאיבה טורבו', 'living_room', 8, { mode: 'sweeping', suction: 'turbo' }, 2],
  ['Clean kitchen with vacuum and mop, standard route, once', 'kitchen', 12,
    { mode: 'sweeping_and_mopping', route: 'standard', repeats: 1 }, 0],
  ['Clean kitchen with mop after vacuum, wetness 1, three times', 'kitchen', 12,
    { mode: 'mopping_after_sweeping', wetness: 1, repeats: 3 }, 2],
] as const) test('exact temporary grant applies, starts and restores ' + room + ' ' +
  ('suction' in settings ? settings.suction : settings.mode) + ('repeats' in settings ? ' x' + settings.repeats : ''), async () => {
  const { f, registry, transport, selectors, attrs, original, effects, starts } = profileFixture();
  const { request, rooms } = resolveJessicaRoomAction(registry, command);
  const preferences = { lifetime: 'temporary' as const, ...settings };
  assert.deepEqual(request.preferences, preferences);
  assert.deepEqual(rooms.map(r => r.slug), [room]);
  f.registry.underTest = { id:'profile-test', subject:'oren', capability:'clean_profiles', rooms:[room],
    preferences, maxDispatches: 2 * changes + 1, expiresAt:new Date(f.clock().getTime()+60_000).toISOString() };
  const driver = createHaDevice(transport, { segments:[segment], slugs:[room], preferences }, f.clock);
  let plan: typeof f.intent.plan | undefined;
  const executor = createJessicaExecutor({ registryConfig:f.registry, policyConfig:f.policy, store:f.store, driver,
    hooks: { afterIntent: active => { plan = active.plan; } }, clock:f.clock, wait:async () => {}, pollCounts:{ setting:1, clean:1 } });
  const context = { identity:f.identity, authority:f.authority, requestEpoch:'profile' };
  const result = await executor.execute(request, context);
  assert.equal(result.status, 'success', JSON.stringify(result.error));
  assert.deepEqual(await executor.execute(request, context), result);
  assert.deepEqual(starts, [{entity_id:'vacuum.jesica_jesica',segments:segment,
    ...('repeats' in settings ? {repeats:settings.repeats} : {})}]);
  assert.equal(effects.length, changes + 1);
  assert.equal(selectors['select.jesica_cleaning_mode']![0], settings.mode);
  if ('wetness' in settings) assert.equal(attrs.wetness_level, settings.wetness);
  if ('route' in settings) assert.equal(selectors['select.jesica_cleaning_route']![0], settings.route);
  if ('suction' in settings) assert.equal(attrs.suction_level.toLowerCase(), settings.suction);
  assert(plan && result.data && 'observation' in result.data && result.data.observation?.profileUpdatedAt);
  const revisions = result.data.observation.profileUpdatedAt;
  attrs.active_segments = [];
  await restoreProfile(transport, loadRegistry(f.registry), plan, () => revisions,
    {...f.authority, capture: () => () => {}, async assertMutationCurrent() {}}, f.clock);
  assert.equal(effects.length, 2 * changes + 1);
  assert.deepEqual(attrs, original);
  assert.equal(selectors['select.jesica_cleaning_route']![0], 'standard');
});

test('MopExtend uses independent options, requires active dependencies and never enables them implicitly', async () => {
  const {f,registry,transport,selectors,observed,effects} = profileFixture();
  const {request} = resolveJessicaRoomAction(registry,'Mop kitchen with intelligent mop extension frequency, gap extension');
  const read = (preferences=request.preferences!) => createHaDevice(transport,{segments:[12],slugs:['kitchen'],preferences},f.clock).read(f.authority);
  const {fields} = (await read()).profile!;
  assert.deepEqual(fields.map(({key,previous,value})=>[key,previous,value]),[
    ['mopExtend','on','on'],['gapExtension','off','on'],['extensionFrequency','high','intelligent'],['mode','sweeping_and_mopping','mopping']]);
  for (const settings of [{mopExtend:false},{mode:'sweeping' as const}])
    await assert.rejects(read({...request.preferences!,...settings}),{code:'SETTING_UNSUPPORTED'});
  for (const key of ['gapExtension','mopExtend','extensionFrequency']) {
    observed.settings[key] = undefined;
    await assert.rejects(read(),{code:'SETTING_UNSUPPORTED'});
    delete observed.settings[key];
  }
  selectors['select.jesica_mop_extend_frequency']![1] = {options:['high','standard']};
  await assert.rejects(read(),{code:'SETTING_UNSUPPORTED'});
  selectors['switch.jesica_mop_extend']![0] = 'off';
  await assert.rejects(read({lifetime:'temporary',mopExtend:true,underFurniture:true}),{code:'SETTING_UNSUPPORTED'});
  assert.deepEqual((await read({lifetime:'temporary',mopExtend:true})).profile!.fields[0]?.value,'on');
  assert.deepEqual(effects,[]);
});

test('CleanGenius requires a live option, independent effective smart state and no exact overrides', async () => {
  const {f,transport,selectors,observed,effects,attrs} = profileFixture();
  const read = (preferences: Preferences) =>
    createHaDevice(transport,{segments:[12],slugs:['kitchen'],preferences},f.clock).read(f.authority);
  const wanted = {lifetime:'temporary',cleangenius:'deep_cleaning'} as const, stop = {code:'SETTING_UNSUPPORTED'};
  const control = selectors['select.jesica_cleangenius']!;
  await assert.rejects(read({...wanted,wetness:12}),stop);
  observed.settings.customized = true;
  await assert.rejects(read(wanted),stop);
  delete observed.settings.customized;
  observed.settings.cleangenius = 'deep_cleaning';
  await assert.rejects(read(wanted),stop);
  delete observed.settings.cleangenius;
  control[0] = 'routine_cleaning';
  await assert.rejects(read({lifetime:'temporary',suction:'quiet'}),stop);
  Object.assign(attrs,{cleangenius_cleaning:false});
  await assert.rejects(read(wanted),stop);
  Object.assign(attrs,{cleangenius_cleaning:true});
  control[1] = {options:['off','routine_cleaning']};
  await assert.rejects(read(wanted),stop);
  assert.deepEqual((await read({...wanted,cleangenius:'off'})).profile!.fields.map(f => [f.key,f.previous,f.value]),
    [['cleangenius','routine_cleaning','off']]);
  assert.deepEqual(effects,[]);
});

test('maximum suction requires separate evidence without changing ordinary suction or disabling avoidance', async () => {
  const {f,transport,selectors,observed,attrs,effects} = profileFixture();
  const read = (preferences: Preferences) =>
    createHaDevice(transport,{segments:[12],slugs:['kitchen'],preferences},f.clock).read(f.authority);
  const wanted = {lifetime:'temporary',maxSuction:true} as const;
  const stop = {code:'SETTING_UNSUPPORTED'};
  await assert.rejects(read(wanted),stop);
  attrs.cleaning_mode = 'Sweeping';
  selectors['select.jesica_cleaning_mode']![0] = 'sweeping';
  assert.deepEqual((await read(wanted)).profile!.fields.map(field => field.key),['maxSuction','mode','suction']);
  observed.settings.suction = 'strong';
  await assert.rejects(read(wanted),stop);
  delete observed.settings.suction;
  assert.deepEqual((await read({...wanted,carpetBoost:true})).profile!.fields.map(f => [f.key,f.value]),
    [['carpetBoost','on'],['maxSuction','on'],['mode','sweeping'],['suction','standard']]);
  for (const conflict of [{mode:'mopping' as const},{suction:'turbo' as const},{collisionAvoidance:false},{obstacleAvoidance:false}])
    await assert.rejects(read({...wanted,...conflict}),stop);
  for (const key of ['maxSuction','collisionAvoidance','obstacleAvoidance'] as const) {
    for (const stale of [undefined,true]) {
      observed.settings[key] = stale;
      await assert.rejects(read({...wanted,[key]:true}),stop);
    }
    delete observed.settings[key];
  }
  selectors['switch.jesica_max_suction_power']![0] = 'on';
  await assert.rejects(read({lifetime:'temporary',suction:'turbo'}),stop);
  const active = await read(wanted);
  assert(active.profile!.fields.every(field => field.value === field.previous));
  assert.deepEqual(effects,[]);
});

test('explicit room order requires compatible saved carpet priority before any effect', async () => {
  const {f,transport,selectors,observed,effects} = profileFixture();
  const read = () => createHaDevice(transport,{segments:[12,10],slugs:['kitchen','guest_bathroom'],
    preferences:{lifetime:'temporary',ordered:true,mode:'sweeping',carpetBoost:true}},f.clock).read(f.authority);
  assert((await read()).profile!.fields.some(field => field.key === 'sequence'));
  selectors['switch.jesica_clean_carpets_first']![0] = 'on';
  await assert.rejects(read(),{code:'SETTING_UNSUPPORTED'});
  observed.settings.carpetsFirst = undefined;
  await assert.rejects(read(),{code:'SETTING_UNSUPPORTED'});
  assert.deepEqual(effects,[]);
});

test('carpet switches require independent evidence and a dry profile without changing global suction', async () => {
  const {f,registry,transport,selectors,observed,effects} = profileFixture();
  const {request} = resolveJessicaRoomAction(registry,'Vacuum kitchen with carpet boost, intensive carpet cleaning, carpets first');
  const read = (preferences = request.preferences!) => createHaDevice(transport,
    {segments:[12],slugs:['kitchen'],preferences},f.clock).read(f.authority);
  assert.deepEqual((await read()).profile!.fields.map(({key,previous,value})=>[key,previous,value]),[
    ['carpetBoost','off','on'],['intensiveCarpet','off','on'],['carpetsFirst','off','on'],
    ['mode','sweeping_and_mopping','sweeping'],['suction','standard','standard']]);
  await assert.rejects(read({...request.preferences!,mode:'mopping'}),{code:'SETTING_UNSUPPORTED'});
  await assert.rejects(read({lifetime:'temporary',carpetBoost:true}),{code:'SETTING_UNSUPPORTED'});
  await assert.rejects(read({...request.preferences!,ordered:true}),{code:'SETTING_UNSUPPORTED'});
  for (const key of ['intensiveCarpet','carpetBoost','carpetsFirst']) {
    for (const stale of [undefined,true]) {
      observed.settings[key] = stale;
      await assert.rejects(read(),{code:'SETTING_UNSUPPORTED'});
    }
    delete observed.settings[key];
  }
  selectors['switch.jesica_intensive_carpet_cleaning']![0] = 'unavailable';
  await assert.rejects(read(),{code:'SETTING_UNSUPPORTED'});
  assert.deepEqual(effects,[]);
});

test('station wash level needs independent proof, compatible cleaning and reversible options', async () => {
  const {f,registry,transport,selectors,observed,effects} = profileFixture();
  const {request} = resolveJessicaRoomAction(registry,'Clean kitchen with water-saving mop washing');
  const read = (sweep = false) => createHaDevice(transport, {segments:[12],slugs:['kitchen'],
    preferences:{...request.preferences!, ...sweep && {mode:'sweeping' as const}}}, f.clock).read(f.authority);
  const id = 'select.jesica_mop_wash_level';
  const fields = (await read()).profile!.fields;
  assert.deepEqual(fields.map(({key,previous,value})=>[key,previous,value]),[
    ['washLevel','daily','water_saving'],['wetness',25,25]]);
  await assert.rejects(read(true),{code:'SETTING_UNSUPPORTED'});
  for (const level of [undefined,'deep','unknown']) {
    observed.settings.washLevel = level;
    await assert.rejects(read(),{code:'SETTING_UNSUPPORTED'});
  }
  delete observed.settings.washLevel;
  for (const options of [['deep','daily'],['water_saving','deep']]) {
    selectors[id]![1] = {options};
    await assert.rejects(read(),{code:'SETTING_UNSUPPORTED'});
  }
  selectors[id]![1] = {options:['water_saving','daily','deep']};
  selectors['switch.jesica_self_clean']![0] = 'off';
  await assert.rejects(read(),{code:'SETTING_UNSUPPORTED'});
  assert.deepEqual(effects,[]);
});

test('high wetness cannot leave the wash area above the coupled limit', async () => {
  const {f, registry, transport, selectors, effects} = profileFixture();
  selectors['number.jesica_self_clean_area']![0] = '25';
  for (const suffix of ['',', wash every 25 m²']) {
    const {request} = resolveJessicaRoomAction(registry,'Clean kitchen with wetness 32' + suffix);
    const preferences = request.preferences!;
    assert.equal(preferences.wetness,32);
    const driver = createHaDevice(transport,{segments:[12],slugs:['kitchen'],preferences},f.clock);
    await assert.rejects(driver.read(f.authority), {code:'SETTING_UNSUPPORTED'});
  }
  assert.equal(effects.length,0);
});

for (const locks of [false, true]) test('cleaning profile reads live options and verifies each change, Dreame locks=' + locks, async () => {
  const { f, registry, transport, selectors, activeOptions, attrs, original, effects, starts } = profileFixture(locks);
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
  assert.deepEqual(starts, [{entity_id:'vacuum.jesica_jesica',segments:[8,7],repeats:[2,2]}]);
  assert(result.data && 'operationId' in result.data);
  if (locks) {
    Object.assign(activeOptions,{cleangenius:'Off',cleangenius_cleaning:false});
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
    {...scope.preferences, mode:'mopping' as const},
    {...scope.preferences, mode:'sweeping' as const}, {...scope.preferences, profiles:[{room:'hallway',settings:{wetness:5}}]}])
    await assert.rejects(createHaDevice(transport,{...scope,preferences},f.clock).read(f.authority), {code:'SETTING_UNSUPPORTED'});
});

test('room routes require customized mop-only settings, live options and independent room evidence', async () => {
  const { f, registry, transport, selectors, effects, observed } = profileFixture();
  const id = 'select.jesica_room_12_cleaning_route';
  const options = ['standard','intensive','deep'];
  const mode = 'select.jesica_room_12_cleaning_mode';
  selectors[mode] = ['mopping', { options:['sweeping','mopping','sweeping_and_mopping'] }];
  selectors[id] = ['standard',{options}];
  const read = (text: string) => {
    const { request, rooms } = resolveJessicaRoomAction(registry,text);
    return createHaDevice(transport, {segments:rooms.map(r=>r.segmentId),slugs:rooms.map(r=>r.slug),
      preferences:request.preferences!},f.clock).read(f.authority);
  };
  const deep = 'Clean kitchen with deep mopping';
  const rejected = { code:'SETTING_UNSUPPORTED' };
  await assert.rejects(read(deep),rejected);
  selectors['switch.jesica_customized_cleaning']![0] = 'on';
  for (const text of ['Mop kitchen: vacuum','Mop kitchen with quick route','Vacuum kitchen with deep room route'])
    await assert.rejects(read(text),rejected);
  for (const [text,expected] of [[deep,'deep'],['שטפי מטבח במסלול אינטנסיבי','intensive'],
    ['Clean kitchen: standard room route','standard']] as const) {
    const profile = (await read(text)).profile!;
    const field = profile.fields.find(item => item.key === 'roomRoute');
    assert.equal(field?.segment,12);
    assert.equal(field?.value,expected);
    assert.equal(profile.fields.some(item=>item.key==='route'),false);
  }
  selectors[mode][0] = 'sweeping_and_mopping';
  await assert.rejects(read(deep),rejected);
  selectors[mode][0] = 'mopping';
  selectors[id][1] = {options:['standard','intensive']};
  await assert.rejects(read(deep),rejected);
  selectors[id][1] = {options};
  const row = { id:12,mode:'mopping',wetness:12,suction:'standard',repeats:'1x' };
  for (const room of [row,{...row,roomRoute:'deep'}]) {
    observed.rooms.rooms = [room];
    await assert.rejects(read(deep),rejected);
  }
  assert.deepEqual(effects,[]);
});
test('an exact mixed profile changes and restores only its own room selectors', async () => {
  const { f, registry, transport, selectors, attrs, original, starts, effects } = profileFixture();
  selectors['switch.jesica_customized_cleaning']![0] = 'on';
  for (const segment of [7,8]) {
    selectors['select.jesica_room_'+segment+'_cleaning_mode'] = ['sweeping_and_mopping', {options:['sweeping','mopping','sweeping_and_mopping']}];
    selectors['number.jesica_room_'+segment+'_wetness_level'] = ['12', {min:1,max:32,step:1}];
    selectors['select.jesica_room_'+segment+'_cleaning_times'] = ['1x', {options:['1x','2x','3x']}];
  }
  const mixed = resolveJessicaRoomAction(registry,'Clean living room: wetness 5 and hallway: twice');
  const scope = { segments:mixed.rooms.map(r => r.segmentId), slugs:mixed.rooms.map(r => r.slug), preferences:mixed.request.preferences! };
  await assert.rejects(createHaDevice(transport,{...scope,preferences:{lifetime:'temporary',mode:'mopping_after_sweeping'}},f.clock)
    .read(f.authority), {code:'SETTING_UNSUPPORTED'});
  const driver = createHaDevice(transport,scope,f.clock);
  const live = await driver.read(f.authority);
  assert.deepEqual(live.profile!.fields.map(({segment,key,value}) => [segment,key,value]),[[8,'wetness',5],[7,'repeats','2x']]);
  f.registry.underTest = { id:'room-profile', subject:'oren', capability:'clean_profiles', rooms:scope.slugs,
    preferences:scope.preferences, maxDispatches:5, expiresAt:new Date(f.clock().getTime()+60_000).toISOString() };
  let plan: typeof f.intent.plan | undefined;
  const executor = createJessicaExecutor({ registryConfig:f.registry, policyConfig:f.policy, store:f.store, driver,
    hooks:{afterIntent:active => { plan = active.plan; }}, clock:f.clock, wait:async () => {}, pollCounts:{setting:1,clean:1} });
  const result = await executor.execute(mixed.request,{identity:f.identity,authority:f.authority,requestEpoch:'mixed'});
  assert.equal(result.status,'success',JSON.stringify(result.error));
  assert.deepEqual(starts,[{entity_id:'vacuum.jesica_jesica',segments:[8,7]}]);
  assert.equal(selectors['number.jesica_room_8_wetness_level']![0],'5');
  assert.equal(selectors['select.jesica_room_7_cleaning_times']![0],'2x');
  assert(plan && result.data && 'observation' in result.data && result.data.observation?.profileUpdatedAt);
  const revisions = result.data.observation.profileUpdatedAt;
  attrs.active_segments = [];
  await restoreProfile(transport,loadRegistry(f.registry),plan,()=>revisions,
    {...f.authority,capture:()=>()=>{},async assertMutationCurrent(){}},f.clock);
  assert.equal(selectors['number.jesica_room_8_wetness_level']![0],'12');
  assert.equal(selectors['select.jesica_room_7_cleaning_times']![0],'1x');
  assert.deepEqual(attrs,original);
  assert.equal(effects.length,5);
});
