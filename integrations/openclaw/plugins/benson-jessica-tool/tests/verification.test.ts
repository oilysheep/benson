import { checkIdle as checkIdleControl, checkPreflight as checkPreflightControl, checkOutcome as checkOutcomeControl } from "../../../../../agents/jessica-vacuum/tests/check-fc1-pause-canary.js";
import { checkHomeCleanup as checkHomeCleanupRoom, checkHomeLive as checkHomeLiveRoom, checkHomeOutcome as checkHomeOutcomeRoom, checkHomePreflight as checkHomePreflightRoom, checkLiveOutcome as checkLiveOutcomeRoom, checkOutcome as checkOutcomeRoom, checkPreflight as checkPreflightRoom } from "../../../../../agents/jessica-vacuum/tests/check-stage6-canary.js";
import { checkOutcome as checkOutcomeSuction, checkPreflight as checkPreflightSuction } from "../../../../../agents/jessica-vacuum/tests/check-stage7-suction-canary.js";
import { readFileSync } from 'node:fs';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/domain-state.js';
import { createDomainCore } from '../../../../../agents/jessica-vacuum/lib/domain-core.js';
import { loadRegistry } from '../../../../../agents/jessica-vacuum/lib/registry.js';
import { preconditions, verifyStep } from '../../../../../agents/jessica-vacuum/lib/verification.js';
import type { Active } from '../../../../../agents/jessica-vacuum/lib/operation-state.js';
test('a cached room launch cannot establish a device task before a new direct observation', () => {
  const at = (s:string) => '2026-12-20T12:23:' + s + 'Z';
  const f = fixture('.', () => new Date(at('20.000'))), registry = loadRegistry(f.registry);
  const before = {...f.intent.before,taskDevice:{value:0,sourceReadAt:at('06.206')}};
  const active:Active = {...f.intent,before,resourceGeneration:1,revision:2,phase:'verifying',dispatch:'accepted',
    dispatchStartedAt:at('21.541'),plan:{...f.intent.plan,rooms:[{slug:'guest_bathroom',segmentId:10}],roomTaskSignal:true}};
  const step = {kind:'command' as const,operation:'clean' as const,targetKind:'rooms' as const,segments:[10],workflowId:null};
  const observedAt = at('24.823');
  const cached = {...f.evidence,taskDevice:before.taskDevice,
    status:{observedAt,sourceUpdatedAt:at('23.897'),state:'cleaning',activeSegments:[10],currentSegment:null},
    taskStatus:{observedAt,sourceUpdatedAt:at('21.698'),state:'room_cleaning'}};
  for (const taskDevice of [null,before.taskDevice,{value:3,sourceReadAt:at('06.206')},{value:3,sourceReadAt:at('24.100')}])
    assert.equal(verifyStep(active,step,{...cached,taskDevice},new Date(observedAt),registry).kind,'pending');
  const direct = {value:3,sourceReadAt:at('29.564')};
  const confirmed = verifyStep(active,step,{...cached,taskDevice:direct,
    status:{...cached.status,sourceUpdatedAt:at('30.401'),observedAt:at('31.020')}},new Date(at('31.020')),registry);
  assert.equal(confirmed.kind,'verified');
  assert.deepEqual(confirmed.observation?.deviceTask,direct);
});
test('owned command needs exact task codes and fresh device evidence across room and home scopes', () => {
  const f = fixture(), registry = loadRegistry(f.registry), geometry = 'a'.repeat(64);
  for (const count of [0,1,2,3]) for (const operation of ['stop','dock','pause'] as const) {
    const rooms = registry.rooms.filter(r=>r.enabled).slice(0,count).map(({slug,segmentId})=>({slug,segmentId}));
    const segments = rooms.map(room=>room.segmentId);
    const plan = {...f.intent.plan,operation,controlOf:'cleaning',targetKind:null,rooms,roomTaskSignal:true,
      ...(!count ? {homeGeometrySha256:geometry} : {})};
    const now = f.clock().toISOString(), old = new Date(f.clock().getTime()-1000).toISOString();
    const snapshot = {...f.evidence, map:{...f.evidence.map!,observedAt:now},
      status:{observedAt:now,sourceUpdatedAt:now,state:'cleaning',activeSegments:segments,currentSegment:null},
      taskDevice:{value:count ? 3 : 1,sourceReadAt:now},taskStatus:{state:count ? 'room_cleaning' : 'auto_cleaning',sourceUpdatedAt:old,observedAt:now},
      chargingStatus:{value:'not_charging' as const,observedAt:now,sourceUpdatedAt:old},currentTime:{value:1,observedAt:now,sourceUpdatedAt:now},
      ...(!count ? {homeGeometry:{mapId:1,sha256:geometry,visibleSegmentIds:registry.rooms.filter(r=>r.enabled).map(r=>r.segmentId),
        hiddenSegmentIds:[3,9,15,17],noGoCount:1,noMopCount:0,virtualWallCount:5,deviceMapListReadAt:now,savedMapLoadedAt:now}} : {})};
    const before = preconditions(plan,snapshot,f.clock(),registry);
    assert.throws(()=>preconditions(plan,{...snapshot,taskDevice:{value:2,sourceReadAt:now}},f.clock(),registry));
    const active: Active = {...f.intent,plan,before,resourceGeneration:1,revision:2,phase:'verifying',dispatch:'accepted',dispatchStartedAt:now};
    const step = {kind:'command' as const,operation,targetKind:null,segments,workflowId:null};
    f.tick(); const at = f.clock().toISOString(), paused = operation === 'pause';
    const post = {...snapshot,status:{...snapshot.status,observedAt:at,sourceUpdatedAt:at,
      state:paused ? 'paused' : operation === 'stop' ? 'idle' : 'docked',activeSegments:paused ? segments : []},
      chargingStatus:{value:'charging' as const,observedAt:at,sourceUpdatedAt:at},
      taskStatus:{state:paused ? 'room_cleaning_paused' : 'completed',sourceUpdatedAt:at,observedAt:at},
      taskDevice:{value:paused ? count ? 8 : 6 : 0,sourceReadAt:at}};
    assert.equal(verifyStep(active,step,{...post,taskDevice:{...post.taskDevice,sourceReadAt:now}},f.clock(),registry).kind,'pending');
    assert.equal(verifyStep(active,step,post,f.clock(),registry).kind,'verified');
  }
});

test('owned stop between minute updates requires recent task evidence and bounded progress', () => {
  // Generation 25 Recorder timestamps at the rejected stop.
  const at = '2026-12-16T14:25:40.634Z', now = new Date(at);
  const f = fixture('.', () => now), registry = loadRegistry(f.registry);
  const rooms = [{slug:'living_room',segmentId:8},{slug:'hallway',segmentId:7}];
  const plan = {...f.intent.plan, operation:'stop' as const, controlOf:'cleaning', targetKind:null, rooms, roomTaskSignal:true};
  const snapshot = {...f.evidence,
    status:{observedAt:at,sourceUpdatedAt:'2026-12-16T14:25:39.329Z',state:'cleaning',activeSegments:[8,7],currentSegment:8},
    taskDevice:{value:3,sourceReadAt:'2026-12-16T14:25:39.209906Z'},
    taskStatus:{state:'room_cleaning',sourceUpdatedAt:'2026-12-16T14:11:32.594Z',observedAt:at},
    currentArea:{value:9,sourceUpdatedAt:'2026-12-16T14:19:53.710Z',observedAt:at},
    currentTime:{value:13,sourceUpdatedAt:'2026-12-16T14:24:50.798Z',observedAt:at}};
  assert.deepEqual(preconditions(plan, snapshot, now, registry).progress, {name:'time', ...snapshot.currentTime});
  for (const change of [
    {taskDevice:{value:3,sourceReadAt:'2026-12-16T14:25:10.633Z'}},
    {currentTime:{...snapshot.currentTime,sourceUpdatedAt:'2026-12-16T14:24:10.633Z'}},
    {taskStatus:{...snapshot.taskStatus,sourceUpdatedAt:snapshot.currentTime.sourceUpdatedAt}},
    {status:{...snapshot.status,activeSegments:[7]}},
  ]) assert.throws(() => preconditions(plan, {...snapshot,...change}, now, registry), {code:'STATE_UNVERIFIED'});
});

test('pause/dock require positive fresh progress, exact segments and a new physical task/charging transition', async () => {
  for (const operation of ['pause', 'dock'] as const) {
    const f = fixture(), registry = loadRegistry(f.registry), room = registry.rooms.find(item => item.slug === 'guest_bathroom'); assert.ok(room);
    const now = f.clock().toISOString(), old = new Date(f.clock().getTime() - 1_000).toISOString();
    f.evidence.status = { observedAt: now, sourceUpdatedAt: old, state: 'cleaning', activeSegments: [room.segmentId], currentSegment: room.segmentId };
    f.evidence.taskStatus = { observedAt: now, sourceUpdatedAt: old, state: 'room_cleaning' };
    f.evidence.currentArea = { observedAt: now, sourceUpdatedAt: now, value: 1 };
    f.evidence.chargingStatus = { observedAt: now, sourceUpdatedAt: old, value: 'not_charging' };
    const plan = createDomainCore(f.registry, f.policy).prepareExecute({ operation }, f.identity, f.evidence, f.clock());
    const before = preconditions(plan, f.evidence, f.clock(), registry);
    assert.equal(before.progress?.name, 'area');
    const timed = { ...f.evidence, currentArea: null, currentTime: { observedAt: now, sourceUpdatedAt: now, value: 1 } };
    assert.equal(preconditions(plan, timed, f.clock(), registry).progress?.name, 'time');
    assert.throws(() => preconditions(plan, { ...timed, currentTime: null }, f.clock(), registry), { code: 'STATE_UNVERIFIED' });
    const active: Active = { ...f.intent, plan, before, resourceGeneration: 1, revision: 2, phase: 'verifying', dispatch: 'accepted', dispatchStartedAt: now };
    const step = { kind: 'command', operation, targetKind: null, segments: [room.segmentId], workflowId: null } as const;
    assert.equal(verifyStep(active, { ...step, segments: [...step.segments] }, f.evidence, f.clock(), registry).kind, 'pending');
    f.tick(); const after = f.clock().toISOString();
    f.evidence.status = { ...f.evidence.status, state: operation === 'pause' ? 'paused' : 'docked', observedAt: after, sourceUpdatedAt: after };
    // A cached signal cannot prove the transition even if the vacuum state changed.
    assert.equal(verifyStep(active, { ...step, segments: [...step.segments] }, f.evidence, f.clock(), registry).kind, 'pending');
    if (operation === 'pause') f.evidence.taskStatus = { state: 'room_cleaning_paused', observedAt: after, sourceUpdatedAt: after };
    else {
      f.evidence.chargingStatus = { value: 'charging', observedAt: after, sourceUpdatedAt: after };
      const returning = { ...f.evidence, status: { ...f.evidence.status, state: 'returning' } };
      assert.equal(verifyStep(active, { ...step, segments: [...step.segments] }, returning, f.clock(), registry).kind, 'pending');
    }
    assert.equal(verifyStep(active, { ...step, segments: [...step.segments] }, f.evidence, f.clock(), registry).kind, 'verified');
  }
});

const releasedDevice = { version: '2', active: null, resource: { generation: 1, owner: null, inFlight: null, uncertain: false } };

describe('Suction canary evidence', () => {
  const registryConfig = JSON.parse(readFileSync('agents/jessica-vacuum/config/registry.v1.json', 'utf8'));
  registryConfig.underTest = { id: 'stage7-suction-fixture', capability: 'clean_settings',
    room: 'guest_bathroom', settings: { suction: 'strong' as const },
    expiresAt: '2026-09-27T20:00:00+03:00', maxDispatches: 2 };
  const registry = loadRegistry(registryConfig);
  const map = JSON.parse(readFileSync('agents/jessica-vacuum/tests/fixtures/map-stage2-live.json', 'utf8'));
  const at = map.observedAt;
  const now = new Date(at);
  const claim = { version: '1' as const, requestKey: 'request-stage7', operationId: 'j4-stage7-test',
    claimedAt: new Date(Date.parse(at) - 1_000).toISOString() };
  const evidence = { map, status: { state: 'docked', activeSegments: null },
    taskStatus: { state: 'completed', observedAt: map.observedAt, sourceUpdatedAt: map.observedAt }, error: null,
    options: { observedAt: at, suction: ['standard', 'strong'] },
    settings: { suction: 'standard' as const }, deviceSuction: 'standard',
    settingSources: { suction: { observedAt: at, sourceUpdatedAt: at } } };
  const result = {
    schemaVersion: '1' as const, status: 'success' as const, domain: 'jessica-vacuum' as const, operation: 'clean' as const, verified: true,
    data: { operationId: claim.operationId, rooms: ['guest_bathroom'], outcome: 'started' as const, dispatch: 'accepted' as const,
      observation: { observedAt: at, sourceUpdatedAt: at, state: 'cleaning', activeSegments: [10], currentSegment: 10,
        taskStatus: { state: 'room_cleaning', sourceUpdatedAt: at } }, appliedSettings: { suction: 'strong' as const } },
    warnings: [], error: null, pendingContext: null,
  };

  test('Stage 7 checker binds preflight, durable outcome and fresh setting read-back', async () => {
    assert.equal((await checkPreflightSuction({ registry, claim: null, device: null, evidence, now })).baselineSuction, 'standard');
    assert.equal(checkOutcomeSuction({ registry, claim, device: null,
      history: { version: '1', result }, evidence: { ...evidence, settings: { suction: 'strong' as const },
        deviceSuction: 'strong' }, now }).suction,
    'strong');
    const afterExpiry = new Date('2026-09-28T17:00:00Z');
    const lateReadback = { ...evidence, settings: { suction: 'strong' as const }, deviceSuction: 'strong',
      settingSources: { suction: { observedAt: afterExpiry.toISOString(), sourceUpdatedAt: at } } };
    assert.equal(checkOutcomeSuction({ registry, claim, device: null,
      history: { version: '1', result }, evidence: lateReadback, now: afterExpiry }).scopeId,
    registry.underTest!.id);
  });

  test('Stage 7 checker rejects used scope, unchanged setting, partial result and stale read-back', async () => {
    await assert.rejects(checkPreflightSuction({ registry, claim, device: null, evidence, now }));
    await assert.rejects(checkPreflightSuction({ registry, claim: null, device: null,
      evidence: { ...evidence, settings: { suction: 'strong' as const } }, now }));
    const partial = structuredClone(result);
    Reflect.deleteProperty(partial.data.appliedSettings, "suction");
    assert.throws(() => checkOutcomeSuction({ registry, claim, device: null,
      history: { version: '1', result: partial }, evidence: { ...evidence, settings: { suction: 'strong' as const },
        deviceSuction: 'strong' }, now }));
    assert.throws(() => checkOutcomeSuction({ registry, claim, device: null,
      history: { version: '1', result }, evidence: { ...evidence, settings: { suction: 'standard' as const } }, now }));
    assert.throws(() => checkOutcomeSuction({ registry, claim, device: null,
      history: { version: '1', result }, evidence: { ...evidence, settings: { suction: 'strong' as const },
        deviceSuction: 'strong',
        settingSources: { suction: { observedAt: at, sourceUpdatedAt: claim.claimedAt } } },
      now: new Date(Date.parse(at) + 61_000) }));
  });

  test('preflight rejects a finished operation with retained physical ownership', async () => {
    const device = { version: '2', active: null, resource: { generation: 1, owner: {
      requestKey: 'request-stage7', operationId: 'previous', requestEpoch: 'epoch', requesterId: 'oren', generation: 1
    }, inFlight: null, uncertain: false } };
    await assert.rejects(checkPreflightSuction({ registry, claim: null, device, evidence, now }), /still owned/);
    for (const version of ['future', '8']) {
      const invalid = { ...releasedDevice, version };
      await assert.rejects(checkPreflightSuction({ registry, claim: null, device: invalid, evidence, now }), /jessica_state_invalid/);
    }
  });
});

describe('Room canary evidence', () => {
  const registry = loadRegistry(JSON.parse(readFileSync('agents/jessica-vacuum/config/registry.v1.json', 'utf8')));
  const canaryConfig = structuredClone(JSON.parse(readFileSync('agents/jessica-vacuum/config/registry.v1.json', 'utf8')));
  for (const capability of canaryConfig.capabilities) delete capability.verifiedRoomSets;
  delete canaryConfig.capabilities.find((item: { name: string }) => item.name === 'clean_single_room').verifiedRooms;
  for (const name of ['pause', 'dock']) {
    const control = canaryConfig.capabilities.find((item: { name: string }) => item.name === name);
    control.support = 'reported';
    delete control.verifiedRooms;
  }
  delete canaryConfig.capabilities.find((item: { name: string }) => item.name === 'clean_settings').verifiedSettings;
  canaryConfig.underTest = { id: 'stage6-guest-bathroom-20260920', capability: 'clean_single_room',
    room: 'guest_bathroom', subject: 'family:oren', expiresAt: '2026-09-27T20:00:00+03:00', maxDispatches: 1 };
  const canaryRegistry = loadRegistry(canaryConfig);
  const map = JSON.parse(readFileSync('agents/jessica-vacuum/tests/fixtures/map-stage2-live.json', 'utf8'));
  const at = map.observedAt;
  const claim = { version: '1' as const, requestKey: 'request-one', operationId: 'j4-test',
    claimedAt: new Date(Date.parse(at) - 1_000).toISOString() };
  const result = {
    schemaVersion: '1' as const, status: 'success' as const, domain: 'jessica-vacuum' as const, operation: 'clean' as const, verified: true,
    data: { operationId: 'j4-test', rooms: ['guest_bathroom'], outcome: 'started' as const, dispatch: 'accepted' as const,
      observation: { observedAt: at, sourceUpdatedAt: at, state: 'cleaning', activeSegments: [10], currentSegment: 10,
        taskStatus: { state: 'room_cleaning', sourceUpdatedAt: at } }, appliedSettings: {} },
    warnings: [], error: null, pendingContext: null,
  };

  test('Stage 6 checker accepts fresh idle preflight and bound durable success', async () => {
    const evidence = { map, status: { state: 'docked', activeSegments: null },
      taskStatus: { state: 'completed', observedAt: map.observedAt, sourceUpdatedAt: map.observedAt }, error: null };
    assert.equal((await checkPreflightRoom({ registry: canaryRegistry, claim: null, device: null, evidence, now: new Date(at) })).room,
      'guest_bathroom');
    assert.equal(checkOutcomeRoom({ registry, claim, device: null,
      history: { version: '1', result } }).segmentId, 10);
  });

  test('Stage 6 checker rejects used scope, unknown task and mismatched target', async () => {
    const evidence = { map, status: { state: 'docked', activeSegments: null },
      taskStatus: { state: 'completed', observedAt: map.observedAt, sourceUpdatedAt: map.observedAt }, error: null };
    await assert.rejects(checkPreflightRoom({ registry: canaryRegistry, claim, device: null, evidence, now: new Date(at) }));
    await assert.rejects(checkPreflightRoom({ registry: canaryRegistry, claim: null, device: null,
      evidence: { ...evidence, taskStatus: { state: 'unknown', observedAt: at, sourceUpdatedAt: at } }, now: new Date(at) }));
    const altered = structuredClone(result);
    altered.data.observation.activeSegments = [8];
    assert.throws(() => checkOutcomeRoom({ registry, claim, device: null,
      history: { version: '1', result: altered } }));
    assert.throws(() => checkOutcomeRoom({ registry, claim, device: { active: { phase: 'uncertain' } }, history: null }));
  });

  test('Room canary live checker requires fresh exact current target evidence', () => {
    const hallway = registry.rooms.find((item) => item.slug === 'hallway');
    assert(hallway);
    const hallwayCanary = { id: 'fc2-single-hallway-20260923', room: 'hallway', subject: 'oren' };
    const live = { map, status: { state: 'cleaning', activeSegments: [hallway.segmentId] },
      taskStatus: { state: 'room_cleaning', sourceUpdatedAt: at, observedAt: at }, error: null };
    assert.equal(checkLiveOutcomeRoom({ registry, claim, evidence: live, now: new Date(at) }, hallwayCanary).liveSegmentId,
      hallway.segmentId);
    assert.throws(() => checkLiveOutcomeRoom({ registry, claim, evidence: {
      ...live, status: { state: 'cleaning', activeSegments: [10] },
    }, now: new Date(at) }, hallwayCanary));
    assert.throws(() => checkLiveOutcomeRoom({ registry, claim, evidence: {
      ...live, taskStatus: { state: 'room_cleaning', sourceUpdatedAt: new Date(Date.parse(claim.claimedAt) - 1).toISOString() },
    }, now: new Date(at) }, hallwayCanary));
  });


  test('FC2 multi-room checker requires the claimed exact segment set and fresh task transition', async () => {
    const config = structuredClone(JSON.parse(readFileSync('agents/jessica-vacuum/config/registry.v1.json', 'utf8')));
    for (const capability of config.capabilities) delete capability.verifiedRoomSets;
    config.capabilities.find((item: { name: string }) => item.name === 'clean_multi_room').support = 'reported';
    config.underTest = { id: 'fc2-multi-fixture', capability: 'clean_multi_room',
      rooms: ['living_room', 'hallway'], subject: 'oren',
      expiresAt: '2026-09-27T20:00:00+03:00', maxDispatches: 1 };
    const scoped = loadRegistry(config);
    const canary = { id: config.underTest.id, rooms: config.underTest.rooms, subject: 'oren' };
    const evidence = { map, status: { state: 'docked', activeSegments: null },
      taskStatus: { state: 'completed', observedAt: map.observedAt, sourceUpdatedAt: map.observedAt }, error: null };
    assert.deepEqual((await checkPreflightRoom({ registry: scoped, claim: null, device: null,
      evidence, now: new Date(at) }, canary)).segmentIds, [8, 7]);
    const verified = structuredClone(result);
    verified.data.rooms = ['living_room', 'hallway'];
    verified.data.observation.activeSegments = [7, 8];
    verified.data.observation.currentSegment = 8;
    const after = { registry: scoped, claim, device: null, history: { version: '1', result: verified } };
    assert.deepEqual(checkOutcomeRoom(after, canary).segmentIds, [8, 7]);
    assert.throws(() => checkOutcomeRoom(after, { ...canary, subject: 'ilana' }), /requester scope differs/);
    const live = { map, status: { state: 'cleaning', activeSegments: [7, 8] },
      taskStatus: { state: 'room_cleaning', sourceUpdatedAt: at, observedAt: at }, error: null };
    assert.deepEqual(checkLiveOutcomeRoom({ registry: scoped, claim, evidence: live,
      now: new Date(at) }, canary).liveSegmentIds, [8, 7]);
    assert.throws(() => checkLiveOutcomeRoom({ registry: scoped, claim, evidence: {
      ...live, status: { state: 'cleaning', activeSegments: [8] },
    }, now: new Date(at) }, canary));
    const wrong = structuredClone(verified);
    wrong.data.observation.activeSegments = [8];
    assert.throws(() => checkOutcomeRoom({ registry: scoped, claim, device: null,
      history: { version: '1', result: wrong } }, canary));
    await assert.rejects(checkPreflightRoom({ registry: scoped, claim: null, device: null,
      evidence, now: new Date(at) }, { ...canary, rooms: ['living_room', 'guest_bathroom'] }));
  });


  test('FC2 home checker requires reviewed exclusions, durable task proof and safe cleanup', async () => {
    const config = structuredClone(JSON.parse(readFileSync('agents/jessica-vacuum/config/registry.v1.json', 'utf8')));
    config.underTest = { id: 'fc2-home-20260925', capability: 'clean_home', subject: 'oren',
      reviewedGeometrySha256: 'de38293681d645b1b6ef43435140650b0857745e22beab905b2dbd4f2e69aa7c',
      expiresAt: '2026-09-30T20:00:00+03:00', maxDispatches: 1 };
    const scoped = loadRegistry(config);
    const geometry = { sha256: config.underTest.reviewedGeometrySha256, mapId: 1,
      deviceMapListReadAt: at, savedMapLoadedAt: at,
      visibleSegmentIds: map.rooms.map((room: { id: number }) => room.id), hiddenSegmentIds: [3, 9, 15, 17],
      noGoCount: 1, noMopCount: 0, virtualWallCount: 5 };
    const idle = { map, status: { state: 'docked', activeSegments: null },
      taskStatus: { state: 'completed', observedAt: map.observedAt, sourceUpdatedAt: map.observedAt }, taskDevice: { value: 0, sourceReadAt: at },
      homeGeometry: geometry, error: null };
    const preflight = (await checkHomePreflightRoom({ registry: scoped, claim: null, device: null,
      evidence: idle, now: new Date(at) }));
    assert.deepEqual(preflight.hiddenSegmentIds, [3, 9, 15, 17]);
    await assert.rejects(checkHomePreflightRoom({ registry: scoped, claim, device: null,
      evidence: idle, now: new Date(at) }));
    for (const [key, value] of [
      ['hiddenSegmentIds', [3, 9, 15]], ['noGoCount', 0], ['virtualWallCount', 4],
      ['sha256', 'f'.repeat(64)],
    ] as const) {
      await assert.rejects(checkHomePreflightRoom({ registry: scoped, claim: null, device: null,
        evidence: { ...idle, homeGeometry: { ...geometry, [key]: value } }, now: new Date(at) }));
    }
    const homeClaim = { ...claim, operationId: 'j4-home-test' };
    const homeResult = {
      schemaVersion: '1' as const, status: 'success' as const, domain: 'jessica-vacuum' as const, operation: 'clean' as const, verified: true,
      data: { operationId: 'j4-home-test', rooms: [], outcome: 'started' as const, dispatch: 'accepted' as const,
        observation: { observedAt: at, sourceUpdatedAt: at, state: 'cleaning',
          activeSegments: null, currentSegment: null,
          homeTask: { value: 1, sourceReadAt: at, mapListReadAt: at,
            geometrySha256: geometry.sha256 } }, appliedSettings: {} },
      warnings: [], error: null, pendingContext: null,
    };
    assert.equal(checkHomeOutcomeRoom({ registry: scoped, claim: homeClaim, device: null,
      history: { version: '1', result: homeResult } }).outcome, 'started');
    const cleaning = { ...idle, status: { state: 'cleaning', activeSegments: null },
      taskDevice: { value: 1, sourceReadAt: at } };
    assert.equal(checkHomeLiveRoom({ registry: scoped, claim: homeClaim,
      evidence: cleaning, now: new Date(at) }).deviceTaskValue, 1);
    assert.equal(checkHomeCleanupRoom({ registry: scoped, claim: homeClaim,
      evidence: idle, now: new Date(at) }).deviceTaskValue, 0);
    assert.throws(() => checkHomeLiveRoom({ registry: scoped, claim: homeClaim,
      evidence: { ...cleaning, taskDevice: { value: 2, sourceReadAt: at } },
      now: new Date(at) }));
    const wrongResult = structuredClone(homeResult);
    wrongResult.data.observation.homeTask.geometrySha256 = 'f'.repeat(64);
    assert.throws(() => checkHomeOutcomeRoom({ registry: scoped, claim: homeClaim, device: null,
      history: { version: '1', result: wrongResult } }));
  });
});

describe('Control canary evidence', () => {
  const registryConfig = JSON.parse(readFileSync('agents/jessica-vacuum/config/registry.v1.json', 'utf8'));
  for (const capability of registryConfig.capabilities) delete capability.verifiedRoomSets;
  function scopedRegistry(capability: string) {
    const copy = structuredClone(registryConfig);
    delete copy.underTest;
    const entry = copy.capabilities.find((item: { name: string }) => item.name === capability);
    entry.support = 'reported';
    entry.observedAt = null;
    entry.provenance = 'Deterministic checker fixture';
    delete entry.verifiedRooms;
    copy.underTest = { id: `fc1-${capability}-fixture`, capability, room: 'guest_bathroom',
      subject: 'oren', expiresAt: '2026-09-27T20:00:00+03:00', maxDispatches: 1 };
    return loadRegistry(copy);
  }
  const pauseRegistry = scopedRegistry('pause');
  const dockRegistry = scopedRegistry('dock');
  const mapFixture = JSON.parse(readFileSync('agents/jessica-vacuum/tests/fixtures/map-stage2-live.json', 'utf8'));

  test('FC1 pause checker accepts only a fresh active reviewed room with positive progress', async () => {
    const now = new Date('2026-09-22T17:00:00.000Z');
    const taskAt = '2026-09-22T16:59:40.000Z';
    const evidence = {
      map: { ...mapFixture, observedAt: now.toISOString() }, error: null,
      status: { state: 'cleaning', activeSegments: [10] },
      taskStatus: { state: 'room_cleaning', sourceUpdatedAt: taskAt, observedAt: now.toISOString() },
      currentArea: { value: 1, sourceUpdatedAt: '2026-09-22T16:59:55.000Z', observedAt: now.toISOString() },
      currentTime: { value: 0, sourceUpdatedAt: '2026-09-22T16:59:55.000Z', observedAt: now.toISOString() },
    };
    const device = releasedDevice;
    const ready = (await checkPreflightControl({ registry: pauseRegistry, claim: null, device, evidence, now }));
    assert.equal(ready.segmentId, 10);
    assert.equal(ready.checkedAt, now.toISOString());
    assert.equal(ready.progressSignal, 'area');
    assert.equal(ready.progressUpdatedAt, evidence.currentArea.sourceUpdatedAt);
    await assert.rejects(checkPreflightControl({ registry: pauseRegistry, claim: { version: '1', requestKey: 'test', operationId: 'previous', claimedAt: now.toISOString() }, device, evidence, now }), /already claimed/);
    await assert.rejects(checkPreflightControl({ registry: pauseRegistry, claim: null, device, evidence: {
      ...evidence, status: { ...evidence.status, activeSegments: [8] },
    }, now }), /Active rooms differ/);
    await assert.rejects(checkPreflightControl({ registry: pauseRegistry, claim: null, device, evidence: {
      ...evidence, currentArea: { ...evidence.currentArea, sourceUpdatedAt: taskAt },
    }, now }), /Positive current-task progress/);
    const timeProgress = (await checkPreflightControl({ registry: pauseRegistry, claim: null, device, evidence: {
      ...evidence, currentArea: { ...evidence.currentArea, value: 0 },
      currentTime: { value: 1, sourceUpdatedAt: '2026-09-22T16:59:58.000Z', observedAt: now.toISOString() },
    }, now }));
    assert.equal(timeProgress.progressSignal, 'time');
    assert.equal(timeProgress.progressValue, 1);
  });

  test('FC1 pause checker binds native claim, result and live paused state', () => {
    const now = new Date('2026-09-22T17:00:00.000Z');
    const at = '2026-09-22T16:59:59.000Z';
    const claim = { version: '1' as const, requestKey: 'key', operationId: 'j4-pause',
      claimedAt: '2026-09-22T16:59:50.000Z' };
    const result = { schemaVersion: '1' as const, status: 'success' as const, domain: 'jessica-vacuum' as const,
      operation: 'pause' as const, verified: true, warnings: [], error: null, pendingContext: null,
      data: { operationId: 'j4-pause', rooms: ['guest_bathroom'], outcome: 'paused' as const,
        dispatch: 'accepted' as const, appliedSettings: {}, observation: {
          observedAt: at, sourceUpdatedAt: at, state: 'paused', activeSegments: [10], currentSegment: 10,
          taskStatus: { state: 'room_cleaning_paused', sourceUpdatedAt: at },
        } } };
    const evidence = { error: null, status: { state: 'paused', activeSegments: [10] },
      taskStatus: { state: 'room_cleaning_paused', sourceUpdatedAt: at } };
    const device = releasedDevice;
    assert.equal(checkOutcomeControl({ registry: pauseRegistry, claim, device, history: { result }, evidence, now }).operationId,
      'j4-pause');
    assert.throws(() => checkOutcomeControl({ registry: pauseRegistry, claim: { ...claim, operationId: 'other' }, device,
      history: { result }, evidence, now }), /differs from claimed/);
    assert.throws(() => checkOutcomeControl({ registry: pauseRegistry, claim, device, history: { result }, evidence: {
      ...evidence, status: { ...evidence.status, state: 'cleaning' },
    }, now }), /no longer paused/);
  });

  test('FC1 dock checker requires fresh away-from-charger evidence before dispatch', async () => {
    const now = new Date('2026-09-22T17:00:00.000Z');
    const evidence = {
      map: { ...mapFixture, observedAt: now.toISOString() }, error: null,
      status: { state: 'cleaning', activeSegments: [10] },
      taskStatus: { state: 'room_cleaning', sourceUpdatedAt: '2026-09-22T16:59:40.000Z',
        observedAt: now.toISOString() },
      currentArea: { value: 1, sourceUpdatedAt: '2026-09-22T16:59:55.000Z',
        observedAt: now.toISOString() },
      currentTime: { value: 0, sourceUpdatedAt: '2026-09-22T16:59:55.000Z',
        observedAt: now.toISOString() },
      chargingStatus: { value: 'not_charging', sourceUpdatedAt: '2026-09-22T16:59:45.000Z',
        observedAt: now.toISOString() },
    };
    const ready = (await checkPreflightControl({ registry: dockRegistry, claim: null, device: releasedDevice,
      evidence, capability: 'dock', now }));
    assert.equal(ready.chargingStatus, 'not_charging');
    assert.equal(ready.chargingUpdatedAt, evidence.chargingStatus.sourceUpdatedAt);
    await assert.rejects(checkPreflightControl({ registry: dockRegistry, claim: null, device: releasedDevice,
      evidence: { ...evidence, chargingStatus: { ...evidence.chargingStatus, value: 'charging' } },
      capability: 'dock', now }), /away from the charger/);
  });

  test('FC1 dock checker binds claim, result and fresh live charging state', () => {
    const now = new Date('2026-09-22T17:00:00.000Z');
    const at = '2026-09-22T16:59:59.000Z';
    const claim = { version: '1' as const, requestKey: 'key', operationId: 'j4-dock',
      claimedAt: '2026-09-22T16:59:50.000Z' };
    const result = { schemaVersion: '1' as const, status: 'success' as const, domain: 'jessica-vacuum' as const,
      operation: 'dock' as const, verified: true, warnings: [], error: null, pendingContext: null,
      data: { operationId: 'j4-dock', rooms: ['guest_bathroom'], outcome: 'docked' as const,
        dispatch: 'accepted' as const, appliedSettings: {}, observation: {
          observedAt: at, sourceUpdatedAt: at, state: 'docked', activeSegments: null, currentSegment: null,
          chargingStatus: { value: 'charging', sourceUpdatedAt: at },
        } } };
    const evidence = { error: null, status: { state: 'docked', activeSegments: null },
      chargingStatus: { value: 'charging', sourceUpdatedAt: at, observedAt: now.toISOString() } };
    const checked = checkOutcomeControl({ registry: dockRegistry, claim, device: releasedDevice,
      history: { result }, evidence, capability: 'dock', now });
    assert.equal(checked.operationId, 'j4-dock');
    assert.equal(checked.chargingStatus, 'charging');
    assert.throws(() => checkOutcomeControl({ registry: dockRegistry, claim, device: releasedDevice,
      history: { result }, evidence: { ...evidence, status: { state: 'returning', activeSegments: null } },
      capability: 'dock', now }), /not docked/);
    assert.throws(() => checkOutcomeControl({ registry: dockRegistry, claim, device: releasedDevice,
      history: { result }, evidence: { ...evidence,
        chargingStatus: { ...evidence.chargingStatus, value: 'not_charging' } },
      capability: 'dock', now }), /charging evidence/);
  });

  test('FC2 hallway checker uses the reviewed room while FC1 guest checker stays fixed', async () => {
    const copy = structuredClone(registryConfig);
    copy.capabilities.find((item: { name: string }) => item.name === 'clean_single_room').verifiedRooms = copy.capabilities
      .find((item: { name: string }) => item.name === 'clean_single_room').verifiedRooms
      .filter((item: { room: string }) => ['guest_bathroom', 'hallway', 'living_room'].includes(item.room));
    copy.capabilities.find((item: { name: string }) => item.name === 'pause').verifiedRooms = copy.capabilities
      .find((item: { name: string }) => item.name === 'pause').verifiedRooms.filter((item: { room: string }) => item.room === 'guest_bathroom');
    copy.underTest = { id: 'fc2-pause-hallway-fixture', capability: 'pause', room: 'hallway',
      subject: 'oren', expiresAt: '2026-09-29T20:00:00+03:00', maxDispatches: 1 };
    const reviewed = loadRegistry(copy);
    const now = new Date('2026-09-24T07:00:00.000Z');
    const evidence = { map: { ...mapFixture, observedAt: now.toISOString() }, error: null,
      status: { state: 'cleaning', activeSegments: [7] },
      taskStatus: { state: 'room_cleaning', sourceUpdatedAt: '2026-09-24T06:59:40.000Z', observedAt: now.toISOString() },
      currentArea: { value: 1, sourceUpdatedAt: '2026-09-24T06:59:55.000Z', observedAt: now.toISOString() },
      currentTime: { value: 0, sourceUpdatedAt: '2026-09-24T06:59:55.000Z', observedAt: now.toISOString() } };
    assert.equal((await checkPreflightControl({ registry: reviewed, claim: null, device: releasedDevice,
      evidence, now, expectedRoom: 'hallway' })).segmentId, 7);
    await assert.rejects(checkPreflightControl({ registry: reviewed, claim: null, device: releasedDevice,
      evidence, now }), /scope is unavailable/);
  });

  test('FC2 multi-room pause historical checker requires exact fresh pair and binds durable paused result', async () => {
    const scoped = structuredClone(registryConfig);
    scoped.underTest = { id: 'fc2-pause-multi-fixture', capability: 'pause',
      rooms: ['living_room', 'hallway'], subject: 'oren',
      expiresAt: '2026-09-30T20:00:00+03:00', maxDispatches: 1 };
    const registry = loadRegistry(scoped);
    const now = new Date('2026-09-24T07:00:00.000Z');
    const at = '2026-09-24T06:59:59.000Z';
    const expectedRoom = ['living_room', 'hallway'];
    const evidence = { map: { ...mapFixture, observedAt: now.toISOString() }, error: null,
      status: { state: 'cleaning', activeSegments: [7, 8] },
      taskStatus: { state: 'room_cleaning', sourceUpdatedAt: '2026-09-24T06:59:40.000Z', observedAt: now.toISOString() },
      currentArea: { value: 3, sourceUpdatedAt: '2026-09-24T06:59:55.000Z', observedAt: now.toISOString() },
      currentTime: { value: 0, sourceUpdatedAt: '2026-09-24T06:59:55.000Z', observedAt: now.toISOString() } };
    const ready = (await checkPreflightControl({ registry, claim: null, device: releasedDevice, evidence, now, expectedRoom }));
    assert.deepEqual(ready.segments, [8, 7]);
    await assert.rejects(checkPreflightControl({ registry, claim: null, device: releasedDevice,
      evidence, now, expectedRoom: ['hallway', 'hallway'] }), /scope is unavailable/);
    await assert.rejects(checkPreflightControl({ registry, claim: null, device: releasedDevice,
      evidence: { ...evidence, status: { ...evidence.status, activeSegments: [8, 11] } }, now, expectedRoom }),
    /Active rooms differ/);
    await assert.rejects(checkPreflightControl({ registry, claim: null, device: releasedDevice,
      evidence: { ...evidence, currentArea: { ...evidence.currentArea, value: 0 } }, now, expectedRoom }),
    /Positive current-task progress/);
    const claim = { version: '1' as const, requestKey: 'multi-key', operationId: 'j4-multi-pause',
      claimedAt: '2026-09-24T06:59:50.000Z' };
    const result = { schemaVersion: '1' as const, status: 'success' as const, domain: 'jessica-vacuum' as const,
      operation: 'pause' as const, verified: true, warnings: [], error: null, pendingContext: null,
      data: { operationId: claim.operationId, rooms: ['hallway', 'living_room'], outcome: 'paused' as const,
        dispatch: 'accepted' as const, appliedSettings: {}, observation: {
          observedAt: at, sourceUpdatedAt: at, state: 'paused', activeSegments: [7, 8], currentSegment: 7,
          taskStatus: { state: 'room_cleaning_paused', sourceUpdatedAt: at },
        } } };
    const paused = { ...evidence, status: { state: 'paused', activeSegments: [7, 8] },
      taskStatus: { state: 'room_cleaning_paused', sourceUpdatedAt: at } };
    assert.equal(checkOutcomeControl({ registry, claim, device: releasedDevice, history: { result },
      evidence: paused, now, expectedRoom }).outcome, 'paused');
    assert.throws(() => checkOutcomeControl({ registry, claim, device: releasedDevice, history: { result },
      evidence: { ...paused, status: { ...paused.status, activeSegments: [8, 11] } }, now, expectedRoom }),
    /Paused target changed/);
    assert.throws(() => checkOutcomeControl({ registry, claim, device: releasedDevice, history: { result: {
      ...result, data: { ...result.data, observation: { ...result.data.observation, activeSegments: [8, 11] } },
    } }, evidence: paused, now, expectedRoom }), /Result paused target changed/);
  });

  test('FC2 multi-room pause historical idle gate proves docked selected map and no unresolved operation', async () => {
    const scoped = structuredClone(registryConfig);
    scoped.underTest = { id: 'fc2-pause-multi-fixture', capability: 'pause',
      rooms: ['living_room', 'hallway'], subject: 'oren',
      expiresAt: '2026-09-30T20:00:00+03:00', maxDispatches: 1 };
    const registry = loadRegistry(scoped);
    const now = new Date('2026-09-24T07:00:00.000Z');
    const evidence = { map: { ...mapFixture, observedAt: now.toISOString() }, error: null,
      status: { state: 'docked', activeSegments: null }, taskStatus: { state: 'completed', observedAt: now.toISOString(), sourceUpdatedAt: now.toISOString() } };
    assert.equal((await checkIdleControl({ registry, claim: null, device: releasedDevice, evidence,
      now, expectedRoom: ['living_room', 'hallway'] })).state, 'docked');
    await assert.rejects(checkIdleControl({ registry, claim: null, device: { active: {} }, evidence,
      now, expectedRoom: ['living_room', 'hallway'] }), /jessica_state_invalid/);
    await assert.rejects(checkIdleControl({ registry, claim: null, device: releasedDevice,
      evidence: { ...evidence, status: { state: 'cleaning', activeSegments: [8, 7] } },
      now, expectedRoom: ['living_room', 'hallway'] }), /safely docked/);
  });
});
