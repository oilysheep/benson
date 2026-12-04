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
const endText = 'לפי נתוני הניקוי, ג׳סיקה סיימה לנקות את שירותי האורחים.';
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
  const historyEntity = 'sensor.jesica_cleaning_history', alias = 'vacuum.jesica';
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
      else { assert.equal(command.type, 'subscribe_events'); assert.equal(command.event_type, ['state_changed', 'dreame_vacuum_task_status', 'call_service'][command.id - 18]);
        queueMicrotask(() => this.frame({ type: 'result', id: command.id, success: true, result: null })); }
    }
    frame(value) { this.emit('message', Buffer.from(JSON.stringify(value)), false); }
    terminate() { this.emit('close'); }
  }
  const releaseSignal = new AbortController();
  const host = { endpoint: 'ws://127.0.0.1:8123/api/websocket', revoked: lifetime.signal,
    subscriptionId: 18, handshakeTimeoutMs: 10_000, now: () => Date.now(), grant: { sourceType: 'ha', sourceRef: 'offline-ha', domain: 'jessica-vacuum',
      subject, authorityRef: 'offline-notify', authorityRevision: '1', scopes: ['notify'], status: 'active', cancelled: false,
      replayState: 'fresh', commitment: 'uncommitted', expiresAt: Date.now() + 1_800_000 },
    loadSocket: async () => Socket, readCredential: async () => 'synthetic-only' };
  if (allowRelease) host.reconciliation = { grant: { ...host.grant, authorityRef: 'offline-release', scopes: ['reconcile'] }, revoked: releaseSignal.signal };
  routing.register(api);
  function frame(id, event_type, data, at = iso(), context) {
    socket.frame({ type: 'event', id, event: { event_type, time_fired: at, data, ...(context ? { context } : {}) } });
  }
  function stateFrame(state) { frame(18, 'state_changed', { entity_id: state.entity_id, new_state: state }); }
  function taskFrame(status, completed, segment, extra) {
    frame(19, 'dreame_vacuum_task_status', { entity_id: alias, did: 'offline-device', status, completed,
      active_segments: [segment], mop_pad: true, cleaning_mode: 'SWEEPING', ...extra });
  }
  function serviceFrame(service, data) {
    frame(20, 'call_service', { domain: 'dreame_vacuum', service, service_data: data }, iso(), { user_id: 'offline-user', parent_id: null });
  }
  const historyRows = new Map();
  function writeRow(timestamp, extra = {}) {
    historyRows.set(timestamp, { timestamp, cleaned_area: '1 m²', cleaning_time: '3 min', status: 'Room cleaning', completed: true, ...extra });
  }
  writeRow(Math.floor(Date.now() / 1000) - 3600);
  let published = iso();
  function historyState() {
    const attrs = {};
    for (const [key, row] of historyRows) {
      const label = new Date(key * 1000).toISOString().slice(0,16).replace('T',' ');
      attrs[label] = row;
    }
    return { entity_id: historyEntity, state: new Date(Math.max(...historyRows.keys()) * 1000).toISOString(), last_updated: published, attributes: attrs };
  }
  function idleState(at) {
    return { entity_id: entity, state: 'docked', last_updated: at, attributes: { selected_map_id: 1, has_error: false,
      error: 'No error', docked: true, task_status_device_observation: { value: 0, source_read_at: at }, active_segments: null,
      cleaning_paused: 0, schedule: [], started: false, paused: false, running: false, returning: false,
      washing: !controls.ready, washing_paused: false, drying: false, returning_to_wash: false, returning_to_wash_paused: false,
      returning_paused: false, scheduled_clean: false } };
  }
  const completion = { host, observe(value) { nextResult?.resolve(value); }, transport: { async get(path, authority) {
    authority.assertCurrent();
    if (path.endsWith('/' + historyEntity)) return historyState();
    if (path.endsWith('/sensor.jesica_charging_status')) return { entity_id: 'sensor.jesica_charging_status', state: 'charging_completed', last_updated: iso() };
    assert.equal(path, '/api/states/' + entity);
    if (controls.ready === 'revoke-during-read') releaseSignal.abort();
    if (controls.duringRead) { const interrupt = controls.duringRead; delete controls.duringRead; interrupt(); }
    t.mock.timers.tick(10);
    return idleState(controls.ready === 'stale' ? terminalAt : iso());
  } } };
  const deviceFor = segment => ({
    async read() { return { ...structuredClone(device), map: { ...device.map, observedAt: iso() } }; },
    async dispatch(step, guard) {
      await guard.assertMutationCurrent(); guard.assertCurrent(); assert.equal(step.kind, 'command'); assert.equal(segment, 10);
      const held = await lookup('device:jessica-vacuum');
      t.mock.timers.tick(10);
      sessions.push({ correlation: held.correlation, segment, dispatchedAt: iso() });
      serviceFrame('vacuum_clean_segment', { entity_id: entity, segments: segment });
      // Retained HA shape: the optimistic cleaning state precedes the hardware task sample.
      stateFrame({ entity_id: entity, state: 'cleaning', last_updated: iso(), attributes: { has_error: false, selected_map_id: 1,
        active_segments: [segment], cleaned_area: 0, cleaning_time: 0,
        task_status_device_observation: { value: 0, source_read_at: new Date(Date.now() - 1000).toISOString() } } });
      taskFrame('SEGMENT_CLEANING', false, segment);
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
      assert.equal(raw.details.facts.verified, true, JSON.stringify({ operation: id, facts: raw.details.facts, failures: raw.details.failures, uncertainty: raw.details.uncertainty }));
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
    t.mock.timers.tick(60_000);
    const progress = extra => stateFrame({ entity_id: entity, state: 'cleaning', last_updated: iso(), attributes: { has_error: false, selected_map_id: 1,
      active_segments: [selected.segment], cleaned_area: 1, cleaning_time: 1, task_status_device_observation: { value: 3, source_read_at: iso() }, ...extra } });
    progress();
    if (controls.resetProgress) { t.mock.timers.tick(1); progress({ cleaned_area: 0, cleaning_time: 0 }); t.mock.timers.tick(1); progress(); }
    if (controls.remapRoom) {
      const rooms = device.map.rooms.map(room => room.id === selected.segment ? { ...room, name: 'Changed room' } : room);
      progress({ selected_map: device.map.mapName, rooms: { [device.map.mapName]: rooms }, shortcuts: {} });
    }
    t.mock.timers.tick(120_000);
    terminalAt = iso();
    device.status = { observedAt: terminalAt, sourceUpdatedAt: terminalAt, state: 'docked', activeSegments: [], currentSegment: null };
    device.taskStatus = { state: 'completed', observedAt: terminalAt, sourceUpdatedAt: terminalAt };
  }
  function event() {
    nextResult = Promise.withResolvers();
    if (controls.dockFirst) { terminalAt = iso(); stateFrame(idleState(terminalAt)); }
    if (!selected.published && controls.proof) {
      taskFrame('CHARGING', true, selected.segment, { cleaned_area: 1, cleaning_time: 3, ...controls.terminalFields });
      const key = Math.floor(Date.parse(selected.dispatchedAt) / 1000) + (controls.historyOffset ?? 0);
      if (controls.extraRow) writeRow(key + 60);
      if (controls.rewriteRow) {
        writeRow(key, { completed: false, interrupt_reason: 'Cancelled' }); published = iso(); stateFrame(historyState());
        t.mock.timers.tick(1000);
      }
      writeRow(key, controls.rowFields); published = iso(); selected.published = true;
      stateFrame(historyState());
      if (controls.republish) {
        t.mock.timers.tick(180_000);
        taskFrame('CHARGING', true, selected.segment, { cleaned_area: 1, ...controls.terminalFields });
        published = iso(); stateFrame(historyState());
      }
    }
    if (!controls.dockFirst) { terminalAt = iso(); stateFrame(idleState(terminalAt)); }
    return nextResult.promise;
  }
  return { start, terminal, event, sessions, taskFrame, serviceFrame, get messages() { return messages(); }, lookup, controls,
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
    if (n === 2) f.controls.terminalFields = { active_segments: [] };
    assert.equal(owner.generation, n); assert.equal(run.correlation.origin.messageId, 'incoming-' + n);
    const key = 'operation:' + owner.operationId;
    const original = await f.lookup(key), history = await f.lookup('request:' + owner.requestKey);
    f.terminal();
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, owner);
    assert.equal(f.messages.length, 2 * n - 1);
    const completed = await f.event();
    assert.equal(completed.facts.verified, true);
    assert.equal(completed.facts.data.completion, 'inferred'); assert.equal(completed.facts.data.successDependentActions, false);
    assert.deepEqual(completed.facts.verificationScope, ['inferred_room_cleaning_completion']);
    assert.equal(completed.facts.data.release, 'released'); assert.equal(completed.facts.data.delivery, 'confirmed');
    const archive = await f.lookup(key);
    assert.equal(archive.version, '6'); assert.deepEqual(archive.result, original.result);
    assert.deepEqual(archive.correlation, run.correlation); assert.deepEqual(await f.lookup('request:' + owner.requestKey), history);
    const grant = archive.ownedCompletion.notification;
    assert.equal(grant.proof.version, '2'); assert.equal(grant.proof.identity.kind, 'inferred-composite');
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

for (const fault of ['two-new-rows', 'changed-room', 'interruption', 'metric-mismatch', 'rewritten-history', 'duration-exceeds-window', 'late-history-start', 'republished-impossible-duration', 'reset-progress', 'room-map-change', 'same-room-replacement', 'restart-before-terminal']) {
  test('composite retains custody on ' + fault, { timeout: 20_000 }, async t => {
    const f = await setup(t), run = await f.start('contradiction');
    if (fault === 'same-room-replacement') f.serviceFrame('vacuum_clean_segment', { entity_id: entity, segments: run.segment });
    if (fault === 'restart-before-terminal') await f.restart();
    if (fault === 'rewritten-history') f.controls.rewriteRow = true;
    if (fault === 'reset-progress') f.controls.resetProgress = true;
    if (fault === 'room-map-change') f.controls.remapRoom = true;
    if (fault === 'republished-impossible-duration') {
      f.controls.republish = true; f.controls.terminalFields = { cleaning_time: 5 }; f.controls.rowFields = { cleaning_time: '5 min' };
    }
    if (fault === 'two-new-rows') f.controls.extraRow = true;
    if (fault === 'changed-room') f.controls.terminalFields = { active_segments: [12] };
    if (fault === 'interruption') f.controls.rowFields = { interrupt_reason: 'Cancelled' };
    if (fault === 'late-history-start') { f.controls.historyOffset = 58; f.controls.terminalFields = { cleaning_time: 4 }; f.controls.rowFields = { cleaning_time: '4 min' }; }
    if (fault === 'duration-exceeds-window') { f.controls.terminalFields = { cleaning_time: 40 }; f.controls.rowFields = { cleaning_time: '40 min' }; }
    if (fault === 'metric-mismatch') f.controls.rowFields = { cleaned_area: '4 m²' };
    f.terminal(); const outcome = await f.event();
    assert.equal(outcome.outcome.disposition, 'unresolved');
    assert.equal(outcome.facts.verified, false); assert.equal(f.messages.length, 1);
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, run.correlation.owner);
    assert.equal((await f.lookup('operation:' + run.correlation.owner.operationId)).version, '3');
  });
}

test('terminal task and history from different HA entities arrive during the pending dock admission', async t => {
  const f = await setup(t), run = await f.start('concurrent-events'); f.terminal(); f.controls.dockFirst = true;
  const outcome = await f.event();
  assert.equal(outcome.facts.data.completion, 'inferred'); assert.equal(outcome.facts.data.release, 'released');
  assert.equal(f.messages.length, 2);
  assert.equal((await f.lookup('operation:' + run.correlation.owner.operationId)).version, '6');
});

test('archived release after restart fences a competing command and requires fresh readiness after the new task ends', async t => {
  const f = await setup(t), run = await f.start('release-race'); f.terminal(); f.controls.ready = false;
  await f.event(); await f.restart(); f.controls.ready = true;
  f.controls.duringRead = () => f.serviceFrame('vacuum_clean_segment', { entity_id: entity, segments: run.segment });
  assert.equal((await f.event()).facts.data.release, 'awaiting_readiness');
  assert.equal((await f.event()).facts.data.release, 'awaiting_readiness');
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, run.correlation.owner);
  t.mock.timers.tick(1000);
  f.taskFrame('SEGMENT_CLEANING', false, run.segment);
  t.mock.timers.tick(180_000); f.taskFrame('CHARGING', true, run.segment, { cleaning_time: 3, cleaned_area: 1 });
  assert.equal((await f.event()).facts.data.release, 'released'); assert.equal(f.messages.length, 2);
});
