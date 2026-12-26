import assert from 'node:assert/strict';
import test from 'node:test';
import { currentNativeTurn, projectNativeRegistrySelection, registerResponseController, type ResponseHost } from '../adapters/openclaw/response.js';
import { loadIdentityContract } from '../../../../agents/reminder-service/lib/identity.js';
import type { OpenClawPluginToolContext } from 'openclaw/plugin-sdk/plugin-entry';
import { plain } from '../core/value.js';
import entry from '../src/index.js';
import { loadCanonicalIdentityContract } from '../../plugins/benson-reminder-tool/src/identity.js';
import { REMINDER_SERVICE_PATH } from '../../plugins/benson-reminder-tool/src/runner.js';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createCurrentRequestContext, ingressInputId, ingressTextHash } from '../core/conversation-context.js';
import { normalizeToolParameterSchema } from '@openclaw/ai/internal/tool-schema';
import Value from 'typebox/value';
import { JESSICA_TASK_ENTRY_SCHEMA } from '../../../../agents/jessica-vacuum/lib/task.js';
import { REMINDER_TASK_ENTRY_SCHEMA } from '../../../../agents/reminder-service/lib/task.js';
import { createTaskEnvelope, createPendingTaskEnvelope } from '../core/task-envelope.js';
import { createJessicaTaskToolFactory } from '../../plugins/benson-jessica-tool/src/tool.js';
import { createJessicaExecutor } from '../../../../agents/jessica-vacuum/lib/executor.js';
import { loadPolicy } from '../../../../agents/jessica-vacuum/lib/policy.js';
import { fixture as deviceFixture } from '../../plugins/benson-jessica-tool/tests/fixtures/domain-state.js';

test('native parameter normalization preserves both Task versions and the deterministic read branches', () => {
  for (const [schema, operation, domain] of [
    [JESSICA_TASK_ENTRY_SCHEMA, 'status', 'jessica-vacuum'],
    [REMINDER_TASK_ENTRY_SCHEMA, 'list', 'reminder'],
  ] as const) {
    const parameters = normalizeToolParameterSchema(schema, { modelProvider: 'fixture-local', modelId: 'correlation' });
    const binding = { requesterId: 'requester', conversationId: 'conversation' };
    const reference = domain === 'jessica-vacuum'
      ? { schemaVersion: 1 as const, domain, binding, clarificationId: 'question' }
      : { schemaVersion: 1 as const, domain, binding, contextId: 'context', revision: 1, currentEvidenceId: 'earlier' };
    for (const value of [{ operation }, createTaskEnvelope('fixture'), createPendingTaskEnvelope('fixture', null),
      createPendingTaskEnvelope('fixture', reference)]) {
      assert.equal(Value.Check(parameters, value), true, `${domain}: ${JSON.stringify(value)}`);
    }
  }
});

test('emitted routing identity resource is byte-identical and loadable', () => {
  const original = readFileSync(resolve('agents/reminder-service/config/recipients.json'));
  const emitted = readFileSync(new URL('../../../../agents/reminder-service/config/recipients.json', import.meta.url));
  assert.deepEqual(emitted, original);
  assert.doesNotThrow(() => loadCanonicalIdentityContract());
});

test('release package roots select only emitted entries and exact canonical manifests', () => {
  const workspace = JSON.parse(readFileSync('package.json', 'utf8'));
  for (const plugin of ['benson-routing', 'plugins/benson-jessica-tool', 'plugins/benson-reminder-tool']) {
    const directory = `integrations/openclaw/${plugin}`;
    const packagePath = resolve('output/typescript', directory, 'package.json');
    const pkg: unknown = JSON.parse(readFileSync(packagePath, 'utf8'));
    assert(plain(pkg) && plain(pkg.openclaw) && plain(pkg.peerDependencies));
    assert.deepEqual(pkg.openclaw.extensions, ['./src/index.js']);
    assert.equal(pkg.peerDependencies.openclaw, '2026.10.10');
    assert.deepEqual(pkg.dependencies, { typebox: workspace.dependencies.typebox });
    assert(existsSync(resolve('output/typescript', directory, 'src/index.js')));
    assert.deepEqual(readFileSync(resolve('output/typescript', directory, 'openclaw.plugin.json')),
      readFileSync(resolve(directory, 'openclaw.plugin.json')));
  }
});

test('emitted Reminder runner reaches the canonical executable and preserves its resource/state root', () => {
  const canonical = resolve('agents/reminder-service/tools/reminder-service');
  assert(lstatSync(REMINDER_SERVICE_PATH).isSymbolicLink());
  assert.equal(realpathSync(REMINDER_SERVICE_PATH), realpathSync(canonical));
  for (const dependency of ['tools/reminder-service', 'libexec/reminder-service-core', 'lib/reminder_discovery.py']) {
    const info = statSync(resolve('agents/reminder-service', dependency));
    assert(info.isFile() && (info.mode & 0o111) !== 0);
  }
  assert.equal(existsSync(new URL('../../../../agents/reminder-service/state', import.meta.url)), false);
});

// This host double proves adapter custody only. It does not establish native
// hook propagation, effective tool policy or assembled loader acceptance.
function host(requesterId = 'operator') {
  let binding: unknown;
  const abort = new AbortController(), disposals: (() => unknown)[] = [];
  const hooks = new Map<string, unknown>();
  const api: ResponseHost = {
    lifecycle: { signal: abort.signal, onDispose(callback) { disposals.push(callback); return () => {
      const index = disposals.indexOf(callback); if (index >= 0) disposals.splice(index, 1);
    }; } },
    runtime: { channel: { runtimeContexts: {
      get<T>() { return binding as T | undefined; },
      register(input) {
        assert.equal(input.channelId, 'whatsapp'); assert.equal(input.accountId, 'test');
        assert.equal(input.capability, 'benson.response-controller.v1'); assert.equal(input.abortSignal, abort.signal);
        binding = input.context;
        return { dispose() { if (binding === input.context) binding = undefined; } };
      },
    } } },
    on(name, handler) { hooks.set(name, handler); },
  };
  const identities = loadIdentityContract({ accountId: 'test', trustedRequesterIds: [requesterId],
    recipients: [{ id: requesterId, type: 'person', channel: 'whatsapp', to: '+15550000001' }] });
  registerResponseController(api, identities);
  return { api, abort, replace(value: unknown) { binding = value; },
    hookNames() { return [...hooks.keys()].sort(); },
    dispose() { for (const callback of disposals) callback(); },
    hook(name: string, event: unknown, context: unknown) {
      const handler = hooks.get(name); assert.equal(typeof handler, 'function');
      if (typeof handler === 'function') return handler(event, context);
      throw new Error('Missing hook');
    },
    turn(requestId = 'request-1', from = '+15550000001', delta: Record<string, unknown> = {}) {
      assert(plain(binding) && typeof binding.createTurn === 'function');
      const ctx = { Provider: 'whatsapp', Surface: 'whatsapp', AccountId: 'test', SenderId: '+15550000001',
        From: from, To: '+15550000002', MessageSid: requestId, SessionKey: 'agent:main:main', RawBody: 'בדיקה', ...delta };
      const result: unknown = binding.createTurn({ ctx, replyOptions: {} });
      assert(isController(result));
      return { ctx, controller: result };
    },
  };
}
test('gateway_start observes only closed registration metadata and ignores event contents', () => {
  const h = host(), messages: string[] = [];
  h.api.logger = { warn(message) { messages.push(message); } };
  assert.deepEqual(h.hookNames(), ['agent_end', 'before_message_write', 'before_tool_call', 'gateway_start']);
  h.hook('gateway_start', { config: 'private-event', port: 12345 }, { workspaceDir: 'private-context' });
  assert.deepEqual(messages, ['benson.native_registration_owner {"phase":"gateway_start","sameRegistryAsSelected":"unavailable","registry":"absent"}']);
  h.api.logger = { warn() { throw new Error('private-logger-failure'); } };
  assert.doesNotThrow(() => h.hook('gateway_start', {}, {}));
  h.api.logger = { warn(message) { messages.push(message); } };
  h.dispose();
  h.hook('gateway_start', {}, {});
  assert.equal(messages.length, 1, 'Disposed observation cannot retain or report its registration owner');
});
test('gateway_start observation is inactive after lifecycle abort', () => {
  const h = host(); let logs = 0;
  h.api.logger = { warn() { logs++; } };
  h.abort.abort(); h.hook('gateway_start', {}, {});
  assert.equal(logs, 0);
});
interface Controller {
  resolve(resolve: () => Promise<unknown>, handoff: unknown): Promise<unknown>;
  beforeNativeDeliver<T>(payload: T, info: { kind: string }): T | null;
}
function isController(value: unknown): value is Controller {
  return plain(value) && typeof value.resolve === 'function' && typeof value.beforeNativeDeliver === 'function';
}
const context = (): OpenClawPluginToolContext<2> => ({ agentId: 'main', sessionKey: 'agent:main:main', sessionId: 'session-main',
  deliveryContext: { channel: 'whatsapp', accountId: 'test', to: '+15550000001' }, requesterSenderId: '+15550000001',
  assertInvocationCurrent() {} });
const runContext = { agentId: 'main', sessionKey: 'agent:main:main', sessionId: 'session-main', runId: 'run-main' };
const payload = () => ({ text: 'תשובה מבוקרת' });

for (const delta of [{ Provider: 'foreign' }, { Surface: 'foreign' }, { AccountId: 'foreign' },
  { SenderId: '+15550000003' }, { From: '+15550000003' }, { MessageSid: '' }, { SessionKey: '' },
  { SessionKey: 'unscoped' }, { SessionKey: 'agent:jessica-vacuum:main' }, { RawBody: ' ' }]) {
  test(`Request rejects invalid native admission before Main: ${Object.keys(delta)[0]}=${Object.values(delta)[0]}`, () => {
    const h = host(); assert.throws(() => h.turn('request', '+15550000001', delta)); h.dispose();
  });
}
test('a private captionless WhatsApp image settles without Main or a reply and leaves the next request usable', async () => {
  const h = host(), signal = new AbortController().signal;
  const media = { label: 'WhatsApp media', source: 'whatsapp', type: 'media', payload: { kind: 'image', contentType: 'image/jpeg' } };
  const image = { RawBody: '', ChannelStructuredContext: [media] };
  const turn = h.turn('image', undefined, image);
  const handoff = (ctx: unknown) => Object.freeze({ ctx, abortSignal: signal });
  let calls = 0;
  const main = async () => { calls++; h.hook('agent_end', { success: true }, runContext); return payload(); };
  assert.equal(await turn.controller.resolve(main, handoff({ ...turn.ctx })), undefined);
  assert.equal(turn.controller.beforeNativeDeliver(payload(), { kind: 'final' }), null);
  assert.equal(calls, 0);

  const audio = [{ ...media, payload: { kind: 'audio', contentType: 'audio/ogg' } }];
  assert.throws(() => h.turn('voice', undefined, { RawBody: '', ChannelStructuredContext: audio }));
  assert.throws(() => h.turn('untrusted', '+15550000003', image));
  const changed = h.turn('changed', undefined, image);
  await assert.rejects(changed.controller.resolve(main, handoff({ ...changed.ctx, ChannelStructuredContext: audio })));
  assert.equal(calls, 0);
  for (const [id, delta] of [['text', {}], ['caption', { ...image, RawBody: 'בדיקה' }], ['voice', { ChannelStructuredContext: audio }]] as const) {
    const next = h.turn(id, undefined, delta);
    await next.controller.resolve(main, handoff({ ...next.ctx }));
  }
  assert.equal(calls, 3);
  h.dispose();
});
for (const failure of ['oversized', 'source-changed', 'foreign-final', 'pre-aborted', 'disposed', 'replaced'] as const) {
  test(`Request admission fails closed before the native Main resolver: ${failure}`, async () => {
    const h = host();
    if (failure === 'oversized') { assert.throws(() => h.turn('request', '+15550000001', { RawBody: 'א'.repeat(4097) })); h.dispose(); return; }
    const turn = h.turn('request', '+15550000001', { RawBody: 'בדיקה' });
    const abort = new AbortController(), final = { ...turn.ctx };
    if (failure === 'source-changed') turn.ctx.RawBody = 'changed';
    if (failure === 'foreign-final') final.SessionKey = 'agent:foreign:main';
    if (failure === 'pre-aborted') abort.abort();
    if (failure === 'disposed') h.dispose();
    if (failure === 'replaced') h.replace({});
    let main = 0;
    await assert.rejects(turn.controller.resolve(async () => { main++; return payload(); }, Object.freeze({ ctx: final, abortSignal: abort.signal })));
    assert.equal(main, 0); assert.equal(turn.controller.beforeNativeDeliver(payload(), { kind: 'final' }), null);
    await assert.rejects(turn.controller.resolve(async () => { main++; return payload(); }, Object.freeze({ ctx: final, abortSignal: new AbortController().signal })));
    assert.equal(main, 0); h.dispose();
  });
}

for (const mode of ['original', 'missing', 'foreign-sender', 'repeated-identical'] as const) {
  test(`group current source requires its own original native sender: ${mode}`, async () => {
    const h = host(), turn = h.turn('group-request', 'fixture-group@g.us');
    const tool = { ...context(), deliveryContext: { channel: 'whatsapp', accountId: 'test', to: turn.ctx.From } };
    await turn.controller.resolve(async () => {
      const message = { role: 'user', content: turn.ctx.RawBody, idempotencyKey: 'group-native-key',
        __openclaw: { senderId: turn.ctx.SenderId, senderIdentity: { type: 'observation',
          id: mode === 'foreign-sender' ? '+15550000003' : turn.ctx.SenderId, pluginId: 'whatsapp', accountId: 'test' },
          transport: { channel: 'whatsapp', conversationRef: turn.ctx.From, messageId: turn.ctx.MessageSid } } };
      if (mode !== 'missing') h.hook('before_message_write', { message }, runContext);
      if (mode === 'repeated-identical') h.hook('before_message_write', { message: structuredClone(message) }, runContext);
      const evidence = currentNativeTurn(h.api, tool).source(tool);
      const projection = createCurrentRequestContext(evidence).projectCurrentRequest();
      if (mode === 'original' || mode === 'repeated-identical') {
        assert.equal(projection.status, 'available');
        assert.equal(projection.context.conversation.kind, 'group');
        assert.equal(projection.context.conversation.peerId, turn.ctx.From);
        assert.equal(projection.context.current.sender?.source, 'native_metadata');
        assert.equal(projection.context.current.sender?.id, turn.ctx.SenderId);
      } else assert.equal(projection.status, 'unavailable');
      h.hook('agent_end', { success: true }, runContext); return payload();
    }, Object.freeze({ ctx: { ...turn.ctx }, abortSignal: new AbortController().signal }));
    h.dispose();
  });
}

test('registration requires lifecycle and refuses another owner', () => {
  const h = host();
  assert.throws(() => registerResponseController(h.api, loadIdentityContract({ accountId: 'test', trustedRequesterIds: ['x'],
    recipients: [{ id: 'x', type: 'person', channel: 'whatsapp', to: '+15550000001' }] })), /already_owned/);
  assert.throws(() => currentNativeTurn(h.api, context()), /source_unavailable/);
  h.dispose();
});

for (const reason of ['account_missing', 'binding_missing', 'binding_invalid', 'resolver_scope_missing', 'turn_invalid'] as const) {
  test(`source refusal logs only its static branch and preserves the failure: ${reason}`, () => {
    const h = host(), tool = context(), logs: string[] = [];
    h.api.logger = { warn(message) { logs.push(message); } };
    if (reason === 'account_missing') delete tool.deliveryContext;
    if (reason === 'binding_missing') h.replace(undefined);
    if (reason === 'binding_invalid') h.replace({ privateValue: 'must-not-be-logged' });
    if (reason === 'turn_invalid') h.replace({ current() { return { privateValue: 'must-not-be-logged' }; } });
    assert.throws(() => currentNativeTurn(h.api, tool), { name: 'TypeError', message: 'native_original_source_unavailable' });
    assert.deepEqual(logs, [`benson.native_original_source_unavailable reason=${reason} registration_mode=unknown lifecycle=active`,
      'benson.native_registry_selection {"phase":"source_refusal","scope":"absent","registry":"absent"}']);
    h.dispose();
  });
}

test('diagnostic logger failure cannot change source refusal', () => {
  const h = host();
  h.api.logger = { warn() { throw new Error('logger unavailable'); } };
  assert.throws(() => currentNativeTurn(h.api, context()), { name: 'TypeError', message: 'native_original_source_unavailable' });
  h.dispose();
});

for (const mode of ['full', 'tool-discovery', 'private-value-must-not-be-logged'] as const) {
  test(`source diagnostics expose only a closed registration enum: ${mode === 'full' || mode === 'tool-discovery' ? mode : 'other'}`, () => {
    const h = host(), logs: string[] = [];
    Object.assign(h.api, { registrationMode: mode });
    h.api.logger = { warn(message) { logs.push(message); } };
    h.replace(undefined);
    assert.throws(() => currentNativeTurn(h.api, context()), { name: 'TypeError', message: 'native_original_source_unavailable' });
    assert.deepEqual(logs, [`benson.native_original_source_unavailable reason=binding_missing registration_mode=${mode === 'full' || mode === 'tool-discovery' ? mode : 'other'} lifecycle=active`,
      'benson.native_registry_selection {"phase":"source_refusal","scope":"absent","registry":"absent"}']);
    h.abort.abort();
    h.dispose();
    logs.length = 0;
    assert.throws(() => currentNativeTurn(h.api, context()), { name: 'TypeError', message: 'native_original_source_unavailable' });
    assert.deepEqual(logs, [`benson.native_original_source_unavailable reason=binding_missing registration_mode=${mode === 'full' || mode === 'tool-discovery' ? mode : 'other'} lifecycle=aborted`,
      'benson.native_registry_selection {"phase":"source_refusal","scope":"absent","registry":"absent"}']);
  });
}

test('registry diagnostic compares source and complete native declared identities without exposing them', () => {
  const record = { id: 'benson-jessica-tool', status: 'loaded', enabled: true, source: '/private/module.js', secret: 'NEVER_EMIT' };
  const first = { pluginId: record.id, names: ['jessica_task', 'jessica_read', 'jessica_task'], optional: true };
  const second = { pluginId: record.id, names: ['jessica_execute'], optional: true };
  const input = { plugins: [record], tools: [first, second], privateValue: 'NEVER_EMIT' };
  const projection = projectNativeRegistrySelection(input);
  assert.equal(projection.registry, 'present');
  assert.deepEqual(projectNativeRegistrySelection({ plugins: [record], tools: [second, { ...first, names: ['jessica_read', 'jessica_task'] }] }), projection);
  for (const tools of [[first], [first, first, second], [first, { ...second, optional: false }], [{ ...first, names: ['jessica_task'] }, second]]) {
    assert.notDeepEqual(projectNativeRegistrySelection({ plugins: [record], tools }), projection);
  }
  assert.notDeepEqual(projectNativeRegistrySelection({ ...input, plugins: [{ ...record, source: '/different/module.js' }] }), projection);
  assert.doesNotMatch(JSON.stringify(projection), /NEVER_EMIT|private|module|jessica_task/);
});

test('registry diagnostic rejects unnamed, foreign or malformed identities and distinguishes absent/duplicate owners', () => {
  const record = { id: 'benson-jessica-tool', status: 'loaded', enabled: true, source: '/module.js' };
  for (const names of [[], ['PRIVATE_NAME_NEVER_EMIT'], [17], Array(33).fill('jessica_task')]) {
    const projected = projectNativeRegistrySelection({ plugins: [record], tools: [{ pluginId: record.id, names, optional: true }] });
    assert.equal(projected.jessica?.tools, 'unavailable');
    assert.doesNotMatch(JSON.stringify(projected), /PRIVATE_NAME_NEVER_EMIT/);
  }
  assert.deepEqual(projectNativeRegistrySelection(undefined), { registry: 'absent' });
  assert.deepEqual(projectNativeRegistrySelection({ privateValue: 'NEVER_EMIT' }), { registry: 'unavailable' });
  assert.equal(projectNativeRegistrySelection({ plugins: [], tools: [] }).jessica?.record, 'absent');
  assert.equal(projectNativeRegistrySelection({ plugins: [record, record], tools: [] }).jessica?.record, 'multiple');
});

test('before-Main registry diagnostics cannot change admission or expose native input', async () => {
  for (const loggerThrows of [false, true]) {
    const h = host(), logs: string[] = [], turn = h.turn('private-request');
    h.api.logger = { warn(message) { if (loggerThrows) throw Error('private logger exception'); logs.push(message); } };
    let main = 0;
    await turn.controller.resolve(async () => { main++; h.hook('agent_end', { success: true }, runContext); return payload(); },
      Object.freeze({ ctx: { ...turn.ctx }, abortSignal: new AbortController().signal }));
    assert.equal(main, 1);
    assert.deepEqual(logs, loggerThrows ? [] : [
      'benson.native_registry_selection {"phase":"before_main","scope":"absent","registry":"absent"}',
      'benson.native_registration_owner {"phase":"before_main","sameRegistryAsSelected":"unavailable","registry":"absent"}',
    ]);
    h.dispose();
  }
});

test('native metadata and discovery modes create no runtime registration or configuration reads', () => {
  const register: unknown = entry.register; assert.equal(typeof register, 'function');
  if (typeof register !== 'function') throw new Error('Missing native entry');
  for (const registrationMode of ['discovery', 'tool-discovery', 'setup-only', 'setup-runtime', 'cli-metadata']) {
    register({ registrationMode });
  }
});

test('concurrent native resolver scopes cannot borrow each other\'s original request', async () => {
  const h = host(), a = h.turn('request-a'), b = h.turn('request-b');
  let release: (() => void) | undefined;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const execute = async (turn: typeof a, expected: string) => turn.controller.resolve(async () => {
    await barrier;
    const source = currentNativeTurn(h.api, context()).source(context()).currentTurn();
    assert(plain(source)); assert.equal(source.entryId, expected);
    h.hook('agent_end', { success: true }, { ...runContext, runId: expected });
    return payload();
  }, Object.freeze({ ctx: { ...turn.ctx }, abortSignal: new AbortController().signal }));
  const first = execute(a, 'request-a'), second = execute(b, 'request-b');
  assert(release); release();
  const resolved = await Promise.all([first, second]);
  assert.deepEqual(a.controller.beforeNativeDeliver(resolved[0], { kind: 'final' }), payload());
  assert.deepEqual(b.controller.beforeNativeDeliver(resolved[1], { kind: 'final' }), payload());
  h.dispose();
});

test('original source crosses async work and retires after resolution; final delivery keeps independent native custody', async () => {
  const h = host(), turn = h.turn(), abort = new AbortController(), tool = context();
  let retained: ReturnType<typeof currentNativeTurn> | undefined;
  const result = await turn.controller.resolve(async () => {
    await Promise.resolve();
    retained = currentNativeTurn(h.api, tool);
    const source = retained.source(tool).currentTurn(); assert(plain(source));
    assert.equal(source.entryId, 'request-1');
    assert.throws(() => retained?.source({ ...tool, requesterSenderId: '+15550000003' }), /source_mismatch/);
    h.hook('agent_end', { success: true }, runContext);
    return payload();
  }, Object.freeze({ ctx: { ...turn.ctx }, abortSignal: abort.signal }));
  assert(retained); const retired = retained;
  assert.throws(() => retired.source(tool), /source_mismatch/);
  assert.deepEqual(result, payload());
  assert.deepEqual(turn.controller.beforeNativeDeliver(result, { kind: 'final' }), payload());
  assert.equal(turn.controller.beforeNativeDeliver(result, { kind: 'final' }), null);
  h.dispose();
});

for (const failure of ['abort', 'dispose', 'replace', 'source-change', 'native-context-change'] as const) {
  test(`authority is checked again before native delivery: ${failure}`, async () => {
    const h = host(), turn = h.turn(), abort = new AbortController(), native = { ...turn.ctx };
    const result = await turn.controller.resolve(async () => {
      h.hook('agent_end', { success: true }, runContext); return payload();
    }, Object.freeze({ ctx: native, abortSignal: abort.signal }));
    if (failure === 'abort') abort.abort();
    if (failure === 'dispose') h.dispose();
    if (failure === 'replace') h.replace({});
    if (failure === 'source-change') turn.ctx.RawBody = 'changed';
    if (failure === 'native-context-change') native.From = '+15550000003';
    assert.equal(turn.controller.beforeNativeDeliver(result, { kind: 'final' }), null);
    h.dispose();
  });
}

test('explicit unverified task failure authorizes only the uncertain Response, once', async () => {
  const h = host(), turn = h.turn(), tool = context();
  const result = await turn.controller.resolve(async () => {
    h.hook('before_tool_call', { toolName: 'reminder_task', toolCallId: 'failed', runId: runContext.runId },
      { ...runContext, toolCallId: 'failed' });
    const native = currentNativeTurn(h.api, tool);
    const report = native.recordUnverified;
    assert(report);
    assert.throws(() => report(tool, 'foreign', 'reminder_task'), /call_unbound/);
    assert.throws(() => report(tool, 'failed', 'jessica_task'), /result_unbound/);
    report(tool, 'failed', 'reminder_task');
    assert.throws(() => report(tool, 'failed', 'reminder_task'), /result_unbound/);
    assert.throws(() => native.record(tool, 'failed', {}, () => {}), /result_unbound/);
    h.hook('agent_end', { success: true }, runContext);
    return { text: 'A fabricated success' };
  }, Object.freeze({ ctx: turn.ctx, abortSignal: new AbortController().signal }));
  assert(plain(result) && typeof result.text === 'string');
  assert.match(result.text, /ייתכן שהפעולה בוצעה/);
  assert.doesNotMatch(result.text, /fabricated/);
  assert.deepEqual(turn.controller.beforeNativeDeliver(result, { kind: 'final' }), result);
  assert.equal(turn.controller.beforeNativeDeliver(result, { kind: 'final' }), null);
  h.dispose();
});

test('missing task settlement cannot become an ordinary reply', async () => {
  const h = host(), turn = h.turn(), abort = new AbortController();
  await assert.rejects(turn.controller.resolve(async () => {
    h.hook('before_tool_call', { toolName: 'jessica_task', toolCallId: 'call-1', runId: runContext.runId },
      { ...runContext, toolCallId: 'call-1' });
    const native = currentNativeTurn(h.api, context());
    assert.deepEqual(native.caller(context(), 'call-1'), runContext);
    assert.throws(() => native.caller(context(), 'forged'), /call_unbound/);
    h.hook('agent_end', { success: true }, runContext); return payload();
  }, Object.freeze({ ctx: turn.ctx, abortSignal: abort.signal })), /result_missing/);
  h.dispose();
});

for (const failure of ['missing-write', 'malformed-write', 'duplicate-write', 'changed-repeat', 'foreign-session'] as const) {
  test(`resolver history cannot accept unverifiable write custody: ${failure}`, async () => {
    const h = host(), turn = h.turn(), tool = context();
    await turn.controller.resolve(async () => {
      const message = { role: 'user', content: turn.ctx.RawBody, idempotencyKey: 'native-key',
        __openclaw: { senderId: turn.ctx.SenderId, senderIdentity: { type: 'observation', id: turn.ctx.SenderId,
          pluginId: 'whatsapp', accountId: 'test' }, transport: { channel: 'whatsapp',
          conversationRef: 'native-conversation', messageId: turn.ctx.MessageSid } } };
      if (failure === 'malformed-write') message.content += 'changed';
      const writeContext = { ...runContext, sessionKey: failure === 'foreign-session' ? 'foreign' : runContext.sessionKey };
      if (failure !== 'missing-write') h.hook('before_message_write', { message }, writeContext);
      if (failure === 'duplicate-write' || failure === 'changed-repeat') {
        const conflicting = { ...message, ...failure === 'duplicate-write' ? { idempotencyKey: 'different-native-key' } : { content: message.content + 'changed' } };
        h.hook('before_message_write', { message: conflicting }, writeContext);
        h.hook('before_message_write', { message }, writeContext); // A later valid observation cannot restore retired custody.
      }
      await assert.rejects(currentNativeTurn(h.api, tool).originalUserTurns(tool), /context_unavailable/);
      h.hook('agent_end', { success: true }, runContext); return payload();
    }, Object.freeze({ ctx: turn.ctx, abortSignal: new AbortController().signal }));
    h.dispose();
  });
}

for (const failure of ['missing-terminal', 'foreign-handoff', 'pre-aborted', 'extra-handoff-field'] as const) {
  test(`invalid native resolver evidence blocks before candidate delivery: ${failure}`, async () => {
    const h = host(), turn = h.turn(), abort = new AbortController();
    if (failure === 'pre-aborted') abort.abort();
    const ctx = failure === 'foreign-handoff' ? { ...turn.ctx, AccountId: 'foreign' } : turn.ctx;
    await assert.rejects(turn.controller.resolve(async () => payload(), Object.freeze({ ctx, abortSignal: abort.signal,
      ...failure === 'extra-handoff-field' ? { injected: true } : {} })));
    assert.equal(turn.controller.beforeNativeDeliver(payload(), { kind: 'final' }), null);
    h.dispose();
  });
}

// Source/isolated proof only: native adapter owners plus an inert domain device.
for (const fault of ['none', 'cancel-before-effect', 'domain-before-effect', 'permission-before-effect', 'cancel-before-prepare', 'cancel-before-deliver', 'domain-retired',
  'permission-revoked', 'route-changed', 'altered-result'] as const) {
  test(`ingress room E2E: ${fault}`, async () => {
    const h = host('tal'), f = deviceFixture(), abort = new AbortController(), toolContext = context();
    let toolLive = true, domainLive = true, permitted = true, effects = 0, reads = 0;
    toolContext.assertInvocationCurrent = () => assert(toolLive, 'Tool retired');
    const native = h.turn('real-source-shaped-id', '+15550000001', { RawBody: 'Clean the living room' });
    const roster = { accountId: 'test', approvedIds: loadPolicy(f.policy).rules.map(rule => rule.subject),
      subjectForRoute: (route: string) => route === '+15550000001' ? 'tal' : null };
    const executor = createJessicaExecutor({ registryConfig: f.registry, policyConfig: f.policy, store: f.store,
      clock: f.clock, wait: async () => {}, pollCounts: { clean: 1 }, driver: {
        async read() { reads++; await Promise.resolve(); if (fault === 'cancel-before-effect') abort.abort();
          if (fault === 'domain-before-effect') domainLive = false;
          if (fault === 'permission-before-effect') permitted = false;
          return structuredClone(f.evidence); },
        async dispatch(step, guard) {
          assert.equal(step.kind, 'command'); await guard.assertMutationCurrent(); guard.assertCurrent(); effects++; f.tick();
          const at = f.clock().toISOString();
          f.evidence.status = { observedAt: at, sourceUpdatedAt: at, state: 'cleaning', activeSegments: [f.room.segmentId], currentSegment: null };
          f.evidence.taskStatus = { observedAt: at, sourceUpdatedAt: at, state: 'room_cleaning' };
          f.evidence.taskDevice = { value:3, sourceReadAt:at };
          return { accepted: true };
        } } });
    let captured: ReturnType<typeof currentNativeTurn> | undefined;
    const resolved = native.controller.resolve(async () => {
      const turn = currentNativeTurn(h.api, toolContext); captured = turn;
      const source = turn.currentInput(toolContext);
      assert.equal(source.origin.inputId, ingressInputId(source.binding, native.ctx.MessageSid));
      assert.equal(source.origin.textHash, ingressTextHash(native.ctx.RawBody));
      assert.equal('cutoff' in source, false);
      h.hook('before_tool_call', { toolName: 'jessica_task', toolCallId: 'ingress-call', runId: runContext.runId }, { ...runContext, toolCallId: 'ingress-call' });
      const factory = createJessicaTaskToolFactory({ roster, policy: loadPolicy(f.policy), clock: f.clock,
        async read() { throw Error('No read fallback'); }, roomAction: { registryConfig: f.registry, executor,
          async source() { return source; }, assertResultCurrent() { assert(domainLive, 'Jessica retired'); assert(permitted, 'Permission revoked'); } },
        jsonResult(value, callId, retained) {
          assert(retained); retained();
          const recorded = structuredClone(value);
          if (fault === 'altered-result') recorded.domain = 'reminder';
          turn.record(toolContext, callId, recorded, retained);
          return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value };
        } });
      const tool = factory(toolContext); assert(tool && !Array.isArray(tool));
      const result = await tool.execute('ingress-call', createTaskEnvelope(native.ctx.RawBody), abort.signal, undefined);
      assert(plain(result.details)); assert.equal(result.details.executionMode, 'deterministic');
      assert.equal(result.details.operation, 'clean');
      const before = await executor.state.resource(); assert(before.owner);
      const operation = await executor.state.correlation(before.owner.operationId); assert(operation);
      assert.equal(operation.version, '2'); assert.deepEqual(operation.origin, source.origin);
      // No surviving Tool authority may be needed to authorize this exact result.
      toolLive = false;
      assert.throws(() => source.assertCurrent(), /Tool retired/);
      source.assertRetainedCurrent();
      if (fault === 'cancel-before-prepare') abort.abort();
      if (fault === 'domain-retired') domainLive = false;
      if (fault === 'permission-revoked') permitted = false;
      h.hook('agent_end', { success: true }, runContext);
      return { text: 'Untrusted model wording' };
    }, Object.freeze({ ctx: { ...native.ctx }, abortSignal: abort.signal }));
    if (['cancel-before-effect', 'domain-before-effect', 'permission-before-effect', 'cancel-before-prepare', 'domain-retired', 'permission-revoked', 'altered-result'].includes(fault)) {
      await assert.rejects(resolved); assert.equal(effects, ['cancel-before-effect', 'domain-before-effect', 'permission-before-effect'].includes(fault) ? 0 : 1);
      assert.equal(native.controller.beforeNativeDeliver(payload(), { kind: 'final' }), null);
    } else {
      const approved = await resolved; assert(plain(approved));
      assert.equal(approved.text, 'ג׳סיקה קיבלה את המשימה לנקות את הסלון.'); assert.equal(effects, 1); assert(reads > 0);
      assert(captured); const retainedTurn = captured; assert.throws(() => retainedTurn.source(toolContext));
      if (fault === 'cancel-before-deliver') abort.abort();
      if (fault === 'route-changed') native.ctx.From = '+15550000003';
      assert.equal(native.controller.beforeNativeDeliver(approved, { kind: 'final' }), fault === 'none' ? approved : null);
      assert.equal(native.controller.beforeNativeDeliver(approved, { kind: 'final' }), null);
    }
    h.dispose();
  });
}
