import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/domain-state.js';
import { createJessicaExecutor } from '../../../../../agents/jessica-vacuum/lib/executor.js';
import { createJessicaReader } from '../../../../../agents/jessica-vacuum/lib/read-service.js';
import { createOperationState } from '../../../../../agents/jessica-vacuum/lib/operation-state.js';
import type { JessicaDevice, DeviceStep } from '../../../../../agents/jessica-vacuum/lib/ports.js';
function executorFixture({ ack = true, effect = true, mismatch = false, afterMarker = false, afterPost = false, afterAck = false } = {}) {
  const f = fixture(), trace: DeviceStep[] = [];
  const driver: JessicaDevice = { async read() { const result = structuredClone(f.evidence); result.status.observedAt = f.clock().toISOString(); if (result.map) result.map.observedAt = f.clock().toISOString(); return result; },
    async dispatch(step, guard) {
      await guard.assertMutationCurrent(); guard.assertCurrent(); guard.signal.throwIfAborted();
      trace.push(step); f.tick();
      if (effect && step.kind === 'command') {
        const at = f.clock().toISOString(); f.evidence.status = { observedAt: at, sourceUpdatedAt: at, state: 'cleaning', activeSegments: [mismatch ? 999 : f.room.segmentId], currentSegment: null };
        f.evidence.taskStatus = { observedAt: at, sourceUpdatedAt: at, state: 'room_cleaning' };
        f.evidence.taskDevice = { value: 3, sourceReadAt: at };
      }
      return { accepted: ack };
    } };
  const deps = { registryConfig: f.registry, policyConfig: f.policy, store: f.store, driver, clock: f.clock,
    wait: async () => {}, pollCounts: { clean: 1 }, hooks: { afterDispatchMarker() { if (afterMarker) throw new Error('fixture crash'); },
      afterPost() { if (afterPost) throw new Error('fixture crash'); }, afterAcceptedState() { if (afterAck) throw new Error('fixture crash'); } } };
  const executor = createJessicaExecutor(deps), context = { identity: f.identity, requestEpoch: 'native-fixture-epoch', authority: f.authority };
  return { ...f, trace, driver, executor, context, restart: () => createJessicaExecutor(deps) };
}
test('a revoked completion grant at the final device fence prevents POST and retains the marked owner', async () => {
  const f = executorFixture();
  let current = true, posts = 0;
  const executor = createJessicaExecutor({ registryConfig: f.registry, policyConfig: f.policy, store: f.store,
    clock: f.clock, pollCounts: { clean: 1 }, assertStartCurrent() { if (!current) throw new Error('revoked'); },
    driver: { read: f.driver.read, async dispatch(_step, guard) {
      await guard.assertMutationCurrent();
      current = false;
      guard.assertCurrent();
      posts++;
      return { accepted: true };
    } } });
  const result = await executor.execute(f.request, f.context);
  assert.equal(current, false); assert.equal(posts, 0);
  assert.equal(result.error?.sideEffects, 'possible');
  assert.ok((await executor.state.resource()).owner);
});

test('fresh correlated room start preserves identity hashes, result facts and one effect across duplicate/restart', async () => {
  const f = executorFixture(), result = await f.executor.execute(f.request, f.context);
  assert.equal(result.status, 'success'); assert.equal(result.verified, true); assert.equal(f.trace.length, 1);
  assert.ok(result.data && 'operationId' in result.data); assert.match(result.data.operationId, /^j4-[a-f0-9]{32}$/u);
  assert.deepEqual(await f.restart().execute(f.request, f.context), result); assert.equal(f.trace.length, 1);
  const resource = await f.executor.state.resource(); assert.ok(resource.owner); assert.equal(resource.inFlight, null);
  const next = await f.executor.execute(f.request, { ...f.context, requestEpoch: 'deliberate-next' });
  assert.equal(next.error?.code, 'RESOURCE_BUSY'); assert.equal(f.trace.length, 1);
});
test('trusted original input is retained before dispatch; verified start is never physical completion or release', async () => {
  const f = executorFixture();
  const origin = { binding: { conversationRef: 'fixture-conversation', channel: 'whatsapp', accountId: 'fixture-account',
    kind: 'direct' as const, peerId: 'fixture-peer', threadId: null, requesterId: 'fixture-sender' },
    cutoff: { sessionId: 'fixture-session', generation: 'fixture-native-generation', entryId: f.context.requestEpoch, effectiveParentId: null } };
  const context = { ...f.context, origin }, dispatch = f.driver.dispatch;
  let beforeDispatch: unknown;
  f.driver.dispatch = async (step, guard) => {
    const active = await f.executor.state.active(); assert.ok(active);
    beforeDispatch = await f.executor.state.correlation(active.operationId); assert.ok(beforeDispatch);
    return dispatch(step, guard);
  };
  const result = await f.executor.execute(f.request, context);
  assert.equal(result.status, 'success'); assert.ok(result.data && 'outcome' in result.data); assert.equal(result.data.outcome, 'started');
  assert.ok('operationId' in result.data && 'rooms' in result.data);
  const retained = await f.restart().state.correlation(result.data.operationId); assert.ok(retained);
  assert.deepEqual(retained, beforeDispatch); assert.deepEqual(retained.origin, origin);
  assert.deepEqual(retained.plan.rooms.map(room => room.slug), result.data.rooms);
  assert.equal(retained.owner.requestEpoch, f.context.requestEpoch); assert.equal(retained.owner.requesterId, f.identity.senderId);
  assert.deepEqual((await f.executor.state.resource()).owner, retained.owner); assert.equal(f.trace.length, 1);
  assert.equal(await f.executor.state.releaseResource(retained.owner, { state: 'completed' }), false);
  assert.deepEqual(await f.restart().execute(f.request, context), result); assert.equal(f.trace.length, 1);
  const conflict = await f.restart().execute(f.request, { ...context, origin: { ...origin, binding: { ...origin.binding, peerId: 'foreign' } } });
  assert.equal(conflict.error?.code, 'EPOCH_CONFLICT'); assert.equal(f.trace.length, 1);
  const mismatched = executorFixture();
  const invalid = await mismatched.executor.execute(mismatched.request, { ...mismatched.context,
    origin: { ...origin, cutoff: { ...origin.cutoff, entryId: 'foreign' } } });
  assert.equal(invalid.error?.code, 'ORIGIN_UNTRUSTED'); assert.equal(mismatched.trace.length, 0); assert.equal(mismatched.store.writes, 0);
});
test('same epoch with different deliberate input rejects without new effect', async () => {
  const f = executorFixture(); await f.executor.execute(f.request, f.context);
  const result = await f.executor.execute({ operation: 'pause' }, f.context);
  assert.equal(result.error?.code, 'EPOCH_CONFLICT'); assert.equal(f.trace.length, 1);
});
test('operation status discloses the verified start only for its exact indexed reference', async () => {
  const f = executorFixture();
  const started = await f.executor.execute(f.request, f.context);
  assert(started.data && 'operationId' in started.data);
  const operationId = started.data.operationId;
  const capability = f.registry.capabilities.find(item => item.name === 'read_operation_status');
  assert.ok(capability);
  capability.support = 'reported';
  let haReads = 0;
  const unexpectedRead = async (): Promise<never> => { haReads++; throw new Error('unexpected HA read'); };
  const read = createJessicaReader({ registryConfig: f.registry, policyConfig: f.policy,
    source: { readState: unexpectedRead, readSensors: unexpectedRead }, operationState: f.restart().state, clock: f.clock });
  const status = (id: string) => read({ operation: 'operation_status', operationId: id }, f.identity, f.authority);
  const found = await status(operationId);
  assert.ok(found.data && 'kind' in found.data && found.data.kind === 'operation_status');
  assert.equal(found.data.outcome, 'started');
  assert.equal(found.data.dispatch, 'accepted');
  assert.equal(found.data.observation?.state, 'cleaning');
  assert.equal((await status('other')).error?.code, 'OPERATION_NOT_FOUND');
  f.store.data.set(`operation:${operationId}`, { version: '1', operationId, result: {
    ...started, data: { ...started.data, operationId: 'foreign-operation' } } });
  assert.equal((await status(operationId)).error?.code, 'READ_UNAVAILABLE');
  assert.equal(haReads, 0);
  assert.equal(f.trace.length, 1);
});
test('reservation races never adopt another epoch with identical request and plan; same-epoch duplicate remains idempotent', async () => {
  for (const sameEpoch of [false, true]) {
    const f = executorFixture(), callerEpoch = 'epoch-B', ownerEpoch = sameEpoch ? callerEpoch : 'epoch-A';
    const deps = { registryConfig: f.registry, policyConfig: f.policy, store: f.store, clock: f.clock, pollCounts: { clean: 1 }, wait: async () => {} };
    const competitor = createJessicaExecutor({ ...deps, driver: f.driver, hooks: { afterIntent() { throw new Error('pause competing invocation before dispatch'); } } });
    let entered = false;
    const caller = createJessicaExecutor({ ...deps, driver: { ...f.driver, async read(authority) {
      if (!entered) {
        entered = true;
        await competitor.execute(f.request, { ...f.context, requestEpoch: ownerEpoch });
        assert.equal((await competitor.state.active())?.requestEpoch, ownerEpoch); assert.equal(f.trace.length, 0);
      }
      return f.driver.read(authority);
    } } });
    const result = await caller.execute(f.request, { ...f.context, requestEpoch: callerEpoch });
    assert.equal((await caller.state.resource()).owner?.requestEpoch, ownerEpoch);
    if (sameEpoch) {
      assert.equal(result.status, 'success'); assert.equal(f.trace.length, 1);
      const replay = await caller.execute(f.request, { ...f.context, requestEpoch: callerEpoch });
      assert.deepEqual(replay, result); assert.equal(f.trace.length, 1);
    } else {
      assert.equal(result.status, 'failure'); assert.equal(result.error?.code, 'CONFLICT_UNRESOLVED'); assert.equal(f.trace.length, 0);
      assert.equal((await caller.state.active())?.requestEpoch, ownerEpoch); assert.equal((await caller.state.active())?.phase, 'prepared');
      assert.equal([...f.store.data.keys()].filter(key => key.startsWith('request:')).length, 0);
    }
  }
});
test('revocation during history/pending state reads redacts results, retains effects and never replays', async () => {
  for (const settled of [true, false]) for (const method of ['execute', 'reconcile'] as const) for (const invalidate of ['retire', 'abort'] as const) {
    const f = executorFixture({ ack: settled });
    await f.executor.execute(f.request, f.context);
    const records = structuredClone(f.store.data), count = f.trace.length;
    f.store.beforeLookup = async key => { if (key.startsWith('request:')) { if (invalidate === 'retire') f.retire(); else f.abort.abort(); } };
    const result = await f.executor[method](f.request, f.context);
    assert.equal(result.status, 'failure'); assert.equal(result.verified, false); assert.equal(result.data, null);
    assert.equal(result.error?.code, 'INVOCATION_NOT_CURRENT'); assert.equal(result.error?.sideEffects, 'possible');
    assert.equal(result.error?.retryMode, 'reconcile'); assert.deepEqual(f.store.data, records); assert.equal(f.trace.length, count);
  }
});
test('revocation during terminal writes cannot disclose success or erase durable effects', async () => {
  const f = executorFixture(), register = f.store.registerIfAbsent.bind(f.store);
  f.store.registerIfAbsent = async (key, value) => { const written = await register(key, value); if (key.startsWith('operation:')) f.retire(); return written; };
  const result = await f.executor.execute(f.request, f.context);
  assert.equal(result.status, 'failure'); assert.equal(result.data, null); assert.equal(result.error?.code, 'INVOCATION_NOT_CURRENT');
  assert.equal(result.error?.sideEffects, 'possible'); assert.equal(result.error?.retryMode, 'reconcile'); assert.equal(f.trace.length, 1);
  assert.ok([...f.store.data.keys()].some(key => key.startsWith('operation:'))); assert.equal((await f.executor.state.active())?.phase, 'terminal');
  assert.ok((await f.executor.state.resource()).owner);
  const recovered = await f.restart().reconcile(f.request, { ...f.context, authority: { signal: new AbortController().signal, assertCurrent() {} } });
  assert.equal(recovered.status, 'success'); assert.equal(f.trace.length, 1); assert.ok([...f.store.data.keys()].some(key => key.startsWith('request:')));
});
test('ACK is not success; timeout/mismatched target/unknown POST remain blocked across read-only reconciliation', async () => {
  for (const options of [{ effect: false }, { mismatch: true }, { ack: false }]) {
    const f = executorFixture(options), result = await f.executor.execute(f.request, f.context);
    assert.equal(result.status, 'failure'); assert.equal(result.verified, false); assert.equal(result.error?.sideEffects, 'possible'); assert.equal(result.error?.retryMode, 'reconcile');
    await f.restart().execute(f.request, f.context); await f.restart().reconcile(f.request, f.context); assert.equal(f.trace.length, 1);
    assert.ok((await f.executor.state.resource()).owner);
  }
});
test('crash at marker or after POST retains barrier and cannot replay an uncertain command', async () => {
  for (const options of [{ afterMarker: true }, { afterPost: true }]) {
    const f = executorFixture(options), result = await f.executor.execute(f.request, f.context);
    assert.equal(result.status, 'failure'); assert.equal(result.error?.sideEffects, 'possible');
    const count = f.trace.length; await f.restart().execute(f.request, f.context); await f.restart().reconcile(f.request, f.context);
    assert.equal(f.trace.length, count); assert.ok((await f.executor.state.resource()).inFlight);
  }
});
test('state capacity/outage prevents dispatch and preserves recovery evidence', async () => {
  const f = executorFixture(); f.store.failWrite = 1;
  const result = await f.executor.execute(f.request, f.context); assert.equal(result.status, 'failure'); assert.equal(f.trace.length, 0);
  assert.equal(f.store.data.size, 0);
});
test('a verified stop or resume capability alone cannot authorize an unverifiable physical transition', async () => {
  for (const operation of ['stop', 'resume'] as const) {
    const f = executorFixture(), now = f.clock().toISOString();
    const cap = f.registry.capabilities.find(item => item.name === operation);
    assert.ok(cap);
    Object.assign(cap, { support: 'verified', observedAt: now, provenance: 'synthetic control fixture' });
    f.evidence.status = { observedAt: now, sourceUpdatedAt: now, state: operation === 'stop' ? 'cleaning' : 'paused',
      activeSegments: [f.room.segmentId], currentSegment: f.room.segmentId };
    f.evidence.taskId = 'fixture-task';
    const result = await f.restart().execute({ operation }, f.context);
    assert.equal(result.error?.code, 'VERIFICATION_UNAVAILABLE');
    assert.equal(f.trace.length, 0);
    assert.equal(f.store.writes, 0);
  }
});
test('restart after a recorded dispatch acknowledgment reconciles the original start without sending it again', async () => {
  const f = executorFixture({ afterAck: true });
  const interrupted = await f.executor.execute(f.request, f.context);
  assert.equal(interrupted.status, 'failure');
  const pending = await f.executor.state.active();
  assert.equal(pending?.phase, 'verifying');
  assert.equal(pending?.dispatch, 'accepted');
  const recovered = f.restart(), result = await recovered.reconcile(f.request, f.context);
  assert.equal(result.status, 'success');
  assert.ok(result.data && 'outcome' in result.data);
  assert.equal(result.data.outcome, 'started');
  assert.equal(await recovered.state.active(), null);
  assert.deepEqual(await recovered.execute(f.request, f.context), result);
  assert.equal(f.trace.length, 1);
});
test('retired or aborted invocation never dispatches; revocation across read await is checked', async () => {
  for (const invalidate of ['retire', 'abort'] as const) {
    const f = executorFixture(); if (invalidate === 'retire') f.retire(); else f.abort.abort();
    assert.equal((await f.executor.execute(f.request, f.context)).status, 'failure'); assert.equal(f.trace.length, 0);
  }
  const f = executorFixture(); let posts = 0;
  const executor = createJessicaExecutor({ registryConfig: f.registry, policyConfig: f.policy, store: f.store, clock: f.clock,
    driver: { async read() { f.retire(); return f.evidence; }, async dispatch() { posts++; return { accepted: true }; } } });
  assert.equal((await executor.execute(f.request, f.context)).status, 'failure'); assert.equal(posts, 0);
});
function suctionFixture() {
  const f = fixture(); const at = f.clock().toISOString(), trace: DeviceStep[] = [];
  f.evidence.settingsReadAt = at;
  f.evidence.settings = { suction: 'standard' }; f.evidence.deviceSuction = 'standard';
  f.evidence.options = { observedAt: at, suction: ['standard', 'strong'] }; f.evidence.settingSources = { suction: { observedAt: at, sourceUpdatedAt: at } };
  const request = { operation: 'clean', target: { kind: 'rooms', rooms: ['guest_bathroom'] }, settings: { suction: 'strong' } };
  const room = f.registry.rooms.find(item => item.slug === 'guest_bathroom'); assert.ok(room);
  const driver: JessicaDevice = { async read() { const evidence = structuredClone(f.evidence); evidence.status.observedAt = f.clock().toISOString(); return evidence; },
      async dispatch(step, guard) {
        await guard.assertMutationCurrent(); trace.push(step); f.tick(); const now = f.clock().toISOString();
        f.evidence.settingsReadAt = now;
        if (step.kind === 'setting' && step.name === 'suction') {
          f.evidence.settings = { suction: step.value }; f.evidence.deviceSuction = step.value;
          f.evidence.settingSources = { suction: { observedAt: now, sourceUpdatedAt: now } };
        } else if (step.kind === 'command') {
          f.evidence.status = { observedAt: now, sourceUpdatedAt: now, state: 'cleaning', activeSegments: [room.segmentId], currentSegment: room.segmentId };
          f.evidence.taskStatus = { observedAt: now, sourceUpdatedAt: now, state: 'room_cleaning' };
          f.evidence.taskDevice = { value: 3, sourceReadAt: now };
        }
        return { accepted: true };
      } };
  const executor = createJessicaExecutor({ registryConfig: f.registry, policyConfig: f.policy, store: f.store, clock: f.clock,
    pollCounts: { clean: 1, setting: 1 }, driver });
  return { ...f, trace, driver, executor, request, context: { identity: f.identity, requestEpoch: 'suction-fixture', authority: f.authority } };
}
test('verified suction then room start requires separate read-back and retains applied settings', async () => {
  const { executor, request, context, trace } = suctionFixture();
  const result = await executor.execute(request, context);
  assert.equal(result.status, 'success'); assert.deepEqual(trace.map(step => step.kind), ['setting', 'command']);
  assert.ok(result.data && 'appliedSettings' in result.data); assert.equal(result.data.appliedSettings.suction, 'strong');
});
test('already-set suction skips the selector write; stale selector or conflicting device evidence cannot verify success', async () => {
  for (const mode of ['already-set', 'stale-selector', 'wrong-device'] as const) {
    const f = suctionFixture();
    if (mode === 'already-set') {
      f.evidence.settings = { suction: 'strong' };
      f.evidence.deviceSuction = 'strong';
    } else {
      const dispatch = f.driver.dispatch;
      const old = structuredClone(f.evidence.settingSources);
      assert.ok(old);
      f.driver.dispatch = async (step, guard) => {
        const result = await dispatch(step, guard);
        if (mode === 'stale-selector') f.evidence.settingSources = old;
        else f.evidence.deviceSuction = 'standard';
        return result;
      };
    }
    const result = await f.executor.execute(f.request, f.context);
    assert.equal(result.status, mode === 'already-set' ? 'success' : 'failure');
    const expectedSteps = mode === 'already-set' ? ['command'] : ['setting'];
    assert.deepEqual(f.trace.map(step => step.kind), expectedSteps);
    if (mode === 'wrong-device') {
      assert.equal(result.error?.code, 'VERIFICATION_TIMEOUT');
      assert.equal((await f.executor.state.active())?.phase, 'uncertain');
    }
    if (mode === 'already-set') {
      assert.ok(result.data && 'appliedSettings' in result.data);
      assert.deepEqual(result.data.appliedSettings, { suction: 'strong' });
    }
  }
});
test('pre-dispatch failures retain a verified setting and ownership without a cleaning command', async () => {
  for (const failure of ['read', 'map', 'precondition', 'device', 'storage'] as const) {
    const f = suctionFixture(), read = f.driver.read;
    const lookup = f.store.lookup.bind(f.store);
    let sawSetting = false;
    f.driver.read = async authority => {
      const result = await read(authority);
      if (f.trace.length === 1 && sawSetting) {
        if (failure === 'storage') f.store.lookup = async () => { throw new Error('fixture storage unavailable'); };
        if (failure === 'read' || failure === 'storage') throw new Error('fixture observation unavailable');
        if (failure === 'map') { assert.ok(result.map); result.map.mapId++; }
        else if (failure === 'device') result.deviceSuction = 'standard';
        else result.status.state = 'paused';
      }
      sawSetting = f.trace.length === 1;
      return result;
    };
    const result = await f.executor.execute(f.request, f.context);
    assert.equal(result.status, 'failure', failure);
    assert.ok(result.data && 'appliedSettings' in result.data);
    assert.deepEqual(result.data.appliedSettings, { suction: 'strong' });
    assert.equal(result.data.outcome, 'unknown');
    assert.equal(result.data.dispatch, 'unknown');
    assert.equal(result.error?.sideEffects, 'observed');
    f.store.lookup = lookup;
    assert.equal((await f.executor.state.resource()).owner?.operationId, result.data.operationId);
    if (failure === 'map' || failure === 'precondition' || failure === 'device') {
      assert.equal(result.error?.code, failure === 'map' ? 'MAP_CHANGED' : 'PRECONDITION_CHANGED');
      assert.deepEqual(await f.executor.reconcile(f.request, f.context), result);
      assert.deepEqual(await f.executor.execute(f.request, f.context), result);
    }
    assert.deepEqual(f.trace.map(step => step.kind), ['setting']);
  }
});
test('observing an unacknowledged cleaning command cannot steal settlement or send again', { timeout: 5000 }, async t => {
  const f = suctionFixture();
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  t.after(() => resume.resolve());
  const dispatch = f.driver.dispatch;
  f.driver.dispatch = async (step, guard) => {
    const response = await dispatch(step, guard);
    if (step.kind === 'command') { entered.resolve(); await resume.promise; }
    return response;
  };
  const executing = f.executor.execute(f.request, f.context);
  await entered.promise;
  try {
    const before = await f.executor.state.active(), resource = await f.executor.state.resource();
    assert.equal(before?.dispatch, 'unknown');
    assert.ok(resource.inFlight);
    for (const method of ['execute', 'reconcile'] as const) {
      const pending = await f.executor[method](f.request, f.context);
      assert.equal(pending.status, 'failure');
      assert.deepEqual(await f.executor.state.active(), before);
      assert.deepEqual((await f.executor.state.resource()).inFlight, resource.inFlight);
    }
  } finally { resume.resolve(); }
  const started = await executing;
  assert.equal(started.status, 'success');
  assert.deepEqual(await f.executor.reconcile(f.request, f.context), started);
  assert.deepEqual(f.trace.map(step => step.kind), ['setting', 'command']);
});
test('storage loss between verified suction readback and persistence preserves observed effects during execution and recovery', async () => {
  for (const method of ['execute', 'reconcile'] as const) {
    const f = suctionFixture(), read = f.driver.read;
    if (method === 'reconcile') {
      const interrupted = createJessicaExecutor({ registryConfig: f.registry, policyConfig: f.policy, store: f.store, clock: f.clock,
        driver: f.driver, hooks: { afterAcceptedState() { throw new Error('fixture interrupted after setting acknowledgment'); } } });
      await interrupted.execute(f.request, f.context);
      assert.equal((await f.executor.state.active())?.phase, 'verifying');
    }
    let preimage: Map<string, unknown> | undefined;
    const unavailable = async (): Promise<never> => { throw new Error('fixture storage unavailable'); };
    const lookup = f.store.lookup.bind(f.store);
    f.driver.read = async authority => {
      const evidence = await read(authority);
      if (f.trace.length === 1) {
        preimage = structuredClone(f.store.data);
        f.store.observe = unavailable;
        f.store.lookup = unavailable;
        f.store.compareAndSet = unavailable;
        f.store.registerIfAbsent = unavailable;
      }
      return evidence;
    };
    const result = await f.executor[method](f.request, f.context);
    assert.equal(result.error?.code, 'RESOURCE_STATE_UNAVAILABLE');
    assert.equal(result.error?.sideEffects, 'observed');
    assert.equal(result.error?.retryMode, 'reconcile');
    assert.ok(result.data && 'appliedSettings' in result.data);
    assert.deepEqual(result.data.appliedSettings, { suction: 'strong' });
    assert.equal(result.data.outcome, 'unknown');
    assert.deepEqual(f.trace.map(step => step.kind), ['setting']);
    assert.ok(preimage);
    assert.deepEqual(f.store.data, preimage);
    f.store.lookup = lookup;
    assert.deepEqual((await f.executor.state.active())?.appliedSettings, {});
    assert.equal((await f.executor.state.resource()).owner?.operationId, result.data.operationId);
  }
});
test('a delayed suction observation cannot overwrite an accepted cleaning step or its final result', { timeout: 5000 }, async t => {
  function barrier() {
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    t.after(() => resume.resolve());
    return { entered: entered.promise, resume: resume.resolve, async wait() { entered.resolve(); await resume.promise; } };
  }
  for (const afterFinal of [false, true]) {
    const f = suctionFixture(), read = f.driver.read;
    const setting = barrier(), delayed = barrier(), command = barrier();
    const reconciler = createJessicaExecutor({ registryConfig: f.registry, policyConfig: f.policy, store: f.store, clock: f.clock,
      driver: { async read(authority) { const captured = await read(authority); await delayed.wait(); return captured; },
        async dispatch() { return assert.fail('Read-only reconciliation tried to dispatch'); } } });
    f.driver.read = async authority => {
      const captured = await read(authority);
      if (f.trace.length === 1) await setting.wait();
      if (f.trace.length === 2) await command.wait();
      return captured;
    };
    const execution = f.executor.execute(f.request, f.context);
    await setting.entered;
    const reconciliation = reconciler.reconcile(f.request, f.context);
    await delayed.entered;
    setting.resume();
    await command.entered;
    try {
      const accepted = await f.executor.state.active();
      assert.equal(accepted?.stepIndex, 1);
      assert.equal(accepted?.dispatch, 'accepted');
      if (afterFinal) { command.resume(); await execution; }
      delayed.resume();
      const observed = await reconciliation;
      if (afterFinal) assert.deepEqual(observed, await execution);
      else {
        assert.equal(observed.error?.code, 'OPERATION_PENDING');
        assert.equal(observed.error?.sideEffects, 'observed');
        assert.deepEqual(await f.executor.state.active(), accepted);
      }
    } finally { delayed.resume(); command.resume(); }
    const result = await execution;
    assert.equal(result.status, 'success');
    assert.deepEqual(await f.executor.reconcile(f.request, f.context), result);
    assert.deepEqual(f.trace.map(step => step.kind), ['setting', 'command']);
  }
});
test('a delayed history miss cannot reacquire custody or replace a later generation', { timeout: 5000 }, async t => {
  for (const method of ['execute', 'reconcile'] as const) {
    const f = executorFixture(), idle = structuredClone(f.evidence);
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    t.after(() => resume.resolve());
    const lookup = f.store.lookup.bind(f.store);
    let held = false;
    f.store.lookup = async key => {
      const value = await lookup(key);
      if (!held && key.startsWith('request:')) { held = true; entered.resolve(); await resume.promise; }
      return value;
    };
    const stale = f.executor[method](f.request, f.context);
    await entered.promise;
    try {
      const first = await f.restart().execute(f.request, f.context);
      assert.equal(first.status, 'success');
      const state = createOperationState(f.store, { verifyRelease: (_, proof) => proof === 'fixture-release' });
      const owner = (await state.resource()).owner; assert.ok(owner);
      assert.equal(await state.releaseResource(owner, 'fixture-release'), true);
      Object.assign(f.evidence, idle);
      const second = await f.restart().execute(f.request, { ...f.context, requestEpoch: 'next-request' });
      assert.equal(second.status, 'success');
      const secondOwner = (await state.resource()).owner;
      assert.equal(secondOwner?.generation, owner.generation + 1);
      resume.resolve();
      assert.deepEqual(await stale, first);
      assert.deepEqual((await state.resource()).owner, secondOwner);
      assert.equal(f.trace.length, 2);
    } finally { resume.resolve(); }
  }
});

test('completion witness retains exact canonical operation history without reexecution', async () => {
  const f = executorFixture();
  const { result, assertCompletion } = await f.executor.executeWithCompletion(f.request, f.context);
  assert.equal(result.status, 'success'); assert.equal(f.trace.length, 1);
  assertCompletion(f.request, structuredClone(result));
  assert.throws(() => assertCompletion({ operation: 'dock' }, result), /evidence_unavailable/);
  assert.throws(() => assertCompletion(f.request, { ...result, data: { operationId: 'foreign' } }), /evidence_unavailable/);
  assert.equal(f.trace.length, 1);
  const pending = executorFixture({ ack: false, effect: false });
  const unknown = await pending.executor.executeWithCompletion(pending.request, pending.context);
  assert.notEqual(unknown.result.status, 'success');
  unknown.assertCompletion(pending.request, unknown.result); assert.equal(pending.trace.length, 1);
});
