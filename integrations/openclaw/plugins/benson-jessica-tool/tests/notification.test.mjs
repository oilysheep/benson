import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
// Select the disposable native state/config before loading the SDK.
const isolated = mkdtempSync(join(tmpdir(), 'benson-g5-sdk-'));
process.env.OPENCLAW_STATE_DIR = isolated;
process.env.OPENCLAW_CONFIG_PATH = join(isolated, 'openclaw.json');
process.env.OPENCLAW_HOME = isolated;
after(() => rmSync(isolated, { recursive: true, force: true }));
const { initializeGlobalHookRunner, resetGlobalHookRunner } = await import('openclaw/plugin-sdk/hook-runtime');
const { sendDurableMessageBatch } = await import('openclaw/plugin-sdk/channel-outbound');
const { createPluginStateKeyedStore } = await import('openclaw/plugin-sdk/plugin-state-store-runtime');
const { default: routing } = await import('../../../../../output/typescript/integrations/openclaw/benson-routing/src/index.js');
const { createJessicaToolEntry } = await import('../../../../../output/typescript/integrations/openclaw/plugins/benson-jessica-tool/src/index.js');
const { fixture } = await import('../../../../../output/typescript/integrations/openclaw/plugins/benson-jessica-tool/tests/fixtures/domain-state.js');
const { JESSICA_STATE_OPTIONS } = await import('../../../../../output/typescript/agents/jessica-vacuum/lib/operation-state.js');

// A text-only provider at the public channel boundary. The pinned SDK owns
// rendering, durable intents, hook dispatch, receipts and the outbound queue.
const provider = join(isolated, 'whatsapp-provider');
mkdirSync(provider);
writeFileSync(join(provider, 'package.json'), JSON.stringify({ name: 'offline-whatsapp', version: '1.0.0',
  type: 'module', openclaw: { extensions: ['./index.mjs'] } }));
writeFileSync(join(provider, 'openclaw.plugin.json'), JSON.stringify({ id: 'whatsapp', channels: ['whatsapp'],
  configSchema: { type: 'object', properties: { dir: { type: 'string' } }, additionalProperties: false } }));
writeFileSync(join(provider, 'index.mjs'), `import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
export default { id: 'whatsapp', register(api) {
  api.registerChannel({ plugin: { id: 'whatsapp', meta: { id: 'whatsapp', label: 'Offline', selectionLabel: 'Offline',
    docsPath: '/offline', blurb: 'Isolated text sink' }, capabilities: { chatTypes: ['direct'] },
    config: { listAccountIds: () => ['offline-account'], resolveAccount: () => ({ enabled: true, accountId: 'offline-account' }) },
    outbound: { deliveryMode: 'direct', async sendText({ cfg, to, text, accountId }) {
      if (to !== '+12025550101' || accountId !== 'offline-account') throw Error('unexpected offline route');
      const dir = cfg.plugins.entries.whatsapp.config.dir, messageId = randomUUID();
      appendFileSync(join(dir, 'messages'), JSON.stringify({ text, messageId }) + '\\n');
      if (existsSync(join(dir, 'lose-ack'))) throw Error('synthetic acknowledgement lost');
      return { channel: 'whatsapp', messageId };
    } }
  } });
} };`);

const target = '+12025550101', accountId = 'offline-account', subject = 'oren';
const request = 'נקה את שירותי האורחים', startText = 'הניקוי בחדר שביקשת התחיל.';
const endText = 'ג׳סיקה סיימה לנקות את שירותי האורחים.';
const sessionKey = 'agent:main:whatsapp:direct:offline', entity = 'vacuum.jesica_jesica';
const iso = () => new Date().toISOString();

// Only the host I/O ports are fixtures. Register the ordinary entries, execute their
// native callbacks, and reopen the pinned SDK store for each durable-state assertion.
async function setup(t, { allowRelease = true } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = mkdtempSync(join(isolated, 'domain-'));
  const registered = { hooks: [], typedHooks: [], plugins: [] };
  initializeGlobalHookRunner(registered);
  t.after(resetGlobalHookRunner);
  const messages = () => existsSync(join(dir, 'messages')) ? readFileSync(join(dir, 'messages'), 'utf8').trim().split('\n').map(x => JSON.parse(x)) : [];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lifetime = new AbortController(), hooks = new Map(), tools = new Map();
  const f = fixture('.', () => new Date()), device = structuredClone(f.evidence);
  const sessions = [], controls = { ready: true, proof: true };
  let binding, service, socket, nextResult, selected, terminalAt;
  const roster = { accountId, trustedRequesterIds: [subject], recipients: [{ id: subject, type: 'person', channel: 'whatsapp', to: target }] };
  const policy = { version: '2', defaultDecision: 'deny', rules: ['read', 'control', 'notify'].map(actionClass =>
    ({ subject, actionClass, deviceScope: 'jessica-vacuum', decision: 'allow' })) };
  const writePolicy = value => writeFileSync(join(dir, 'policy.v1.json'), JSON.stringify(value));
  writePolicy(policy);
  writeFileSync(join(dir, 'recipients.json'), JSON.stringify(roster));
  const open = options => createPluginStateKeyedStore('benson-jessica-tool', {
    ...options, env: { ...process.env, OPENCLAW_STATE_DIR: dir } });
  const lookup = key => open(JESSICA_STATE_OPTIONS).lookup(key);
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const cfg = { plugins: { enabled: true, allow: ['whatsapp'], load: { paths: [provider] },
    entries: { whatsapp: { enabled: true, config: { dir } } } }, channels: { whatsapp: { enabled: true } } };
  const api = { config: cfg, registrationMode: 'full', logger,
    lifecycle: { signal: lifetime.signal, onDispose(fn) { lifetime.signal.addEventListener('abort', fn, { once: true }); } },
    resolvePath(path) {
      if (path.endsWith('manifest.json')) return resolve('integrations/openclaw/patches/tool-execution-receipts/manifest.json');
      if (path.endsWith('registry.v1.json')) return resolve('agents/jessica-vacuum/config/registry.v1.json');
      assert(['recipients.json', 'policy.v1.json'].includes(basename(path))); return join(dir, basename(path));
    },
    runtime: { state: { openKeyedStore: open }, channel: { runtimeContexts: {
      get() { return binding; }, register({ context }) { assert.equal(binding, undefined); binding = context; return { dispose() { binding = undefined; } }; } } } },
    on(name, fn) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
    registerTool(factory, { name }) { tools.set(name, factory); },
    registerService(value) { assert.equal(service, undefined); service = value; } };
  class Socket extends EventEmitter {
    constructor() { super(); socket = this; setImmediate(() => this.frame({ type: 'auth_required' })); }
    send(raw, cb) {
      const command = JSON.parse(raw); cb();
      if (command.type === 'auth') queueMicrotask(() => this.frame({ type: 'auth_ok' }));
      else { assert.equal(command.type, 'subscribe_events'); assert.equal(command.event_type, 'state_changed');
        queueMicrotask(() => this.frame({ type: 'result', id: command.id, success: true, result: null })); }
    }
    frame(value) { this.emit('message', Buffer.from(JSON.stringify(value)), false); }
    terminate() { this.emit('close'); }
  }
  const releaseSignal = new AbortController();
  const host = { endpoint: 'ws://127.0.0.1:8123/api/websocket', revoked: lifetime.signal,
    subscriptionId: 18, handshakeTimeoutMs: 10_000, now: () => Date.now(), grant: { sourceType: 'ha', sourceRef: 'offline-ha', domain: 'jessica-vacuum',
      subject, authorityRef: 'offline-notify', authorityRevision: '1', scopes: ['notify'], status: 'active', cancelled: false,
      replayState: 'fresh', commitment: 'uncommitted', expiresAt: Date.now() + 180_000 },
    loadSocket: async () => Socket, readCredential: async () => 'synthetic-only' };
  if (allowRelease) host.reconciliation = { grant: { ...host.grant, authorityRef: 'offline-release', scopes: ['reconcile'] }, revoked: releaseSignal.signal };
  routing.register(api);
  const completion = { host,
    async readEvidence(input, operation, verifiedStartAt) {
      if (!selected || !controls.proof) return null;
      const { correlation, segment, dispatchedAt } = selected;
      const proof = { version: '1', level: 'authenticated', sourceRef: host.grant.sourceRef, inputId: input.source.inputId,
        operationId: correlation.owner.operationId, ownerGeneration: correlation.owner.generation,
        requestHash: correlation.requestHash, planHash: correlation.planHash,
        identity: { kind: 'single-active-operation', sourceGeneration: 'offline-' + correlation.owner.generation,
          observedFrom: correlation.createdAt, observedThrough: terminalAt, gap: false, replaced: false, rebooted: false },
        mapId: f.registry.mapBinding.mapId, mapFingerprint: correlation.plan.mapFingerprint, mapGeneration: correlation.plan.mapGeneration,
        segments: [segment], start: { observedAt: selected.startAt, sourceReadAt: dispatchedAt, positiveProgress: 1 },
        terminal: { observedAt: terminalAt, sourceReadAt: terminalAt, successful: true, interrupted: false,
          historyRef: 'offline-history-' + correlation.owner.generation, mapId: f.registry.mapBinding.mapId, segments: [segment] } };
      if (operation.owner.operationId === correlation.owner.operationId) assert.equal(verifiedStartAt, selected.startAt);
      return { proof, assertCurrent(value) { assert.deepEqual(value, proof); lifetime.signal.throwIfAborted(); } };
    },
    async readReadiness() {
      if (!controls.ready) return null;
      if (controls.ready === 'revoke-during-read') releaseSignal.abort();
      t.mock.timers.tick(10);
      const at = controls.ready === 'stale' ? terminalAt : iso();
      const observation = { deviceEntity: entity, observedAt: iso(), sourceReadAt: at,
        state: device.status.state, task: 0, charging: 'charging_completed', hasError: false, pendingTask: false, stationIdle: true };
      return { observation, assertCurrent(value) { assert.deepEqual(value, observation); assert.equal(device.status.state, 'docked'); } };
    },
    observe(value) { nextResult?.resolve(value); },
  };
  const deviceFor = segment => ({
    async read() { return structuredClone(device); },
    async dispatch(step, guard) {
      await guard.assertMutationCurrent(); guard.assertCurrent(); assert.equal(step.kind, 'command'); assert.equal(segment, 10);
      const held = await lookup('device:jessica-vacuum');
      t.mock.timers.tick(10);
      sessions.push({ correlation: held.correlation, segment, dispatchedAt: iso() });
      device.status = { observedAt: iso(), sourceUpdatedAt: iso(), state: 'cleaning', activeSegments: [segment], currentSegment: null };
      device.taskStatus = { state: 'room_cleaning', observedAt: iso(), sourceUpdatedAt: iso() }; return { accepted: true };
    } });
  const plugin = createJessicaToolEntry({ completion, deviceFor });
  plugin.register(api);
  const ctx = { config: {}, stateDir: dir, logger, serviceHealth: {
    reportFailure(error) { nextResult?.reject(error); }, clearFailure() {} } };
  await service.start(ctx);
  t.after(() => { service?.stop(ctx); lifetime.abort(); });
  async function start(id) {
    const message = { Provider: 'whatsapp', Surface: 'whatsapp', AccountId: accountId, SenderId: target,
      From: target, To: 'offline-bot', MessageSid: id, SessionKey: sessionKey, RawBody: request };
    const ids = { agentId: 'main', sessionKey, sessionId: 'offline-session', runId: 'run-' + id, toolCallId: 'call-' + id };
    const turn = binding.createTurn({ ctx: message, replyOptions: {} });
    const prepared = await turn.resolve(async () => {
      for (const hook of hooks.get('before_tool_call')) hook({ ...ids, toolName: 'jessica_task' }, ids);
      const tool = tools.get('jessica_task').create({ ...ids, requesterSenderId: target,
        deliveryContext: { channel: 'whatsapp', accountId, to: target }, assertInvocationCurrent() {} });
      const raw = await tool.execute(ids.toolCallId, { kind: 'benson.self-contained-request', version: 1, request }, lifetime.signal);
      assert.equal(raw.details.facts.verified, true, JSON.stringify(raw.details.facts.error));
      for (const hook of hooks.get('agent_end')) hook({ success: true }, ids);
      return { text: 'untrusted model candidate' };
    }, Object.freeze({ ctx: message, abortSignal: lifetime.signal }));
    const approved = turn.beforeNativeDeliver(prepared, { kind: 'final' });
    assert.deepEqual(approved, { text: startText }); assert.equal(turn.beforeNativeDeliver(prepared, { kind: 'final' }), null);
    const sent = await sendDurableMessageBatch({ cfg, channel: 'whatsapp', accountId, to: target, payloads: [approved], durability: 'required' });
    assert.equal(sent.status, 'sent', sent.error); assert.equal(sent.receipt.primaryPlatformMessageId, messages().at(-1).messageId);
    selected = sessions.at(-1);
    const index = await lookup('operation:' + selected.correlation.owner.operationId);
    selected.startAt = index.result.data.observation.observedAt;
    return selected;
  }
  function terminal() {
    t.mock.timers.tick(20); terminalAt = iso();
    device.status = { observedAt: iso(), sourceUpdatedAt: iso(), state: 'docked', activeSegments: [], currentSegment: null };
    device.taskStatus = { state: 'completed', observedAt: iso(), sourceUpdatedAt: iso() };
  }
  function event() {
    nextResult = Promise.withResolvers();
    socket.frame({ type: 'event', id: 18, event: { event_type: 'state_changed', time_fired: terminalAt, data: { entity_id: entity,
      new_state: { entity_id: entity, state: 'docked', last_updated: terminalAt,
        attributes: { has_error: false, task_status_device_observation: { value: 0, source_read_at: terminalAt } } } } } });
    return nextResult.promise;
  }
  return { start, terminal, event, sessions, get messages() { return messages(); }, lookup, controls,
    async restart() { service.stop(ctx); service = undefined; plugin.register(api); await service.start(ctx); },
    loseAck() { writeFileSync(join(dir, 'lose-ack'), ''); },
    addOutboundHook() { registered.typedHooks.push({ hookName: 'message_sending', pluginId: 'synthetic', handler() {} }); },
     select(value) { selected = value; },
    revokeNotify() { writePolicy({ ...policy, rules: policy.rules.slice(0, 2) }); } };
}

test('two consecutive private room requests, verified start, authorized completion, archive and guarded release', { timeout: 20_000 }, async t => {
  const f = await setup(t), archives = [];
  for (const n of [1, 2]) {
    const run = await f.start('incoming-' + n), owner = run.correlation.owner;
    assert.equal(owner.generation, n); assert.equal(run.correlation.origin.messageId, 'incoming-' + n);
    const key = 'operation:' + owner.operationId;
    const original = await f.lookup(key), history = await f.lookup('request:' + owner.requestKey);
    f.terminal();
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, owner);
    assert.equal(f.messages.length, 2 * n - 1);
    const completed = await f.event();
    assert.equal(completed.facts.verified, true);
    assert.equal(completed.facts.data.release, 'released'); assert.equal(completed.facts.data.delivery, 'confirmed');
    const archive = await f.lookup(key);
    assert.equal(archive.version, '6'); assert.deepEqual(archive.result, original.result);
    assert.deepEqual(archive.correlation, run.correlation); assert.deepEqual(await f.lookup('request:' + owner.requestKey), history);
    const grant = archive.ownedCompletion.notification;
    assert.equal(grant.authority.subject, subject); assert.equal(grant.proof.ownerGeneration, n);
    assert.equal(grant.notification.content, endText); assert.equal(archive.nativeDelivery.identity, grant.notification.identity);
    assert.equal(archive.nativeDelivery.messageId, f.messages.at(-1).messageId);
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource, { generation: n, owner: null, inFlight: null, uncertain: false });
    archives.push({ key, archive }); assert.equal(f.messages.length, n * 2);
  }
  assert.equal(f.sessions.length, 2); assert.notEqual(archives[0].key, archives[1].key);
  assert.notEqual(archives[0].archive.nativeDelivery.intentId, archives[1].archive.nativeDelivery.intentId);
  assert.notEqual(archives[0].archive.nativeDelivery.identity, archives[1].archive.nativeDelivery.identity);
  for (const { key, archive } of archives) assert.deepEqual(await f.lookup(key), archive);
  assert.deepEqual(f.messages.map(m => m.text), [startText, endText, startText, endText]);
  assert.equal(new Set(f.messages.map(m => m.messageId)).size, 4);
});

test('reopen the archived first operation, reject missing and previous same-room proof for the second', { timeout: 20_000 }, async t => {
  const f = await setup(t), first = await f.start('first');
  f.terminal(); f.controls.ready = false; await f.event();
  assert.equal((await f.lookup('operation:' + first.correlation.owner.operationId)).version, '6');
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, first.correlation.owner);
  await f.restart(); f.controls.ready = true; const resumed = await f.event();
  assert.equal(resumed.facts.verified, true); assert.equal(resumed.facts.data.delivery, 'confirmed');
  assert.equal(resumed.facts.data.release, 'released'); assert.equal(resumed.content, null);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner, null);
  await f.event(); assert.equal(f.messages.length, 2);
  const second = await f.start('second'); f.terminal(); f.controls.proof = false;
  assert.equal((await f.event()).outcome.disposition, 'unresolved');
  f.controls.proof = true; f.select(first);
  assert.equal((await f.event()).outcome.disposition, 'unresolved');
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, second.correlation.owner);
  assert.equal(f.messages.length, 3);
});

for (const fault of ['lost-ack', 'revoked-notify', 'mutable-outbound', 'stale-readiness']) {
  test('retain exact ownership on ' + fault, { timeout: 15_000 }, async t => {
    const f = await setup(t), { correlation: { owner } } = await f.start('fault'); f.terminal();
    if (fault === 'revoked-notify') f.revokeNotify();
    if (fault === 'stale-readiness') f.controls.ready = 'stale';
    if (fault === 'lost-ack') f.loseAck();
    if (fault === 'mutable-outbound') f.addOutboundHook();
    if (fault === 'stale-readiness') await f.event();
    else await assert.rejects(f.event(), /reconciliation_required/);
    const held = await f.lookup('device:jessica-vacuum'), index = await f.lookup('operation:' + owner.operationId);
    assert.deepEqual(held.resource.owner, owner);
    assert.equal(held.version, ['lost-ack', 'stale-readiness'].includes(fault) ? '8' : '5');
    assert.equal(index.version, fault === 'stale-readiness' ? '6' : '3');
    assert.equal(f.sessions.length, 1); assert.equal(f.messages.length, ['lost-ack', 'stale-readiness'].includes(fault) ? 2 : 1);
    if (fault === 'lost-ack') {
      await f.restart(); const resumed = await f.event();
      assert.equal(resumed.facts.verified, true); assert.equal(resumed.facts.data.delivery, 'unknown');
      assert.equal(resumed.facts.data.release, 'awaiting_receipt'); assert.equal(resumed.effects.reconciliation.required, true);
      assert.equal(f.messages.length, 2); assert.deepEqual(await f.lookup('device:jessica-vacuum'), held);
    }
  });
}

for (const allowRelease of [false, true]) {
  test(allowRelease ? 'independent release permission revoked during readiness read' : 'notify-only grant cannot release an archived delivery', async t => {
    const f = await setup(t, { allowRelease }), { correlation: { owner } } = await f.start('authority');
    f.terminal();
    if (allowRelease) { f.controls.ready = 'revoke-during-read'; await assert.rejects(f.event(), /reconciliation_required/); }
    else {
      const outcome = await f.event();
      assert.equal(outcome.facts.verified, true); assert.equal(outcome.facts.data.release, 'awaiting_authority');
    }
    assert.equal((await f.lookup('operation:' + owner.operationId)).version, '6');
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, owner); assert.equal(f.messages.length, 2);
  });
}
