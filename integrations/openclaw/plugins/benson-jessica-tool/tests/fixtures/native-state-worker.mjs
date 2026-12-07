// Disposable TS01 native fixture. Missing public factory declarations are not shimmed.
import assert from 'node:assert/strict';
import { createPluginStateKeyedStore, createPluginStateSyncKeyedStore } from 'openclaw/plugin-sdk/plugin-state-store-runtime';
import legacyRows from './legacy-native-rows.json' with { type: 'json' };
import { createNativeJessicaState } from '../../../../../../output/typescript/integrations/openclaw/plugins/benson-jessica-tool/src/state.js';
import { createOperationState, migrateLegacyJessicaIdle } from '../../../../../../output/typescript/agents/jessica-vacuum/lib/operation-state.js';
import { validateResult } from '../../../../../../output/typescript/agents/jessica-vacuum/lib/results.js';
import { fixture as domainFixture } from '../../../../../../output/typescript/integrations/openclaw/plugins/benson-jessica-tool/tests/fixtures/domain-state.js';

assert.ok(process.env.OPENCLAW_STATE_DIR?.startsWith('/tmp/benson-ts01-state-'));
const plugin = 'benson-jessica-tool';
// The original sync writer used this namespace. Keep the reader/writer compatibility check independent.
const options = { namespace: 'jessica-operations-v1', maxEntries: 10_000, overflowPolicy: 'reject-new', env: process.env };
const sync = createPluginStateSyncKeyedStore(plugin, options);
const store = createPluginStateKeyedStore(plugin, options);
let invocationActive = true, pluginActive = true;
const abort = new AbortController();
const authority = { signal: abort.signal, assertCurrent() {
  if (!invocationActive) throw new Error('fixture-invocation-revoked');
} };
const nativeState = { openKeyedStore: opts => createPluginStateKeyedStore(plugin,
  { ...opts, env: process.env }, () => { if (!pluginActive) throw new Error('fixture-plugin-stopped'); }) };
const adapter = createNativeJessicaState(nativeState, authority);
const observations = new Map();
const candidate = () => createOperationState(adapter);
const domain = domainFixture();
const candidateIntent = domain.intent;
const candidateResult = validateResult({ schemaVersion: '1', domain: 'jessica-vacuum', operation: 'clean', status: 'failure', verified: false,
  data: { operationId: candidateIntent.operationId, rooms: candidateIntent.plan.rooms.map(room => room.slug), outcome: 'not_sent',
    dispatch: 'not_attempted', observation: null, appliedSettings: {} }, warnings: [], pendingContext: null,
  error: { code: 'FIXTURE_NOT_SENT', stage: 'precondition', retryable: false, retryMode: 'none', sideEffects: 'none', message: 'Fixture not sent' } },
null, new Date('2026-10-17T12:00:00Z'));
for (const method of ['observe', 'compareAndApply', 'registerIfAbsent', 'withCurrent']) {
  assert.equal(typeof store[method], 'function', `missing public state primitive ${method}`);
}
const DEVICE = 'device:jessica-vacuum';
const startedAt = domain.clock().toISOString();
const started = validateResult({ schemaVersion: '1', domain: 'jessica-vacuum', operation: 'clean', status: 'success', verified: true,
  data: { operationId: candidateIntent.operationId, rooms: [domain.room.slug], outcome: 'started', dispatch: 'accepted',
    observation: { observedAt: startedAt, sourceUpdatedAt: startedAt, state: 'cleaning', activeSegments: [domain.room.segmentId],
      currentSegment: domain.room.segmentId, taskStatus: { state: 'room_cleaning', sourceUpdatedAt: startedAt } }, appliedSettings: {} },
  warnings: [], error: null, pendingContext: null }, candidateIntent.plan, domain.clock());

async function execute(command) {
  switch (command.action) {
    case 'legacyIdleMigration': {
      let idle = true, refused = 0, attempts = 0;
      const migrationAuthority = { ...authority, purpose: 'jessica-legacy-idle-v1-to-v2',
        namespace: options.namespace, key: DEVICE, assertIdleCurrent() {
          if (!idle) { refused++; throw new Error('fixture-idle-revoked-at-native-admission'); }
        } };
      const fenced = createNativeJessicaState({ openKeyedStore(opts) {
        const native = nativeState.openKeyedStore(opts);
        return new Proxy(native, { get(target, key) {
          if (key !== 'withCurrent') { const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value; }
          return grant => {
            const action = target.withCurrent(grant);
            return new Proxy(action, { get(bound, method) {
              if (method !== 'compareAndApply') { const value = Reflect.get(bound, method); return typeof value === 'function' ? value.bind(bound) : value; }
              return (...args) => {
                attempts++;
                const pending = bound.compareAndApply(...args);
                if (command.revoke) idle = false;
                return pending;
              };
            } });
          };
        } });
      } }, authority);
      if (command.revoke) {
        await assert.rejects(migrateLegacyJessicaIdle(fenced, migrationAuthority));
        assert.ok(refused > 0, 'native admission invokes complete idle guard');
        assert.deepEqual(await store.lookup(DEVICE), { version: '1', active: null });
      } else {
        await migrateLegacyJessicaIdle(fenced, migrationAuthority);
        assert.equal((await candidate().resource()).generation, 0);
      }
      assert.equal(attempts, 1);
      return { attempts, refused, value: await store.lookup(DEVICE) };
    }
    case 'adapterLookup': return adapter.lookup(command.key);
    case 'adapterObserve': {
      const observed = await adapter.observe(command.key);
      observations.set(command.id, observed);
      return observed.value;
    }
    case 'adapterCas': {
      const observed = observations.get(command.id);
      if (!observed) throw new Error('fixture-observation-unavailable');
      return adapter.compareAndSet(command.key, observed, command.value);
    }
    case 'adapterClaim': return adapter.registerIfAbsent(command.key, command.value);
    case 'adapterTokenIsolation': {
      const observed = await adapter.observe(DEVICE);
      await assert.rejects(adapter.compareAndSet('request:foreign', observed, {}), /Foreign native state observation/);
      await assert.rejects(adapter.compareAndSet(DEVICE, { ...observed, token: {} }, {}), /Foreign native state observation/);
      const other = createNativeJessicaState(nativeState, authority);
      await assert.rejects(other.compareAndSet(DEVICE, observed, {}), /Foreign native state observation/);
      return { isolated: true };
    }
    case 'adapterRevocation': {
      const observed = await adapter.observe(DEVICE);
      for (const operation of [() => adapter.lookup(DEVICE), () => adapter.observe(DEVICE),
        () => adapter.compareAndSet(DEVICE, observed, { prohibited: true }),
        () => adapter.registerIfAbsent('under-test:revoked', { prohibited: true })]) {
        invocationActive = true;
        const pending = operation();
        invocationActive = false;
        await assert.rejects(pending);
      }
      invocationActive = true;
      assert.equal(await store.lookup(DEVICE), undefined);
      assert.equal(await store.lookup('under-test:revoked'), undefined);
      pluginActive = false;
      await assert.rejects(adapter.lookup(DEVICE));
      await assert.rejects(adapter.registerIfAbsent('under-test:stopped', {}));
      pluginActive = true;
      abort.abort();
      await assert.rejects(adapter.lookup(DEVICE));
      await assert.rejects(adapter.compareAndSet(DEVICE, observed, {}));
      assert.equal(await store.lookup('under-test:stopped'), undefined);
      return { rejected: true };
    }
    case 'adapterAmbiguousCommit': {
      let attempts = 0;
      const ambiguous = createNativeJessicaState({ openKeyedStore(opts) {
        const native = nativeState.openKeyedStore(opts);
        return { ...native, withCurrent(auth) {
          const action = native.withCurrent(auth);
          return { ...action, async compareAndApply(...args) {
            attempts++;
            await action.compareAndApply(...args);
            throw new Error('fixture-response-lost-after-commit');
          } };
        } };
      } }, authority);
      const before = await ambiguous.observe(DEVICE);
      await assert.rejects(ambiguous.compareAndSet(DEVICE, before, { committed: true }), /response-lost-after-commit/);
      assert.equal(attempts, 1);
      return { attempts, retained: await store.lookup(DEVICE) };
    }
    case 'adapterBoundaryNegatives': {
      assert.throws(() => createNativeJessicaState({ openKeyedStore: () => ({ ...store, withCurrent: undefined }) }, authority), /unavailable/);
      assert.throws(() => createNativeJessicaState({ openKeyedStore: () => ({ ...store,
        withCurrent: auth => ({ ...store.withCurrent(auth), compareAndApply: undefined }) }) }, authority), /unavailable/);
      invocationActive = false;
      assert.throws(() => createNativeJessicaState(nativeState, authority), /revoked/);
      invocationActive = true;
      let attempts = 0;
      const revokeAfter = createNativeJessicaState({ openKeyedStore(opts) {
        const native = nativeState.openKeyedStore(opts);
        return { ...native, withCurrent(auth) {
          const action = native.withCurrent(auth);
          return { ...action, async compareAndApply(...args) {
            attempts++;
            const value = await action.compareAndApply(...args);
            invocationActive = false;
            return value;
          } };
        } };
      } }, authority);
      const observed = await revokeAfter.observe(DEVICE);
      await assert.rejects(revokeAfter.compareAndSet(DEVICE, observed, { committedBeforeRevocation: true }), /revoked/);
      invocationActive = true;
      assert.equal(attempts, 1);
      return { attempts, retained: await store.lookup(DEVICE) };
    }
    case 'candidateReserve': return candidate().reserve(candidateIntent);
    case 'candidateClaim': {
      const owner = candidate();
      return owner.claimMutation(await owner.active(), new Date(0));
    }
    case 'finishRelease': {
      const owner = createOperationState(adapter, { verifyRelease: (held, proof) =>
        proof?.kind === 'fixture-release' && proof.generation === held.generation && proof.operationId === held.operationId });
      await owner.finish(await owner.active(), started);
      const held = (await owner.resource()).owner;
      assert.ok(held);
      assert.equal(await owner.releaseResource(held, { kind: 'fixture-release', generation: held.generation, operationId: held.operationId }), true);
      return store.lookup(DEVICE);
    }
    case 'candidateSnapshot': {
      const owner = candidate();
      return { active: await owner.active(), resource: await owner.resource(), history: await owner.history(candidateIntent.requestKey),
        duplicate: await owner.reserve(candidateIntent), operation: await owner.operation(candidateIntent.operationId) };
    }
    case 'candidateFinishUntil': {
      const owner = candidate();
      const reservation = await owner.reserve(candidateIntent);
      assert.ok(reservation.active);
      let writes = 0;
      const committed = value => { if (++writes === command.writes) throw new Error('fixture-candidate-crash-boundary'); return value; };
      const interrupted = createOperationState({ ...adapter,
        async compareAndSet(...args) { return committed(await adapter.compareAndSet(...args)); },
        async registerIfAbsent(...args) { return committed(await adapter.registerIfAbsent(...args)); },
      });
      await assert.rejects(interrupted.finish(reservation.active, command.outcome === 'started' ? started : candidateResult), /fixture-candidate-crash-boundary/);
      return { writes };
    }
    case 'candidateRecover': {
      const owner = candidate();
      const current = await owner.active();
      const final = (await owner.history(candidateIntent.requestKey))?.result ?? current?.result;
      assert.deepEqual(final, command.outcome === 'started' ? started : candidateResult);
      if (current) await owner.finish(current, final);
      return { final, active: await owner.active(), resource: await owner.resource(),
        history: await owner.history(candidateIntent.requestKey), duplicate: await owner.reserve(candidateIntent),
        sync: sync.entries(), async: await store.entries() };
    }
    case 'exitUnexpectedly': process.exit(23);
    case 'lookup': return store.lookup(command.key);
    case 'observe': return store.observe(command.key);
    case 'cas': return store.compareAndApply(command.key, command.comparison, command.intent);
    case 'claim': return store.registerIfAbsent(command.key, command.value);
    case 'entries': return { sync: sync.entries(), async: await store.entries() };
    case 'seedAsync':
      for (const { key, value } of command.entries) await store.register(key, value);
      return { sync: sync.entries(), async: await store.entries() };
    case 'seed': {
      // Captured from the retired sync writer in a disposable namespace at 16f734e.
      for (const { key, value } of legacyRows) sync.register(key, value);
      return { sync: sync.entries(), async: await store.entries() };
    }
    case 'revocation': {
      await store.observe(DEVICE);
      let live = true;
      let refused = 0;
      const bound = store.withCurrent({ assertCurrent: () => {
        if (!live) { refused += 1; throw new Error('fixture-revoked'); }
      } });
      async function revoked(pending, before = refused) {
        await assert.rejects(typeof pending === 'function' ? pending : () => pending);
        assert.ok(refused > before, 'the native rejection must invoke the revoked authority guard');
      }
      assert.equal('update' in bound, false);
      assert.equal('deleteIf' in bound, false);
      const beforeWrite = refused;
      const pending = bound.register('fixture-revoked-write', { value: 1 });
      live = false;
      await revoked(pending, beforeWrite);
      await revoked(() => bound.registerIfAbsent('fixture-revoked-claim', { value: 1 }));
      await revoked(() => bound.lookup(DEVICE));
      assert.equal(await store.lookup('fixture-revoked-write'), undefined);
      assert.equal(await store.lookup('fixture-revoked-claim'), undefined);
      live = true;
      const observation = await store.observe('fixture-revoked-cas');
      const beforeCas = refused;
      const cas = bound.compareAndApply('fixture-revoked-cas', observation.comparison,
        { operation: 'update', action: 'set', value: { value: 1 } });
      live = false;
      await revoked(cas, beforeCas);
      assert.equal(await store.lookup('fixture-revoked-cas'), undefined);
      live = true;
      const beforeRead = refused;
      const read = bound.lookup(DEVICE);
      live = false;
      await revoked(read, beforeRead);
      return { refused: true };
    }
    case 'capacity': {
      const bounded = createPluginStateKeyedStore(plugin, { ...options, namespace: 'fixture-capacity', maxEntries: 1 });
      await bounded.register('first', { value: 1 });
      await assert.rejects(bounded.register('second', { value: 2 }));
      assert.deepEqual(await bounded.lookup('first'), { value: 1 });
      assert.equal(await bounded.lookup('second'), undefined);
      return true;
    }
    default: throw new Error('Unknown fixture command');
  }
}
process.on('message', async (command) => {
  try { process.send({ ok: true, value: await execute(command) }); }
  catch (error) {
    const causes = [];
    for (let current = error; current instanceof Error && causes.length < 6; current = current.cause) {
      causes.push({ name: current.name, message: current.message, code: current.code });
    }
    process.send({ ok: false, error: JSON.stringify(causes) });
  }
});
process.send({ ready: true });
