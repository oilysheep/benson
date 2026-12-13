import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { OpenClawPluginToolFactory, OpenClawPluginToolContext } from 'openclaw/plugin-sdk/plugin-entry';
import entry from '../src/index.js';
import { PublicSchemas } from '../../../../../agents/reminder-service/lib/schemas.js';
import { loadCanonicalIdentityContract } from '../src/identity.js';
import { plain } from '../../../benson-routing/core/value.js';

test('Reminder discovery forwards only native hooks without accessing resources', () => {
  const register: unknown = entry.register; assert.equal(typeof register, 'function');
  if (typeof register !== 'function') assert.fail('register unavailable');
  const hooks: string[] = [];
  register({ registrationMode: 'discovery', on(name: string) { hooks.push(name); } });
  assert.deepEqual(hooks, ['before_tool_call', 'after_tool_call', 'agent_end']);
  for (const registrationMode of ['setup-only', 'setup-runtime', 'cli-metadata']) {
    register({ registrationMode });
  }
});
function fixture(registrationMode: 'full' | 'tool-discovery' = 'full', binding?: unknown) {
  const tools = new Map<string, OpenClawPluginToolFactory<2>['create']>();
  const hooks: string[] = [], disposals: (() => void)[] = [], signal = new AbortController();
  const register: unknown = entry.register; assert.equal(typeof register, 'function');
  if (typeof register !== 'function') assert.fail('register unavailable');
  const resources: string[] = [];
  register({ registrationMode, resolvePath(input: string) {
    resources.push(input); return resolve('output/typescript/integrations/openclaw/plugins/benson-reminder-tool', input);
  }, lifecycle: { signal: signal.signal,
    onDispose(callback: () => void) { disposals.push(callback); } },
    on(name: string) { hooks.push(name); },
    runtime: { channel: { runtimeContexts: { get() { return binding; } } } },
    registerTool(factory: OpenClawPluginToolFactory<2>, options: { name: string; optional: boolean }) {
      assert.equal(factory.contextVersion, 2); assert.equal(options.optional, true); assert(!tools.has(options.name));
      tools.set(options.name, factory.create);
    },
  });
  return { tools, hooks, disposals, signal, resources };
}
test('Reminder typed entry registers the exact existing manifest roster and leaves unbound raw tools unavailable', () => {
  const f = fixture();
  assert.deepEqual(f.resources, ['../../../../agents/reminder-service/config/recipients.json',
    '../../../../agents/reminder-service/tools/reminder-service', '../../patches/tool-execution-receipts/manifest.json']);
  const manifest: unknown = JSON.parse(readFileSync('integrations/openclaw/plugins/benson-reminder-tool/openclaw.plugin.json', 'utf8'));
  assert(plain(manifest) && plain(manifest.contracts) && Array.isArray(manifest.contracts.tools));
  assert.deepEqual([...f.tools.keys()].sort(), [...manifest.contracts.tools].sort());
  assert.deepEqual(f.hooks, ['before_tool_call', 'after_tool_call', 'agent_end']);
  for (const name of Object.keys(PublicSchemas)) {
    const factory = f.tools.get(name); assert(factory);
    assert.equal(factory({ agentId: 'main', assertInvocationCurrent() {} }), null);
    assert.equal(factory({ agentId: 'reminder-service', sessionKey: 'agent:reminder-service:subagent:unbound',
      assertInvocationCurrent() {} }), null);
  }
  const create = f.tools.get('reminder_task'); assert(create);
  assert.equal(create({ agentId: 'reminder-service', assertInvocationCurrent() {} }), null);
  for (const dispose of f.disposals) dispose();
});

test('Reminder tool-discovery registers schemas without Domain Run hooks or resource access', async () => {
  const f = fixture('tool-discovery');
  assert.deepEqual(f.hooks, []); assert.deepEqual(f.disposals, []);
  const full = fixture();
  assert.deepEqual(f.resources, full.resources);
  assert.deepEqual([...f.tools.keys()].sort(), [...full.tools.keys()].sort());
  const create = f.tools.get('reminder_task'), fullCreate = full.tools.get('reminder_task'); assert(create && fullCreate);
  const context: OpenClawPluginToolContext<2> = { agentId: 'main', assertInvocationCurrent() {} };
  const tool = create(context), fullTool = fullCreate(context); assert(tool && !Array.isArray(tool) && fullTool && !Array.isArray(fullTool));
  assert.deepEqual(tool.parameters, fullTool.parameters);
  assert.equal(tool.catalogMode, 'direct-only');
  assert.equal(fullTool.catalogMode, 'direct-only');
  await assert.rejects(tool.execute('call', { operation: 'list' }), /native_original_source_unavailable/);
  assert.deepEqual(f.resources, ['../../../../agents/reminder-service/config/recipients.json',
    '../../../../agents/reminder-service/tools/reminder-service', '../../patches/tool-execution-receipts/manifest.json']);
  for (const name of Object.keys(PublicSchemas)) assert.equal(f.tools.get(name)?.({ agentId: 'reminder-service', assertInvocationCurrent() {} }), null);
  for (const dispose of full.disposals) dispose();
});
test('Reminder list and intent reject missing shared native source before transaction or child launch', async () => {
  const f = fixture(), identities = loadCanonicalIdentityContract();
  const roster: unknown = JSON.parse(readFileSync('agents/reminder-service/config/recipients.json', 'utf8'));
  assert(plain(roster) && Array.isArray(roster.recipients));
  const recipient = roster.recipients.find(item => plain(item) && item.id === identities.trustedRequesterIds[0]);
  assert(plain(recipient) && typeof recipient.to === 'string');
  const context: OpenClawPluginToolContext<2> = { agentId: 'main', sessionKey: 'main', sessionId: 'main-id',
    deliveryContext: { channel: 'whatsapp', accountId: identities.accountId, to: recipient.to },
    requesterSenderId: recipient.to, assertInvocationCurrent() {} };
  const create = f.tools.get('reminder_task'); assert(create);
  const tool = create(context); assert(tool && !Array.isArray(tool));
  for (const args of [{ operation: 'list' }, { kind: 'benson.self-contained-request', version: 1, request: 'fixture request' }]) {
    await assert.rejects(tool.execute('call', args), /native_original_source_unavailable/);
  }
  for (const dispose of f.disposals) dispose();
});
test('emitted receipt manifest is the exact canonical pin, with no second configuration owner', () => {
  assert.deepEqual(readFileSync(new URL('../../../patches/tool-execution-receipts/manifest.json', import.meta.url)),
    readFileSync('integrations/openclaw/patches/tool-execution-receipts/manifest.json'));
});

test('registered Reminder separates exact v1 current input from unavailable v2 history before launch', async () => {
  const identities = loadCanonicalIdentityContract();
  const roster: unknown = JSON.parse(readFileSync('agents/reminder-service/config/recipients.json', 'utf8'));
  assert(plain(roster) && Array.isArray(roster.recipients));
  const recipient = roster.recipients.find(item => plain(item) && item.id === identities.trustedRequesterIds[0]);
  assert(plain(recipient) && typeof recipient.to === 'string');
  const peer = recipient.to, accountId = identities.accountId, sessionKey = 'agent:main:main';
  const context = { agentId: 'main', sessionKey, sessionId: 'session-id', requesterSenderId: peer,
    deliveryContext: { channel: 'whatsapp', accountId, to: peer }, assertInvocationCurrent() {} };
  const request = 'Remind me daily at 10:00 to drink water and add one ten-minute Calendar event tomorrow at 10:00.';
  let historyReads = 0, records = 0;
  const turn = {
    caller() { return { ...context, runId: 'run-id' }; }, assertCurrent() {},
    currentInput() { assert.fail('Reminder retains MessageSid, not the Jessica operation digest'); },
    source() { return { request, binding: { conversationRef: sessionKey, channel: 'whatsapp', accountId,
      kind: 'direct', peerId: peer, threadId: null, requesterId: peer },
      currentTurn: () => ({ entryId: 'message-sid', role: 'user', text: request, inputProvenance: { kind: 'external_user' },
        sender: { source: 'canonical_peer_binding', id: peer, channel: 'whatsapp', accountId } }),
      assertCurrent() {}, assertAuthorized() {} }; },
    async originalUserTurns() { historyReads++; throw new TypeError('native_original_history_resource_bounds_unavailable'); },
    record() { records++; },
  };
  // Discovery has no collector. Reaching that fence proves v1 admission without launching a child.
  const f = fixture('tool-discovery', { current: () => turn });
  const create = f.tools.get('reminder_task'); assert(create);
  const task = { kind: 'benson.self-contained-request', version: 1, request };
  const tool = create(context); assert(tool && !Array.isArray(tool));
  await assert.rejects(tool.execute('call', task), /reminder_native_scope_unavailable/);
  const stale = fixture('full', { current: () => turn }).tools.get('reminder_task')?.(context);
  assert(stale && !Array.isArray(stale));
  await assert.rejects(stale.execute('call', task), /reminder_failure_reporting_unavailable/);
  assert.equal(historyReads, 0); assert.equal(records, 0);
  for (const pending of [null, { schemaVersion: 1, domain: 'reminder', binding: { requesterId: peer, conversationId: sessionKey },
    contextId: sessionKey, revision: 1, currentEvidenceId: 'previous' }]) {
    const continuation: ReturnType<OpenClawPluginToolFactory<2>['create']> = create(context); assert(continuation && !Array.isArray(continuation));
    const args = { ...task, version: 2, pending };
    const details: unknown = (await continuation.execute('continuation', args)).details;
    assert(plain(details) && plain(details.outcome) && plain(details.effects));
    assert.equal(details.executionMode, 'deterministic'); assert.equal(details.outcome.status, 'failure');
    assert.equal(details.effects.status, 'none'); assert.equal(details.pendingContext, null);
    assert(plain(details.failures) && plain(details.failures.handling));
    assert.equal(details.failures.domain, null); assert.equal(details.failures.handling.code, 'REMINDER_HISTORY_UNAVAILABLE');
    assert(plain(details.content) && details.content.state === 'usable');
    assert(!JSON.stringify(details).includes('native_original'));
    await assert.rejects(continuation.execute('duplicate', args), /already_started/);
  }
  assert.equal(historyReads, 2); assert.equal(records, 2);
});
