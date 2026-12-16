import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/domain-state.js';
import { createOperationState, migrateLegacyJessicaIdle, planStoppedJessicaRelease, type LegacyIdleMigrationAuthority, type StateRecords, type Active, type OperationOrigin } from '../../../../../agents/jessica-vacuum/lib/operation-state.js';
import { ingressInputId } from '../../../benson-routing/core/conversation-context.js';
import { loadRegistry } from '../../../../../agents/jessica-vacuum/lib/registry.js';
import type { AtomicKeyedState } from '../../../../../agents/jessica-vacuum/lib/ports.js';
import { validateResult } from '../../../../../agents/jessica-vacuum/lib/results.js';
async function reserved(f: ReturnType<typeof fixture>): Promise<Active> {
  const value = await f.state.reserve(f.intent); assert.equal(value.kind, 'reserved'); assert.ok(value.active); return value.active;
}
function failed(f: ReturnType<typeof fixture>) { return validateResult({ schemaVersion: '1', domain: 'jessica-vacuum', operation: 'clean', status: 'failure', verified: false,
  data: { operationId: f.intent.operationId, rooms: f.intent.plan.rooms.map(room => room.slug), outcome: 'not_sent', dispatch: 'not_attempted', observation: null, appliedSettings: {} },
  warnings: [], error: { code: 'FIXTURE_NOT_SENT', stage: 'precondition', retryable: false, retryMode: 'none', sideEffects: 'none', message: 'Fixture not sent' }, pendingContext: null }, null, f.clock()); }
test('async contenders reserve one generation; duplicate identity cannot dispatch twice', async () => {
  const f = fixture(); const results = await Promise.all([f.state.reserve(f.intent), f.state.reserve(f.intent), f.state.reserve({ ...f.intent, requestKey: 'other' })]);
  assert.equal(results.filter(value => value.kind === 'reserved').length, 1);
  const active = await f.state.active(); assert.ok(active);
  const claims = await Promise.all([f.state.claimMutation(active, f.clock()), f.state.claimMutation(active, f.clock())]);
  assert.equal(claims.filter(value => value.changed).length, 1);
  assert.equal((await f.state.resource()).generation, 1);
});
test('in-flight fence pins exact revision; unknown POST retains ownership and prohibits another mutation', async () => {
  const f = fixture(), active = await reserved(f), claim = await f.state.claimMutation(active, f.clock()); assert.ok(claim.active);
  assert.equal(await f.state.mutationCurrent(claim.active), true);
  assert.equal((await f.state.transition(claim.active, ['dispatching'], value => ({ ...value, phase: 'uncertain' }))).changed, false);
  const settled = await f.state.settleMutation(claim.active, false); assert.ok(settled.active);
  assert.equal((await f.state.resource()).uncertain, true); assert.ok((await f.state.resource()).inFlight);
  assert.equal((await f.state.claimMutation(settled.active, f.clock())).changed, false);
  await assert.rejects(f.state.finish(settled.active, failed(f)), /reconciliation/);
  const owner = (await f.state.resource()).owner; assert.ok(owner);
  assert.equal(await f.state.releaseResource(owner, {}), false);
});
test('four finalization write boundaries recover on restart without releasing physical ownership', async () => {
  for (let boundary = 1; boundary <= 4; boundary++) {
    const f = fixture(), active = await reserved(f); f.store.failWrite = f.store.writes + boundary;
    await assert.rejects(f.state.finish(active, failed(f)), /outage/);
    f.store.failWrite = 0;
    const restarted = createOperationState(f.store), current = await restarted.active();
    if (current) await restarted.finish(current, failed(f));
    assert.deepEqual((await restarted.history(active.requestKey))?.result, failed(f));
    assert.equal((await restarted.operation(active.operationId))?.kind, 'terminal');
    assert.equal(await restarted.active(), null); assert.ok((await restarted.resource()).owner);
    assert.equal((await restarted.reserve({ ...f.intent, requestKey: 'deliberate-new-request' })).kind, 'busy');
  }
});
test('a previous step or stale revision cannot claim, settle, change, or finalize the current step', async () => {
  const f = fixture(), state = f.state;
  const setting = (await state.claimMutation(await reserved(f), f.clock())).active;
  assert.ok(setting);
  const verified = (await state.settleMutation(setting, true)).active;
  assert.ok(verified);
  const prepared = (await state.transition(verified, ['verifying'], value => ({ ...value, phase: 'prepared', stepIndex: 1 }))).active;
  assert.ok(prepared);
  assert.equal((await state.claimMutation(setting, f.clock())).changed, false);
  const command = (await state.claimMutation(prepared, f.clock())).active;
  assert.ok(command);
  assert.equal(await state.mutationCurrent(setting), false);
  assert.equal(await state.mutationCurrent(command), true);
  assert.equal((await state.settleMutation(setting, true)).changed, false);
  const settled = (await state.settleMutation(command, true)).active;
  assert.ok(settled);
  const current = (await state.transition(settled, ['verifying'], value => ({ ...value, lastObservation: f.evidence.status }))).active;
  assert.ok(current);
  assert.equal(current.revision, settled.revision + 1);
  const postimage = structuredClone(f.store.data);
  for (const stale of [settled, { ...current, resourceGeneration: current.resourceGeneration + 1 },
    { ...current, stepIndex: current.stepIndex + 1 }, { ...current, phase: 'uncertain' as const }]) {
    assert.equal((await state.transition(stale, ['verifying'], value => ({ ...value, phase: 'prepared' }))).changed, false);
    await assert.rejects(state.finish(stale, failed(f)), /ownership changed|terminal state is invalid/u);
    assert.deepEqual(f.store.data, postimage);
  }
  const final = await state.finish(current, failed(f));
  assert.deepEqual(await state.finish(settled, { ...final, warnings: [{ code: 'STALE', message: 'Stale result' }] }), final);
  assert.equal((await state.resource()).owner?.operationId, current.operationId);
});
test('history created after observation invalidates admission CAS; no mutation retry', async () => {
  const f = fixture(); let entered = false;
  f.store.beforeLookup = async key => {
    if (!entered && key.startsWith('request:')) {
      entered = true; f.store.beforeLookup = undefined;
      const other = createOperationState(f.store); const admission = await other.reserve(f.intent); assert.ok(admission.active);
      await other.finish(admission.active, failed(f));
    }
  };
  assert.equal((await f.state.reserve(f.intent)).kind, 'completed');
  assert.ok(await f.state.history(f.intent.requestKey));
});
test('unknown/corrupt durable versions and conflicting retained history fail closed without writes', async () => {
  for (const raw of [{ version: '1', active: null }, { version: '999' }, { version: '2', active: null, resource: { generation: 1, owner: null, inFlight: null, uncertain: true } }]) {
    const f = fixture(); f.store.data.set('device:jessica-vacuum', raw);
    await assert.rejects(f.state.reserve(f.intent)); assert.equal(f.store.writes, 0); assert.deepEqual(f.store.data.get('device:jessica-vacuum'), raw);
  }
  const f = fixture(), active = await reserved(f); await f.state.finish(active, failed(f));
  await assert.rejects(f.state.finish({ ...active, requestHash: 'conflicting' }, failed(f)), /conflict/);
});
test('release requires exact owner and literal domain predicate, never terminal Run or cached state', async () => {
  const f = fixture(), active = await reserved(f); await f.state.finish(active, failed(f));
  const owner = (await f.state.resource()).owner; assert.ok(owner);
  assert.equal(await f.state.releaseResource(owner, { state: 'docked', run: 'terminal' }), false);
  // @ts-expect-error an async predicate also fails closed if supplied by an untyped caller
  const asynchronous = createOperationState(f.store, { verifyRelease: async () => true });
  assert.equal(await asynchronous.releaseResource(owner, 'fixture-physical-terminal'), false);
  const unavailable = createOperationState(f.store, { verifyRelease() { throw new Error('fixture verifier unavailable'); } });
  await assert.rejects(unavailable.releaseResource(owner, 'fixture-physical-terminal'), /fixture verifier unavailable/);
  assert.deepEqual((await f.state.resource()).owner, owner);
  const fixtureRelease = createOperationState(f.store, { verifyRelease: (_, evidence) => evidence === 'fixture-physical-terminal' });
  assert.equal(await fixtureRelease.releaseResource({ ...owner, generation: owner.generation + 1 }, 'fixture-physical-terminal'), false);
  assert.equal(await fixtureRelease.releaseResource(owner, 'fixture-physical-terminal'), true);
  const next = await fixtureRelease.reserve({ ...f.intent, requestKey: 'next', operationId: 'j4-next' }); assert.equal(next.active?.resourceGeneration, 2);
  assert.equal((await fixtureRelease.claimMutation(active, f.clock())).changed, false);
});
const origin = (): OperationOrigin => ({ binding: { conversationRef: 'conversation-fixture', channel: 'whatsapp', accountId: 'account-fixture',
  kind: 'direct', peerId: 'peer-fixture', threadId: null, requesterId: 'sender-fixture' },
  cutoff: { sessionId: 'session-fixture', generation: 'native-generation-fixture', entryId: 'epoch', effectiveParentId: null } });
test('stopped profile timeout requires launch, one matching cycle, restored values and fresh idle custody', async () => {
  const f = fixture(), registry = loadRegistry(f.registry), { binding } = origin(), inputId = ingressInputId(binding,'message');
  const at = f.clock().getTime(), iso = (seconds:number) => new Date(at + seconds*1000).toISOString();
  const profile = { version:'1' as const, preferences:{lifetime:'temporary' as const,route:'quick' as const,wetness:24},
    fields:[{key:'route' as const,segment:null,value:'quick',previous:'standard',updatedAt:iso(0)},
      {key:'wetness' as const,segment:null,value:24,previous:25,updatedAt:iso(0)}] };
  const intent = {...f.intent,requestEpoch:inputId,plan:{...f.intent.plan,profile,underTestId:'trial'}};
  const {active} = await f.state.reserve(intent,{version:'2',kind:'native-ingress',binding,inputId,messageId:'message',textHash:'a'.repeat(64)});
  assert(active);
  await f.state.claimUnderTest('trial',active.requestKey,active.operationId,f.clock());
  await f.state.transition(active,['prepared'],v=>({...v,phase:'uncertain',stepIndex:2,dispatch:'accepted',dispatchStartedAt:iso(1)}));
  const rows = Array.from(f.store.data,([key,value])=>({key,value}));
  const start = {operation:active.operationId, observedAt:iso(2), snapshot:{...f.evidence,
    status:{...f.evidence.status,state:'cleaning',activeSegments:[f.room.segmentId],observedAt:iso(2),sourceUpdatedAt:iso(2)},
    taskStatus:{state:'room_cleaning',sourceUpdatedAt:iso(2),observedAt:iso(2)},
    profile:{...profile,fields:profile.fields.map(x=>({...x,previous:x.value,updatedAt:iso(1)}))}}};
  const priorHead = at/1000-3600, row = {timestamp:at/1000+1,completed:true,status:'Room cleaning',cleaning_time:'3 min'};
  const history = {entity_id:'sensor.jesica_cleaning_history',state:iso(1),last_updated:iso(181),
    attributes:{'10-17 11:00':{timestamp:priorHead},'10-17 12:00':row}};
  const readiness = {deviceEntity:registry.mapBinding.deviceEntity,observedAt:iso(186),sourceReadAt:iso(185),
    state:'docked',task:0,charging:'charging',hasError:false,pendingTask:false,stationIdle:true};
  const restored = {...f.evidence,profile:{...profile,fields:profile.fields.map((x,i)=>({...x,updatedAt:iso(i ? 184 : 180)}))},
    taskStatus:{state:'completed',sourceUpdatedAt:iso(180),observedAt:iso(186)},map:{...f.evidence.map!,observedAt:iso(186)},
    status:{...f.evidence.status,observedAt:iso(186),sourceUpdatedAt:iso(185)}};
  const failure = {...failed(f),data:{operationId:active.operationId,rooms:[f.room.slug],dispatch:'unknown',outcome:'unknown',
    appliedSettings:{},observation:null,profileChanges:profile.fields.map(({key,value,segment})=>({key,value,segment,status:'verified'}))},
    error:{code:'VERIFICATION_TIMEOUT',message:'Operation needs read-only reconciliation',stage:'verification',retryMode:'reconcile',retryable:true,sideEffects:'possible'}};
  const evidence = {registry,priorHead,history,readiness,start,restored,failure,now:at+187000};
  assert.throws(()=>planStoppedJessicaRelease(rows));
  for (const change of [{priorHead:1},{now:at+300000},{readiness:{...readiness,stationIdle:false}},
    {restored:{...restored,profile}},{restored:{...restored,profile:start.snapshot.profile}},{start:{...start,operation:'other'}},
    {failure:failed(f)}, {history:{...history,attributes:{...history.attributes,'10-17 12:00':{...row,interrupted:true}}}}])
    assert.throws(()=>planStoppedJessicaRelease(rows,undefined,{...evidence,...change}));
  const writes = planStoppedJessicaRelease(rows,undefined,evidence);
  assert.deepEqual(writes.map(x=>x.key),['operation:'+active.operationId,'request:'+active.requestKey,'device:jessica-vacuum']);
  for (const w of writes.slice(0,2)) assert('result' in w.after && w.after.result.status==='failure' && w.after.result.error?.code==='VERIFICATION_TIMEOUT');
  const released = writes[2]!.after;
  assert('resource' in released && !released.resource.owner && released.resource.generation===1 && !released.active && !released.resource.uncertain);
  assert.throws(()=>planStoppedJessicaRelease([...rows,{key:writes[0]!.key,value:writes[0]!.after}],undefined,evidence));
});
test('original operation correlation survives restart, dispatch finalization and authorized resource release', async () => {
  const f = fixture(), input = origin(), admission = await f.state.reserve(f.intent, input); assert.ok(admission.active);
  const binding = await f.state.correlation(f.intent.operationId); assert.ok(binding);
  assert.deepEqual(binding.origin, input); assert.deepEqual(binding.plan, f.intent.plan); assert.equal(binding.owner.generation, 1);
  input.binding.peerId = 'caller-mutation'; assert.deepEqual(await f.state.correlation(f.intent.operationId), binding);
  const restarted = createOperationState(f.store);
  await restarted.finish(admission.active, failed(f));
  assert.equal(await restarted.active(), null); assert.deepEqual(await restarted.correlation(f.intent.operationId), binding);
  assert.equal(await restarted.releaseResource(binding.owner, { state: 'docked', run: 'terminal' }), false);
  const release = createOperationState(f.store, { verifyRelease: () => true }); // Fixture only, never physical evidence.
  assert.equal(await release.releaseResource({ ...binding.owner, generation: 2 }, {}), false);
  assert.equal(await release.releaseResource(binding.owner, {}), true);
  assert.deepEqual(await createOperationState(f.store).correlation(f.intent.operationId), binding);
  await assert.rejects(release.reserve({ ...f.intent, requestKey: 'next', operationId: 'next' }), /origin required/);
  const next = await release.reserve({ ...f.intent, requestKey: 'next', operationId: 'next' }, origin());
  assert.equal(next.active?.resourceGeneration, 2); assert.deepEqual(await release.correlation(f.intent.operationId), binding);
});
test('correlation admission rejects mismatched original input, non-direct route and scope expansion before writes', async () => {
  for (const edit of [
    (value: OperationOrigin) => { assert('cutoff' in value); value.cutoff.entryId = 'foreign'; },
    (value: OperationOrigin) => { value.binding.kind = 'group'; },
    (value: OperationOrigin) => { value.binding.channel = 'other'; },
  ]) {
    const f = fixture(), value = origin(); edit(value);
    await assert.rejects(f.state.reserve(f.intent, value)); assert.equal(f.store.writes, 0);
  }
  for (const plan of [
    { ...fixture().intent.plan, settings: { suction: 'strong' as const } },
    { ...fixture().intent.plan, rooms: [] },
    { ...fixture().intent.plan, requesterSubject: 'foreign' },
    { ...fixture().intent.plan, mapGeneration: null },
  ]) {
    const f = fixture(); await assert.rejects(f.state.reserve({ ...f.intent, plan }, origin())); assert.equal(f.store.writes, 0);
  }
});
test('corrupt correlation, unknown versions and changed active plan fail closed without writes', async () => {
  const mutations = [
    (raw: Record<string, any>) => { raw.version = '999'; },
    (raw: Record<string, any>) => { raw.correlation = null; },
    (raw: Record<string, any>) => { raw.correlation.owner.generation++; },
    (raw: Record<string, any>) => { raw.correlation.origin.cutoff.entryId = 'foreign'; },
    (raw: Record<string, any>) => { raw.active.plan.rooms[0].segmentId++; },
  ];
  for (const mutate of mutations) {
    const f = fixture(), admission = await f.state.reserve(f.intent, origin()); assert.ok(admission.active);
    const raw = structuredClone(f.store.data.get('device:jessica-vacuum')) as Record<string, any>; mutate(raw);
    f.store.data.set('device:jessica-vacuum', raw); const writes = f.store.writes;
    await assert.rejects(f.state.correlation(f.intent.operationId));
    await assert.rejects(f.state.claimMutation(admission.active, f.clock()));
    assert.equal(f.store.writes, writes);
  }
});
test('correlated finalization retains original binding across every write outage; legacy history never acquires an origin', async () => {
  for (let boundary = 1; boundary <= 4; boundary++) {
    const f = fixture(), reserved = await f.state.reserve(f.intent, origin()); assert.ok(reserved.active);
    const binding = await f.state.correlation(f.intent.operationId);
    f.store.failWrite = f.store.writes + boundary; await assert.rejects(f.state.finish(reserved.active, failed(f)), /outage/);
    f.store.failWrite = 0; const restart = createOperationState(f.store), active = await restart.active(); assert.ok(active);
    assert.deepEqual(await restart.correlation(f.intent.operationId), binding);
    await restart.finish(active, failed(f)); assert.deepEqual(await restart.correlation(f.intent.operationId), binding);
  }
  const f = fixture(), active = await reserved(f); await f.state.finish(active, failed(f));
  assert.equal(await f.state.correlation(f.intent.operationId), null);
});

// Explicit maintenance qualification; synthetic idle assertions are not live proof.
function migrationFixture() {
  const f = fixture(), controller = new AbortController();
  let authorized = true, idle = true, calls = 0;
  let beforeCommit: () => void = () => {};
  const authority: LegacyIdleMigrationAuthority = {
    purpose: 'jessica-legacy-idle-v1-to-v2', namespace: 'jessica-operations-v1', key: 'device:jessica-vacuum',
    signal: controller.signal,
    assertCurrent: () => { if (!authorized) throw new Error('operator-revoked'); },
    assertIdleCurrent: () => { if (!idle) throw new Error('idle-stale'); },
  };
  const guarded: NonNullable<AtomicKeyedState<StateRecords>['compareAndSetAuthorized']> = async (key, observed, value, current) => {
    calls++; beforeCommit(); current(); return f.store.compareAndSet(key, observed, value);
  };
  // Class methods are not enumerable: explicitly retain the production port.
  const port = { observe: f.store.observe.bind(f.store), lookup: f.store.lookup.bind(f.store),
    registerIfAbsent: f.store.registerIfAbsent.bind(f.store), compareAndSet: f.store.compareAndSet.bind(f.store),
    compareAndSetAuthorized: guarded };
  f.store.data.set('device:jessica-vacuum', { version: '1', active: null });
  return { f, port, authority, controller, revoke: () => { authorized = false; }, stale: () => { idle = false; },
    before: (fn: () => void) => { beforeCommit = fn; }, calls: () => calls };
}
test('legacy idle migration preserves every other entry, restarts, and admits one normal fenced generation', async () => {
  const m = migrationFixture();
  for (const key of ['request:old', 'operation:old', 'under-test:old']) m.f.store.data.set(key, { retained: key });
  const original = structuredClone(m.f.store.data), legacy = original.get('device:jessica-vacuum');
  await migrateLegacyJessicaIdle(m.port, m.authority);
  assert.equal(m.calls(), 1); assert.equal(m.f.store.writes, 1);
  assert.deepEqual(m.f.store.data.get('device:jessica-vacuum'), { version: '2', active: null,
    resource: { generation: 0, owner: null, inFlight: null, uncertain: false } });
  for (const [key, value] of original) if (key !== 'device:jessica-vacuum') assert.deepEqual(m.f.store.data.get(key), value);
  await assert.rejects(migrateLegacyJessicaIdle(m.port, m.authority), /legacy_idle/); assert.equal(m.calls(), 1);
  // Fixture-only pre-effect restore verifies the checkpoint; never restore over a new reservation/effect.
  m.f.store.data.set('device:jessica-vacuum', structuredClone(legacy));
  await assert.rejects(createOperationState(m.port).active(), /state_invalid/);
  m.f.store.data.set('device:jessica-vacuum', { version: '2', active: null,
    resource: { generation: 0, owner: null, inFlight: null, uncertain: false } });
  const owner = createOperationState(m.port), reservation = await owner.reserve(m.f.intent);
  assert.equal(reservation.kind, 'reserved'); assert.equal(reservation.active?.resourceGeneration, 1);
  assert.equal((await owner.claimMutation(reservation.active!, m.f.clock())).changed, true);
});
test('legacy idle migration rejects nonexact state and unavailable commit guard with zero writes', async () => {
  for (const raw of [undefined, { version: '1', active: {} }, { version: '1', active: null, extra: true },
    { version: '999', active: null }, { version: '2', active: null }]) {
    const m = migrationFixture(); m.f.store.data.set('device:jessica-vacuum', raw);
    await assert.rejects(migrateLegacyJessicaIdle(m.port, m.authority));
    assert.equal(m.f.store.writes, 0); assert.equal(m.calls(), 0);
  }
  const m = migrationFixture(), { compareAndSetAuthorized: _, ...unguarded } = m.port;
  await assert.rejects(migrateLegacyJessicaIdle(unguarded, m.authority), /commit guard/);
  assert.equal(m.f.store.writes, 0);
});
test('legacy idle migration checks exact synchronous authority and idle at commit; conflicts never retry', async () => {
  for (const boundary of ['entry', 'commit'] as const) for (const invalidate of ['revoke', 'stale', 'abort'] as const) {
    const m = migrationFixture(), invalidateNow = () => invalidate === 'abort' ? m.controller.abort() : m[invalidate]();
    if (boundary === 'entry') invalidateNow(); else m.before(invalidateNow);
    await assert.rejects(migrateLegacyJessicaIdle(m.port, m.authority)); assert.equal(m.f.store.writes, 0);
  }
  for (const edit of [
    (a: LegacyIdleMigrationAuthority) => ({ ...a, purpose: 'foreign' }),
    (a: LegacyIdleMigrationAuthority) => ({ ...a, namespace: 'foreign' }),
    (a: LegacyIdleMigrationAuthority) => ({ ...a, key: 'foreign' }),
    (a: LegacyIdleMigrationAuthority) => ({ ...a, assertCurrent: () => false }),
    (a: LegacyIdleMigrationAuthority) => ({ ...a, assertIdleCurrent: () => false }),
    (a: LegacyIdleMigrationAuthority) => ({ ...a, assertIdleCurrent: async () => true }),
  ]) {
    const m = migrationFixture(); await assert.rejects(migrateLegacyJessicaIdle(m.port, edit(m.authority) as LegacyIdleMigrationAuthority));
    assert.equal(m.f.store.writes, 0);
  }
  const m = migrationFixture(); let attempts = 0;
  m.port.compareAndSetAuthorized = async () => { attempts++; return 'conflict'; };
  await assert.rejects(migrateLegacyJessicaIdle(m.port, m.authority), /reconcile without retry/);
  assert.equal(m.f.store.writes, 0); assert.equal(attempts, 1);
});
