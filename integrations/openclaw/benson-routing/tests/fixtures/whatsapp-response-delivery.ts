import { loadNotificationSender } from '../../adapters/openclaw/completion-notification.js';
import { readToolExecutionEvidence } from '../../core/tool-execution-evidence.js';
import { observeOpenClawToolExecution } from '../../adapters/openclaw/tool-execution-evidence.js';
import { acquireOriginalUserTurns, retainOriginalUserWrite } from '../../adapters/openclaw/conversation.js';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { EventEmitter, once } from 'node:events';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import { copyReplyPayloadMetadata } from 'openclaw/plugin-sdk/reply-payload';
import { getReplyFromConfig, type GetReplyOptions, type ReplyPayload } from 'openclaw/plugin-sdk/reply-runtime';
import { createMainResponseDelivery, createDirectReadResponseDelivery, createDirectAgenticResponseDelivery } from '../../core/response-control.js';
import { createSourceAdmissionController, createNativeDispatchRunAdmissionController, projectRequestAdmission } from '../../core/request-control.js';
import { executeJessicaStatusTask } from '../../../../../agents/jessica-vacuum/lib/task.js';
import { VACUUM_ENTITY } from '../../../../../agents/jessica-vacuum/lib/ha-read.js';
import { resolveTrustedIdentity } from '../../../../../agents/jessica-vacuum/lib/identity.js';
import { createResponseEnvelope, createResponseV4Envelope } from '../../core/legacy-response.js';
import { validateDomainResultEnvelope, readDomainFactsData } from '../../core/domain-result.js';
import { createJessicaTaskToolFactory } from '../../../plugins/benson-jessica-tool/src/tool.js';
import { loadPolicy, authorize } from '../../../../../agents/jessica-vacuum/lib/policy.js';
import { DomainError } from '../../../../../agents/jessica-vacuum/lib/errors.js';
import { validateResult } from '../../../../../agents/jessica-vacuum/lib/results.js';
import { renderJessicaDomainResult } from '../../../../../agents/jessica-vacuum/lib/presentation.js';
import { runReminderNativeTask } from '../../../plugins/benson-reminder-tool/src/completion.js';
import { createReminderTaskToolFactory, createReminderToolFactory } from '../../../plugins/benson-reminder-tool/src/tool.js';
import { loadIdentityContract } from '../../../../../agents/reminder-service/lib/identity.js';
import { renderReminderDomainResult } from '../../../../../agents/reminder-service/lib/presentation.js';
import { plain, boundedCopy } from '../../core/value.js';
import { isolated, worker, writeReport, registerCompletionV6Proof, REMINDER_CREATE_TEXT, PRODUCT_REMINDER_CREATE_TEXT, PRODUCT_REMINDER_PENDING_TEXT, PRODUCT_REMINDER_ANSWER_TEXT, JESSICA_MUTATION_TEXT, REMINDER_DELETE_TEXT } from './native-correlation.js';
import type { Binding6 } from '../../core/completion-contracts.js';
import { validateCompletion } from '../../core/completion.js';
import type { CurrentRequestEvidence, CurrentRequestProjection } from '../../core/conversation-context.js';
import { schemaForTool } from '../../../../../agents/reminder-service/lib/tool-contracts.js';
import type { Dependencies } from '../../../../../agents/reminder-service/lib/service.js';

type Dispatch = OpenClawPluginApi['runtime']['channel']['reply']['dispatchReplyFromConfig'];
type Dispatcher = Parameters<Dispatch>[0]['dispatcher'];
type NativeModule = {
  createBensonResponseDispatch(native: Dispatch, runtime: unknown, account: string, signal: AbortSignal): Dispatch;
  deliverWebReply(params: Record<string, unknown>): Promise<unknown>;
  normalizeWhatsAppSendResult(value: unknown, kind: string): unknown;
};

// Version-bound test transport seam, installed by --import before plugin loading.
// The pinned Plugin owns the monitor, listener, identity, ingress and delivery.
const monitorOnly = process.env.BENSON_NATIVE_WHATSAPP_MONITOR_ONLY === '1';
const installerOnly = process.env.BENSON_NATIVE_WHATSAPP_INSTALLER_ONLY === '1';
const reminderProductOnly = process.env.BENSON_NATIVE_REMINDER_PRODUCT_ONLY === '1';
const startupRegistryOnly = process.env.BENSON_NATIVE_STARTUP_REGISTRY_ONLY === '1';
const g2DemoOnly = process.env.BENSON_NATIVE_G2_DEMO_ONLY === '1';
const startupEffects = { agentRuns: 0, toolCalls: 0, socketAttempts: 0 };
const startupRegistryLog = () => '/tmp/openclaw/openclaw-' + new Date().toISOString().slice(0, 10) + '.log';
function startupRegistryMessages(): unknown[] {
  const marker = 'benson.native_registration_owner ', path = startupRegistryLog();
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(line => line.includes(marker)).map(line => {
    const outer: unknown = JSON.parse(line); assert(plain(outer));
    const message = Object.values(outer).find(value => typeof value === 'string' && value.includes(marker));
    assert(typeof message === 'string');
    const value: unknown = JSON.parse(message.slice(message.indexOf(marker) + marker.length)); assert(plain(value));
    return value;
  }).filter(value => value.phase === 'gateway_start');
}
const transportSlot = '__bensonIsolatedWhatsAppSocketFactory';
const transportGlobal = globalThis as unknown as Record<string, unknown>;
if (startupRegistryOnly) {
  isolated();
  assert.equal(process.env.OPENCLAW_SKIP_CHANNELS, '1');
  assert.equal(process.env.OPENCLAW_SKIP_CRON, '1');
  transportGlobal[transportSlot] = () => { startupEffects.socketAttempts++; throw new Error('Startup-only fixture forbids sockets'); };
}
if (monitorOnly && process.env.BENSON_NATIVE_CONNECTION_DIAGNOSTIC_ONLY !== '1' && transportGlobal.__bensonIsolatedWhatsAppLoaderInstalled !== true) {
  isolated();
  transportGlobal.__bensonIsolatedWhatsAppLoaderInstalled = true;
  registerHooks({ load(url, context, nextLoad) {
    if (reminderProductOnly && new URL(url).pathname.endsWith('/adapters/openclaw/request.js') && !new URL(url).searchParams.has('benson-original')) {
      // Observe the real product controller after successful admission. This
      // wrapper neither grants authority nor substitutes a fixture controller.
      return { format: 'module', shortCircuit: true, source:
        `export * from ${JSON.stringify(url + '?benson-original')};
         import {createNativeMainRequestAdmission as actual} from ${JSON.stringify(url + '?benson-original')};
         export function createNativeMainRequestAdmission(...args) {
           const request = actual(...args);
           return Object.freeze({...request, admit(ctx) {
             const admitted = request.admit(ctx);
             if (admitted === null) return null;
             const events = globalThis.__bensonIsolatedRequestEvents ??= [];
             events.push({phase:'admitted-main',requestId:admitted.requestId,sessionKey:admitted.sessionKey,destination:admitted.destination});
             return admitted;
           }});
         }` };
    }
    if (reminderProductOnly && new URL(url).pathname.endsWith('/ha-transport.js') && !new URL(url).searchParams.has('benson-original')) {
      return { format: 'module', shortCircuit: true, source:
        `export * from ${JSON.stringify(url + '?benson-original')};
         import {createHaTransport as actual} from ${JSON.stringify(url + '?benson-original')};
         export function createHaTransport() { return actual({
           readCredential: async () => 'synthetic-isolated-only',
           async fetchImpl(url, options) {
             if (options.method !== 'GET') throw new Error('Only synthetic reads are allowed');
             const paths = globalThis.__bensonIsolatedHaReads ??= []; paths.push(url);
             const value = url.endsWith('/api/states') ? [] : {entity_id:${JSON.stringify(VACUUM_ENTITY)},state:'docked',
               attributes:{battery:90,active_segments:[],current_segment:null},last_updated:new Date(Date.now()-1000).toISOString()};
             return new Response(JSON.stringify(value), {status:200});
           }
         }); }` };
    }
    if (new URL(url).pathname.endsWith('/socket-close-BvdLXlbQ.mjs') && !new URL(url).searchParams.has('benson-original')) {
      const loaded = nextLoad(url, context);
      assert.equal(createHash('sha256').update(String(loaded.source)).digest('hex'), 'cbaf38b5c0329b5696564950a5caeaecd4eed86666c29fc6aaaca85805cdaafd');
      return {
        format: 'module', shortCircuit: true,
        source: `export * from ${JSON.stringify(url + '?benson-original')};
        export const r = (...args) => {
          const factory = globalThis[${JSON.stringify(transportSlot)}];
          if (typeof factory !== 'function') throw new Error('Isolated socket factory unavailable');
          return factory(...args);
        };`,
      };
    }
    return nextLoad(url, context);
  } });
}

type BusinessProof = {
  responseSchemaVersion?: 4; clock: Date; reads: number; guards: (() => void)[];
  results: ReturnType<typeof validateDomainResultEnvelope>[];
  calls: { callId: string; runId: string | undefined; sessionId: string; sessionKey: string }[];
  agenticActive: boolean; reminderActive: boolean; agenticCurrent?: () => void;
  directCase: string; directCurrent?: () => void;
  directRuns: Map<string, NonNullable<ReturnType<typeof registerCompletionV6Proof>>['runDirect']>;
  completion?: { binding: Binding6; backendReads: number; negativeEvidenceCases: number; demonstration?: unknown };
  createActive: boolean; mutationActive: boolean; reminderOperation: 'create' | 'delete'; createSource?: CurrentRequestEvidence;
};

// Read-only installed-API inventory. Observation is deliberately not exposed
// as domain authority: final-effect custody still needs separate acceptance.
const supportedTranscriptProbe = { writes: 0, reads: 0, persistedMatches: 0,
  resolverScopeMatches: 0, synchronousVersionMatches: 0,
  originalTextMatches: 0, originalSenderMatches: 0, originalProvenanceMatches: 0, originalProvenanceAbsent: 0,
  synchronousPayloadMatches: 0, acquiredOriginalContexts: 0, settledOriginalContexts: 0,
  rawPages: 0, rawVisibleMatches: 0, rawCursorContinuations: 0,
  rawShapes: [] as string[],
  acquiredTaskHistories: 0, taskResultCounts: [] as number[], historyDisabled: 0,
  missing: 0, promptAdmissionIds: 0, errors: [] as string[] };
const supportedWriteScope = new AsyncLocalStorage<Readonly<{ requestId: string; text: unknown; senderId: unknown; accountId: unknown }>>();

// Fixture consumer of the approved additive contract, not a business grant.
function readNativeHandoff(raw: unknown, expected: Record<string, unknown>) {
  assert(plain(raw) && Object.isFrozen(raw), 'Frozen native handoff required');
  assert.deepEqual(Reflect.ownKeys(raw).sort(), ['abortSignal', 'ctx']);
  assert(plain(raw.ctx)); assert(raw.abortSignal instanceof AbortSignal, 'Native dispatch signal required');
  const ctx = raw.ctx, abortSignal = raw.abortSignal;
  const keys = ['Provider', 'Surface', 'AccountId', 'SenderId', 'From', 'To', 'MessageSid', 'SessionKey'];
  const binding = Object.freeze(Object.fromEntries(keys.map(key => [key, expected[key]])));
  const assertCurrent = () => {
    abortSignal.throwIfAborted();
    for (const key of keys) assert.equal(ctx[key], binding[key], `Native handoff ${key} changed`);
  };
  assertCurrent();
  return Object.freeze({ ctx, abortSignal, assertCurrent });
}

async function monitorProof(api: OpenClawPluginApi, business: BusinessProof) {
  isolated();
  if (installerOnly) console.error('Isolated WhatsApp: loaded monitor proof');
  // Read-only test visibility into the host's actual registered, instance-wrapped
  // entry. Never unwrap it or synthesize its plugin/lifecycle authority.
  const registryUrl = '/repo/node_modules/openclaw/dist/registry-loaded-BqhugwOe.mjs';
  const registry = await import(registryUrl) as { r(id: string): {
    plugin: { id: string; config: { resolveAccount(cfg: unknown, id: string): unknown };
      gateway: { startAccount(ctx: unknown): Promise<unknown> } };
    resolveChannelRuntime(): OpenClawPluginApi['runtime']['channel'];
    captureReadAuthority(): (() => boolean) | undefined;
  } | undefined };
  const registration = registry.r('whatsapp'); assert(registration);
  assert.equal(registration.plugin.id, 'whatsapp');
  const readAuthority = registration.captureReadAuthority();
  if (installerOnly) assert.equal(readAuthority?.(), true, 'Native official installation must establish live read authority');
  const channel = registration.resolveChannelRuntime();
  const cases: unknown[] = [];
  // Native durable ingress retains failed admissions. Independent account scopes
  // prevent one negative case's recovery row becoming another case's input.
  // Two successful Main cases reuse one account to prove authorized prior Task
  // custody across native monitor replacement, without reusing failed ingress.
  for (const [index, name] of ['success-and-duplicate', 'rejection', 'missing-binding', 'foreign-account',
    'disallowed-sender', 'retired-binding', 'model-fallback', 'cancel-after-resolution',
    ...installerOnly ? ['main-domain-read', 'direct-read', 'direct-read-failure', 'direct-denied', 'direct-revoked-read', 'direct-cancel-read',
      'direct-destination-changed', 'direct-duplicate', 'direct-payload-changed', 'direct-missing-authority', 'main-domain-agentic', 'main-reminder-read',
      'direct-agentic-read', 'direct-agentic-cancel', 'main-reminder-create', 'main-jessica-mutation', 'main-reminder-delete'] : []]
      .filter(name => !g2DemoOnly || name === 'main-domain-agentic').entries()) {
    const mutation = name === 'main-jessica-mutation';
    const agentic = name === 'main-domain-agentic' || mutation;
    business.mutationActive = mutation;
    const reminderDelete = name === 'main-reminder-delete';
    const reminderCreate = name === 'main-reminder-create' || reminderDelete;
    business.reminderOperation = reminderDelete ? 'delete' : 'create';
    const reminder = name === 'main-reminder-read' || reminderCreate;
    business.createActive = reminderCreate;
    const domainRead = name === 'main-domain-read' || agentic || reminder;
    business.agenticActive = agentic && !mutation;
    business.reminderActive = reminder;
    if (domainRead) { business.reads = 0; business.guards.length = 0; business.results.length = 0; business.calls.length = 0; }
    const directAgentic = name.startsWith('direct-agentic-');
    business.directCase = directAgentic ? name : '';
    const directRead = name.startsWith('direct-') && !directAgentic;
    const accountId = name === 'main-domain-agentic' ? 'fixture-8' : `fixture-${index}`;
    const authDir = `/tmp/empty-fixture-auth/${accountId}`;
    const requestId = `native-monitor-${name}`;
    const key = { channelId: 'whatsapp', accountId, capability: 'benson.response-controller.v1' };
    const connected = Promise.withResolvers<void>();
    const accepted = Promise.withResolvers<void>();
    const resolved = Promise.withResolvers<void>();
    const abort = new AbortController();
    const sends: { jid: string; text: string }[] = [], contexts: unknown[] = [], statuses: unknown[] = [];
    const phases: string[] = [], errors: string[] = [];
    const ev = new EventEmitter(), ws = Object.assign(new EventEmitter(), { isClosed: false, isClosing: false,
      close() { ws.isClosed = true; ws.emit('close'); } });
    let sockets = 0, runId = '', noticeProbe = false, noticeAttempts = 0;
    let handoff: ReturnType<typeof readNativeHandoff> | undefined;
    let directEvidence: unknown;
    let requestDecision: unknown;
    const terminalOutcomes: string[] = [];
    let emitSocket: (event: string, payload: unknown) => void = () => { throw new Error('Socket not created'); };
    ev.on('newListener', event => { if (event === 'connection.update') queueMicrotask(() => ev.emit('connection.update', { connection: 'open' })); });
    transportGlobal[transportSlot] = () => {
      assert.equal(++sockets, 1, 'No unexpected reconnect');
      // Baileys events originate in the socket's creating scope. Retain that actual
      // native scope instead of emitting under the test application's hook scope.
      emitSocket = AsyncResource.bind((event: string, payload: unknown) => { ev.emit(event, payload); });
      return { ev, ws, user: { id: '15550000002:1@s.whatsapp.net', name: 'Fixture self' },
        async sendPresenceUpdate() {}, async readMessages() {}, async groupFetchAllParticipating() { return {}; },
        async sendMessage(jid: string, content: { text?: string }) {
          assert.equal(jid, noticeProbe ? '55501001@lid' : '15550000001@s.whatsapp.net'); assert.equal(typeof content.text, 'string');
          if (noticeProbe) { noticeAttempts++; throw new Error('connection reset'); }
          sends.push({ jid, text: content.text! });
          accepted.resolve();
          return { key: { id: `native-monitor-receipt-${sends.length}`, remoteJid: jid, fromMe: true }, message: { conversation: content.text } };
        }, end() { ws.close(); },
      };
    };
    const binding = Object.freeze({ createTurn({ ctx, replyOptions }: { ctx: Record<string, unknown>; replyOptions: Record<string, unknown> }) {
        contexts.push(Object.fromEntries(['Provider', 'Surface', 'AccountId', 'SenderId', 'From', 'To', 'MessageSid', 'SessionKey'].map(key => [key, ctx[key]])));
        assert.equal(ctx.Provider, 'whatsapp'); assert.equal(ctx.AccountId, accountId);
        assert.equal(ctx.Surface, 'whatsapp'); assert.equal(ctx.SenderId, '+15550000001');
        assert.equal(ctx.From, '+15550000001'); assert.equal(ctx.To, '+15550000002');
        assert.equal(ctx.SessionKey, 'agent:main:main'); assert.equal(ctx.MessageSid, requestId);
        phases.push('controller-created');
        if (directAgentic) {
          let delivery: ReturnType<typeof createDirectAgenticResponseDelivery> | undefined;
          let executionLive = false;
          const policy = loadPolicy({ version: '1', defaultDecision: 'deny', rules:
            [{ subject: 'reader', actionClass: 'read', deviceScope: 'jessica-vacuum', decision: 'allow' }] });
          const assertNativeCurrent = () => {
            isolated(); abort.signal.throwIfAborted(); assert(handoff); handoff.assertCurrent();
            assert.equal(readAuthority?.(), true); assert.equal(channel.runtimeContexts.get(key), binding);
          };
          return Object.freeze({
            beforeNativeDeliver(payload: ReplyPayload, info: { kind: string }) {
              const approved = delivery?.beforeNativeDeliver(payload, info) ?? null;
              if (approved) assert.equal(delivery?.beforeNativeDeliver(payload, info), null);
              return approved;
            },
            async resolve(_resolveOriginal: () => Promise<unknown>, rawHandoff: unknown) {
              phases.push('resolver-start');
              try {
                handoff = readNativeHandoff(rawHandoff, ctx); assertNativeCurrent();
                const native = handoff.ctx;
                assert.equal(native.RawBody, 'G3_DIRECT_READ_AGENTIC');
                const identity = resolveTrustedIdentity({ channel: 'whatsapp', accountId, to: String(native.From),
                  senderId: String(native.SenderId) }, { accountId, approvedIds: ['reader'],
                  subjectForRoute: route => route === '+15550000001' ? 'reader' : null });
                const assertAuthorized = () => { assertNativeCurrent(); authorize(policy, identity, 'read'); };
                const controller = createNativeDispatchRunAdmissionController({
                  nativeDispatch: { requestId, domain: 'jessica-vacuum', subject: identity.senderId },
                  assertCurrent() { assert(executionLive, 'Run scope retired'); assertAuthorized(); }, now: () => Date.now(),
                });
                executionLive = true;
                const admission = controller.admit({ schemaVersion: 4, kind: 'benson.source-input',
                  domain: 'jessica-vacuum', scope: 'read', request: native.RawBody });
                business.directCurrent = () => controller.assertCurrent(admission);
                const run = business.directRuns.get(name); assert(run);
                const result = await run(admission, identity, { signal: handoff.abortSignal,
                  assertCurrent: () => controller.assertCurrent(admission) });
                assert(business.completion); const completion = business.completion;
                assert.equal(completion.binding.caller, null);
                assert.equal(completion.binding.completionTarget, 'RESPONSE_CONTROLLER');
                assert.equal(completion.binding.inputId, requestId); assert.equal(result.effects.status, 'none');
                executionLive = false; assert.throws(() => controller.assertCurrent(admission), /Run scope retired/);
                business.clock = new Date();
                const source = { type: 'direct' as const, executionMode: 'agentic' as const,
                  agentId: 'jessica-vacuum', runId: completion.binding.runId };
                const response = createResponseV4Envelope({ messageCandidate: null }, { requestId, source, results: [result],
                  lifecycle: { domainExecution: 'attempted', failure: null },
                  responsePolicy: { preferredMode: 'deterministic', allowedModes: ['deterministic'] } });
                delivery = createDirectAgenticResponseDelivery({ mode: 'native-resolver', requestId, agentId: source.agentId,
                  admission, runId: () => completion.binding.runId, assertCurrent: assertAuthorized, responseFor: () => response,
                  presentation: { language: 'he', get now() { return business.clock.toISOString(); }, timezone: 'Asia/Jerusalem',
                    renderDomainResult: renderJessicaDomainResult,
                    assertResponseCurrent(value) {
                      assertAuthorized(); assert.equal(business.completion, completion);
                      assert.deepEqual(boundedCopy(value.source), boundedCopy(source)); assert.deepEqual(value.results, [result]);
                    } },
                });
                directEvidence = { responseSchemaVersion: response.schemaVersion, admission, result, completion, originalResolverCalls: 0, runScopeRetired: true };
                if (name === 'direct-agentic-cancel') abort.abort();
                return await delivery.resolveNativeCandidate({ signal: handoff.abortSignal,
                  resolve: async () => { assert(result.content?.state === 'usable'); return { text: result.content.text }; },
                  copyMetadata: (source, approved) => copyReplyPayloadMetadata(source as ReplyPayload, approved) });
              } catch (error) {
                directEvidence = { ...(plain(directEvidence) ? directEvidence : {}), rejected: true };
                errors.push(String(error)); throw error;
              } finally { executionLive = false; phases.push('controller-settled'); resolved.resolve(); }
            },
          });
        }
        if (directRead) {
          // This fixture qualifies admission/Response integration for an explicitly
          // bound status capability. It does not classify text or prove Decision.
          let delivery: ReturnType<typeof createDirectReadResponseDelivery> | undefined;
          let executionLive = false, reads = 0, revocationInstalled = false;
          let policy = loadPolicy({ version: '1', defaultDecision: 'deny', rules: name === 'direct-denied' ? [] :
            [{ subject: 'reader', actionClass: 'read', deviceScope: 'jessica-vacuum', decision: 'allow' }] });
          const assertNativeCurrent = () => {
            isolated(); abort.signal.throwIfAborted(); assert(handoff); handoff.assertCurrent();
            assert.equal(readAuthority?.(), true); assert.notEqual(name, 'direct-missing-authority');
            assert.equal(channel.runtimeContexts.get(key), binding);
          };
          return Object.freeze({
            beforeNativeDeliver(payload: ReplyPayload, info: { kind: string }) {
              const candidate = name === 'direct-payload-changed' ? { text: 'Unapproved replacement' } : payload;
              const approved = delivery?.beforeNativeDeliver(candidate, info) ?? null;
              if (name === 'direct-duplicate' && approved) assert.equal(delivery?.beforeNativeDeliver(candidate, info), null);
              return approved;
            },
            async resolve(_resolveOriginal: () => Promise<unknown>, rawHandoff: unknown) {
              phases.push('resolver-start');
              try {
                handoff = readNativeHandoff(rawHandoff, ctx);
                if (name === 'direct-destination-changed') {
                  // Negative-only fixture copy permits post-preparation route
                  // drift without ever mutating the actual native context.
                  handoff = readNativeHandoff(Object.freeze({ ctx: { ...handoff.ctx }, abortSignal: handoff.abortSignal }), ctx);
                }
                assertNativeCurrent();
                const native = handoff.ctx;
                assert.equal(typeof native.MessageSid, 'string'); assert.equal(typeof native.From, 'string');
                assert.equal(typeof native.SenderId, 'string');
                const identity = resolveTrustedIdentity({ channel: 'whatsapp', accountId, to: native.From as string,
                  senderId: native.SenderId as string }, { accountId, approvedIds: ['reader'],
                  subjectForRoute: route => route === '+15550000001' ? 'reader' : null });
                const assertAuthorized = () => { assertNativeCurrent(); authorize(policy, identity, 'read'); };
                const controller = createSourceAdmissionController({
                  nativeDispatch: { requestId: native.MessageSid as string, domain: 'jessica-vacuum', subject: identity.senderId },
                  now: () => business.clock.getTime(),
                  assertCurrent() { assert(executionLive, 'Read scope retired'); assertAuthorized(); },
                  assertDomainOutcome(outcome) { const facts = validateResult(outcome.evidence.facts, null, business.clock);
                    assert.equal(facts.operation, 'status'); assert.equal(outcome.disposition, facts.status === 'success' ? 'handled' : 'failed'); },
                });
                executionLive = true;
                const admission = controller.admit({ schemaVersion: 3, kind: 'benson.source-input', domain: 'jessica-vacuum',
                  scope: 'read', request: JSON.stringify({ operation: 'status' }) });
                let result: ReturnType<typeof validateDomainResultEnvelope>;
                try {
                  result = await executeJessicaStatusTask({ controller, admission }, { operation: 'status' }, {
                    identity, clock: () => business.clock,
                    authority: { signal: handoff.abortSignal, assertCurrent: () => controller.assertCurrent(admission) },
                    async read(_request, _identity, authority) {
                      authority.assertCurrent(); await Promise.resolve(); authority.assertCurrent(); reads++;
                      if (name === 'direct-revoked-read') {
                        policy = loadPolicy({ version: '1', defaultDecision: 'deny', rules: [] });
                        revocationInstalled = true;
                      }
                      if (name === 'direct-cancel-read') abort.abort();
                      authority.assertCurrent();
                      const at = business.clock.toISOString();
                      if (name === 'direct-read-failure') return validateResult({ schemaVersion: '1', domain: 'jessica-vacuum',
                        operation: 'status', status: 'failure', verified: false, data: null, warnings: [], pendingContext: null,
                        error: { code: 'BACKEND_UNAVAILABLE', stage: 'verification', retryable: true, retryMode: 'read_only',
                          sideEffects: 'none', message: 'Status could not be verified' } }, null, business.clock);
                      return validateResult({ schemaVersion: '1', domain: 'jessica-vacuum', operation: 'status', status: 'success', verified: true,
                        data: { kind: 'status', observedAt: at, sourceUpdatedAt: at, freshness: 'fresh', state: 'docked', batteryLevel: 100,
                          activeSegments: [], currentSegment: null }, warnings: [], error: null, pendingContext: null }, null, business.clock);
                    },
                  });
                } finally { executionLive = false; }
                assert.throws(() => controller.assertCurrent(admission), /Read scope retired/);
                const source = { type: 'direct' as const, executionMode: 'deterministic' as const, agentId: 'jessica-vacuum',
                  admission: { authorityKind: 'native-dispatch' as const, requestId: admission.requestId,
                    domain: admission.domain, subject: admission.authority.subject } };
                const response = createResponseV4Envelope({ messageCandidate: null }, { requestId, source, results: [result],
                  lifecycle: { domainExecution: 'attempted', failure: null },
                  responsePolicy: { preferredMode: 'deterministic', allowedModes: ['deterministic'] } });
                delivery = createDirectReadResponseDelivery({ mode: 'native-resolver', requestId, agentId: 'jessica-vacuum', admission,
                  assertCurrent: assertAuthorized, responseFor: () => response,
                  presentation: { language: 'he', now: business.clock.toISOString(), timezone: 'Asia/Jerusalem',
                    renderDomainResult: renderJessicaDomainResult,
                    assertResponseCurrent(value) { assertAuthorized(); assert.deepEqual(boundedCopy(value.source), boundedCopy(source)); assert.deepEqual(value.results, [result]); } },
                });
                directEvidence = { responseSchemaVersion: response.schemaVersion, reads, result, admission: source.admission, readScopeRetired: true, originalResolverCalls: 0 };
                const prepared = await delivery.resolveNativeCandidate({ signal: handoff.abortSignal,
                  resolve: async () => { assert(result.content?.state === 'usable'); return { text: result.content.text }; },
                  copyMetadata: (source, approved) => copyReplyPayloadMetadata(source as ReplyPayload, approved) });
                if (name === 'direct-destination-changed') handoff.ctx.From = '+15550000003';
                return prepared;
              } catch (error) {
                directEvidence ??= { reads, rejected: true, revocationInstalled,
                  failure: error instanceof DomainError ? { code: error.code, stage: error.stage } : null };
                errors.push(String(error)); throw error;
              }
              finally { executionLive = false; directEvidence ??= { reads, rejected: true };
                phases.push('controller-settled'); resolved.resolve(); }
            },
          });
        }
        const original = replyOptions.onAgentRunStart;
        const originalPrepared = replyOptions.onPreparedAgentRunStart;
        const observeStart = (id: string) => {
          if (name === 'main-domain-read') { assert(requestDecision); phases.push('main-started'); }
          runId = id;
        };
        replyOptions.onAgentRunStart = (...args: Parameters<NonNullable<GetReplyOptions['onAgentRunStart']>>) => {
          observeStart(args[0]);
          return typeof original === 'function' ? original(...args) : undefined;
        };
        replyOptions.onPreparedAgentRunStart = (...args: Parameters<NonNullable<GetReplyOptions['onPreparedAgentRunStart']>>) => {
          observeStart(args[0].runId);
          return typeof originalPrepared === 'function' ? originalPrepared(...args) : undefined;
        };
        replyOptions.disableTools = !domainRead;
        const originalTerminal = replyOptions.onAgentRunTerminalOutcome;
        replyOptions.onAgentRunTerminalOutcome = (outcome: string) => {
          terminalOutcomes.push(outcome); if (typeof originalTerminal === 'function') originalTerminal(outcome);
        };
        const assertMainCurrent = () => { isolated(); abort.signal.throwIfAborted(); assert.notEqual(name, 'rejection');
            assert(handoff); handoff.assertCurrent();
            if (installerOnly) assert.equal(readAuthority?.(), true, 'Native plugin authority must remain current at Controller boundaries');
            assert(channel.runtimeContexts.get(key) === binding, 'Controller binding must remain current'); };
        if (agentic) business.agenticCurrent = () => {
          assertMainCurrent(); assert(handoff); assert.equal(handoff.ctx.MessageSid, requestId);
          assert.equal(handoff.ctx.AccountId, accountId); assert.equal(handoff.ctx.SessionKey, 'agent:main:main');
        };
        const delivery = createMainResponseDelivery({ mode: 'native-resolver', requestId, agentId: 'main', runId: () => runId,
          assertCurrent: assertMainCurrent,
          responseFor: raw => {
            assert(plain(raw)); assert.equal(typeof raw.text, 'string');
            if (domainRead) {
              assert.deepEqual(terminalOutcomes, ['completed']);
              assert.equal(business.calls.length, 1); assert.equal(business.calls[0]?.runId, runId);
              assert.equal(business.results.length, 1); assert.equal(business.reads, 1);
              const response = createResponseV4Envelope({ messageCandidate: null }, { requestId,
                source: { type: 'main', agentId: 'main', runId }, results: business.results,
                lifecycle: { domainExecution: 'attempted', failure: null },
                responsePolicy: { preferredMode: 'deterministic', allowedModes: ['deterministic'] } });
              business.responseSchemaVersion = response.schemaVersion; return response;
            }
            return createResponseEnvelope({ messageCandidate: { text: raw.text as string, language: 'en' } }, {
              requestId, source: { type: 'main', agentId: 'main', runId }, status: 'success', results: [], pendingContext: null,
              provenance: { executionVerified: 'not_applicable', completionCorrelated: false }, lifecycle: { domainExecution: 'none', failure: null },
              responsePolicy: { preferredMode: 'pass_through', allowedModes: ['pass_through', 'safe_failure'] },
            });
          }, presentation: { language: domainRead ? 'he' : 'en', get now() { return business.clock.toISOString(); }, timezone: 'Asia/Jerusalem',
            renderDomainResult: reminder ? renderReminderDomainResult : renderJessicaDomainResult,
            assertResponseCurrent(response) {
              assert(domainRead); assert.equal(response.requestId, requestId);
              assert.equal(response.source.type, 'main'); assert.equal(response.source.runId, runId);
              assert.deepEqual(response.results, business.results); assert.equal(business.results.length, 1);
              if (agentic || reminderCreate) {
                assert(business.completion); assert.equal(business.completion.binding.caller?.runId, runId);
                assert.equal(business.completion.binding.taskId, business.calls[0]?.callId);
                assert.equal(business.completion.binding.inputId, requestId);
                assert.equal(response.results[0]?.executionMode, 'agentic');
              } else assert.equal(response.results[0]?.evidence.observations[0]?.ref, business.calls[0]?.callId);
              assert.deepEqual(terminalOutcomes, ['completed']);
            } },
        });
        return Object.freeze({ beforeNativeDeliver: delivery.beforeNativeDeliver,
          resolve: async (resolve: () => Promise<unknown>, rawHandoff: unknown) => {
            phases.push('resolver-start');
            try {
              handoff = readNativeHandoff(rawHandoff, ctx);
              if (reminderCreate || mutation) {
                assertMainCurrent();
                business.createSource = { request: String(handoff.ctx.RawBody),
                  binding: { conversationRef: String(handoff.ctx.SessionKey), channel: 'whatsapp', accountId,
                    kind: 'direct', peerId: String(handoff.ctx.From), threadId: null, requesterId: String(handoff.ctx.SenderId) },
                  currentTurn: () => { assertMainCurrent(); assert(handoff); return { entryId: String(handoff.ctx.MessageSid), role: 'user', text: String(handoff.ctx.RawBody),
                    sender: { source: 'canonical_peer_binding', id: String(handoff.ctx.SenderId), channel: 'whatsapp', accountId }, inputProvenance: { kind: 'external_user' } }; },
                  assertCurrent: assertMainCurrent,
                  assertAuthorized(turn) { assertMainCurrent(); assert.equal(turn.sender?.id, '+15550000001'); },
                };
              }
              if (name === 'main-domain-read') {
                assertMainCurrent();
                const currentMessage = handoff.ctx.RawBody;
                assert.equal(typeof currentMessage, 'string'); assert.equal(currentMessage, 'G3_MAIN_READ_JESSICA');
                const projected = projectRequestAdmission({ schemaVersion: 1, kind: 'candidate', reason: null,
                  requestId: handoff.ctx.MessageSid, sessionKey: handoff.ctx.SessionKey, request: currentMessage });
                assert.equal(projected.kind, 'candidate'); assert(projected.kind === 'candidate');
                phases.push('request-candidate');
                // Load the existing owners read-only; this fixture installs no
                // Decision provider, policy or production admission issuer.
                const classificationUrl = 'file:///routing/classification.js', policyUrl = 'file:///routing/policy.js';
                const classification = await import(classificationUrl) as {
                  classifyCurrentMessage(options: { currentMessage: string; rubric: unknown; signal: AbortSignal;
                    evaluate: OpenClawPluginApi['runtime']['decisions']['evaluate'] }): Promise<unknown>;
                };
                const policy = await import(policyUrl) as { evaluateRouting(outcome: unknown): unknown };
                let calls = 0, nativeDecision: unknown;
                const outcome = await classification.classifyCurrentMessage({ currentMessage: projected.taskEnvelope.request,
                  rubric: JSON.parse(readFileSync('/routing/rubric.json', 'utf8')) as unknown,
                  signal: AbortSignal.any([abort.signal, handoff.abortSignal]),
                  evaluate: async (batch, options) => {
                    assertMainCurrent(); assert.equal(++calls, 1); assert(plain(batch.state));
                    assert.deepEqual(Object.keys(batch.state).sort(), ['currentMessage', 'kind', 'rubric', 'version']);
                    assert.equal(batch.state.kind, 'benson.routing.classifier-input'); assert.equal(batch.state.version, 1);
                    assert.equal(batch.state.currentMessage, currentMessage);
                    try {
                      const result = await api.runtime.decisions.evaluate(batch, options);
                      nativeDecision = result.status === 'unavailable' ? { status: result.status, reason: result.reason } : { status: result.status };
                      assertMainCurrent(); return result;
                    } catch (error) {
                      nativeDecision = error instanceof Error ? { name: error.name, message: error.message.slice(0, 300) } : { error: 'non-error rejection' };
                      throw error;
                    }
                  } });
                assertMainCurrent(); assert.equal(calls, 1); assert(plain(outcome));
                assert.equal(outcome.kind, 'unavailable');
                assert(['disabled', 'not_configured'].includes(String(outcome.reason)),
                  `Only native disabled/unconfigured Decision is accepted here: ${JSON.stringify({ outcome, nativeDecision })}`);
                const routing = policy.evaluateRouting(outcome); assert(plain(routing));
                assert.equal(routing.route, 'main'); assert.equal(routing.eligible, false);
                assert.equal(routing.reason, 'classifier_unavailable');
                requestDecision = { requestId: projected.trusted.requestId, calls, classification: outcome, routing, nativeDecision };
                phases.push('decision-settled');
              }
              const originalSource = Object.freeze({ requestId, text: handoff.ctx.RawBody,
                senderId: handoff.ctx.SenderId, accountId: handoff.ctx.AccountId });
              return await delivery.resolveNativeCandidate({ resolve: async () => {
                const candidate = await supportedWriteScope.run(originalSource, resolve);
                phases.push('native-candidate');
                if (name === 'retired-binding') lease?.dispose();
                if (name === 'cancel-after-resolution') abort.abort();
                return candidate;
              }, signal: handoff.abortSignal, copyMetadata: (source, approved) => copyReplyPayloadMetadata(source as ReplyPayload, approved) });
            } catch (error) { errors.push(String(error)); throw error; }
            finally { phases.push('controller-settled'); resolved.resolve(); }
          } });
      } });
    const lease = name === 'missing-binding' ? undefined : api.runtime.channel.runtimeContexts.register({ ...key,
      accountId: name === 'foreign-account' ? 'foreign' : accountId, context: binding });
    const monitor = registration.plugin.gateway.startAccount({ cfg: api.config,
      account: registration.plugin.config.resolveAccount(api.config, accountId), accountId,
      channelRuntime: channel, abortSignal: abort.signal,
      runtime: { log() {}, error(value: unknown) { errors.push(String(value)); }, exit() { throw new Error('Unexpected monitor exit'); } },
      getStatus: () => ({ accountId }), setStatus(status: Record<string, unknown>) {
        statuses.push({ connected: status.connected, running: status.running, busy: status.busy });
        if (status.connected) connected.resolve();
      } });
    let timer: NodeJS.Timeout;
    const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => {
      const logPath = `/tmp/openclaw/openclaw-${new Date().toISOString().slice(0, 10)}.log`;
      const nativeLogs = existsSync(logPath) ? readFileSync(logPath, 'utf8').split('\n')
        .filter(line => line.includes('web-inbound') || line.includes('web-auto-reply')).slice(-6)
        .map(line => { const row = JSON.parse(line) as Record<string, unknown>; return { message: row['2'], detail: row['1'] }; }) : [];
      const error = new Error(`Monitor fixture deadline: ${JSON.stringify({ name, phases, errors, sockets, contexts, sends, statuses, nativeLogs,
        trustedReadOwner: registration.captureReadAuthority()?.() === true })}`);
      writeReport({ probe: 'FAIL', error: String(error) }); reject(error);
    }, 45_000); });
    // Failure propagation and bounded native completion are causal, never sleeps.
    try {
      await Promise.race([deadline, connected.promise, monitor.then(() => { throw new Error('Monitor stopped before connection'); })]);
      assert.equal(existsSync(`${authDir}/creds.json`), false);
      if (name === 'success-and-duplicate' && !installerOnly) {
        // Exercise the registered Plugin before ordinary native ingress and reply.
        const {adapter,sendText,tag} = await loadNotificationSender(api.runtime);
        let authorized = false, checks = 0;
        const send = () => sendText.call(adapter,{cfg:api.config,accountId,to:'+15550000001',text:'notice',signal:abort.signal,
          assertDirectAdapterHandoff:Object.defineProperty((jid?:string) => {
            assert.equal(jid,'55501001@lid');
            checks++;
            if (!authorized) throw new Error('synthetic revocation');
          },tag,{value:true})});
        // Only the disposable monitor's synthetic mapping. A forward alias
        // without an independently matching reverse must fail before admission.
        mkdirSync(authDir,{recursive:true});
        const forward = `${authDir}/lid-mapping-15550000001.json`, reverse = `${authDir}/lid-mapping-55501001_reverse.json`;
        writeFileSync(forward,'"55501001"',{flag:'wx'});
        noticeProbe = true;
        await assert.rejects(send());
        assert.equal(checks,0); assert.equal(noticeAttempts,0);
        writeFileSync(reverse,'"15550000001"',{flag:'wx'});
        await assert.rejects(send());
        assert.equal(checks,1); assert.equal(noticeAttempts,0);
        authorized = true;
        await assert.rejects(send());
        assert.equal(checks,2); assert.equal(noticeAttempts,1);
        noticeProbe = false;
        unlinkSync(forward); unlinkSync(reverse);
      }
      const incoming = { type: 'notify', messages: [{ key: { remoteJid: `${name === 'disallowed-sender' ? '15550000003' : '15550000001'}@s.whatsapp.net`, id: requestId, fromMe: false },
        message: { conversation: mutation ? JESSICA_MUTATION_TEXT : reminderDelete ? REMINDER_DELETE_TEXT : reminderCreate ? REMINDER_CREATE_TEXT : directAgentic ? 'G3_DIRECT_READ_AGENTIC' : domainRead ? reminder ? 'G3_MAIN_READ_REMINDER' : agentic ? 'G3_MAIN_READ_JESSICA_AGENTIC' : 'G3_MAIN_READ_JESSICA' : name === 'model-fallback' ? 'G3_TERMINAL_NATIVE_FALLBACK' : 'G3_BOUNDED_SUCCESS' },
        messageTimestamp: Math.floor(Date.now() / 1000), pushName: 'Fixture sender' }] };
      emitSocket('messages.upsert', incoming);
      const allowed = domainRead || name === 'direct-agentic-read' || name === 'direct-read' || name === 'direct-read-failure' || name === 'direct-duplicate' || name === 'success-and-duplicate' || name === 'model-fallback';
      if (allowed) {
        await Promise.race([deadline, accepted.promise,
          resolved.promise.then(() => { assert.deepEqual(errors, [], 'Controller resolution failed'); return accepted.promise; }),
          monitor.then(() => { throw new Error('Monitor stopped before delivery'); })]);
        if (name === 'success-and-duplicate' || name === 'direct-duplicate' || reminderCreate || mutation) emitSocket('messages.upsert', incoming);
      } else if (!['missing-binding', 'foreign-account', 'disallowed-sender'].includes(name)) {
        await Promise.race([deadline, resolved.promise]);
      }
      if (!['cancel-after-resolution', 'direct-cancel-read', 'direct-agentic-cancel'].includes(name)) {
        const controller = channel.runtimeContexts.get({ channelId: 'whatsapp', accountId, capability: 'connection-controller' }) as { getActiveListener(): { close(): Promise<void> } };
        assert(controller); await Promise.race([deadline, controller.getActiveListener().close()]);
      } else await Promise.race([deadline, monitor]);
      assert.equal(contexts.length, ['missing-binding', 'foreign-account', 'disallowed-sender'].includes(name) ? 0 : 1,
        JSON.stringify({ name, sends, statuses, sockets })); assert.equal(sends.length, allowed ? 1 : 0, name);
      if (allowed) {
        const content = domainRead ? business.results[0]?.content : (directRead || directAgentic) && plain(directEvidence) && plain(directEvidence.result) ? validateDomainResultEnvelope(directEvidence.result).content : null;
        if (directRead) assert(content?.state === 'usable');
        if (domainRead && !reminderCreate && !mutation) assert(content?.state === 'usable');
        const created = mutation ? renderJessicaDomainResult(business.results[0]!, { language: 'he', now: business.clock.toISOString() }) : reminderCreate ? renderReminderDomainResult(business.results[0]!, { language: 'he', timezone: 'Asia/Jerusalem', now: business.clock.toISOString() }) : null;
        if (created) assert.equal(created.kind, 'rendered');
        assert.deepEqual(sends, [{ jid: '15550000001@s.whatsapp.net',
          text: created?.kind === 'rendered' ? created.text : content?.state === 'usable' ? content.text : 'Native Main fixture reply.' }]);
      }
      if (domainRead) {
        assert.equal(business.guards.length, 1);
        assert.throws(business.guards[0]!, 'Retained native invocation must expire after the Main turn');
        assert.notEqual(sends[0]?.text, 'Fixture finished.', 'Model wording must not replace domain facts');
      }
      if (contexts.length && !directRead && !directAgentic) assert(runId, name);
      if (directRead || directAgentic) { assert.equal(runId, ''); assert.deepEqual(terminalOutcomes, []); }
    } finally {
      clearTimeout(timer!); abort.abort();
      try { await monitor; } finally { lease?.dispose(); delete transportGlobal[transportSlot]; }
    }
    assert.equal(ws.isClosed, true); assert.equal(ev.listenerCount('messages.upsert'), 0);
    assert.equal(ev.listenerCount('connection.update'), 0);
    for (const capability of ['connection-controller', 'connection-owner-pending', 'benson.response-controller.v1']) {
      assert.equal(channel.runtimeContexts.get({ ...key, capability }), undefined, capability);
    }
    assert.deepEqual(statuses.at(-1), { connected: false, running: false, busy: false });
    assert.equal(existsSync(`${authDir}/creds.json`), false);
    cases.push({ name, sends, contexts, runId, sockets, phases, errors, stopped: true, leasesReleased: true,
      nativeHandoffReceived: handoff !== undefined,
      ...(directRead || directAgentic) ? { direct: directEvidence ?? { rejected: true } } : {},
      ...domainRead ? { business: { responseSchemaVersion: business.responseSchemaVersion, reads: business.reads, results: business.results.slice(), calls: business.calls.slice(),
        ...requestDecision ? { requestDecision } : {},
        expiredInvocationBlocked: true, terminalOutcomes, ...(agentic || reminderCreate) ? { completion: business.completion } : {} } } : {} });
  }
  let nativeInstall: unknown;
  if (installerOnly) {
    console.error('Isolated WhatsApp: monitor cases settled; native disable');
    nativeInstall = JSON.parse(readFileSync('/tmp/native-install-evidence.json', 'utf8'));
    assert.equal(readAuthority?.(), true, 'Monitor settlement must not retire plugin authority');
    try {
      await promisify(execFile)('/usr/bin/node', ['/repo/node_modules/openclaw/openclaw.mjs', 'plugins', 'disable', 'whatsapp'],
        { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024,
          // Native diagnostics only, under the fixture's secret-free namespace.
          env: { ...process.env, OPENCLAW_PLUGIN_LIFECYCLE_TRACE: '1' } });
    } catch (error) {
      // Disposable, secret-free CLI output must survive namespace cleanup;
      // a generic Error string loses whether failure was exit, signal or timeout.
      const details = plain(error) || error instanceof Error ? error as Error & {
        code?: unknown; signal?: unknown; killed?: unknown; stdout?: unknown; stderr?: unknown;
      } : undefined;
      throw new Error(`Isolated native disable failed: ${JSON.stringify({
        code: details?.code ?? null, signal: details?.signal ?? null, killed: details?.killed ?? null,
        completedMonitorCases: cases.length, authorityCurrent: readAuthority?.() ?? null,
        newlyCapturedAuthorityCurrent: registration.captureReadAuthority()?.() ?? null,
        stdout: typeof details?.stdout === 'string' ? details.stdout.slice(-12_000) : null,
        stderr: typeof details?.stderr === 'string' ? details.stderr.slice(-12_000) : null,
      })}`, { cause: error });
    }
    assert.equal(readAuthority?.(), false, 'Native plugin disable must retire previously captured authority');
    assert.notEqual(registration.captureReadAuthority()?.(), true, 'Retired entry must not mint live authority');
  }
  writeReport({ probe: 'PASS', G3: 'BLOCKED', whatsappPlugin: '2026.10.10', monitorAssembly: true,
    ...g2DemoOnly ? { demonstration: { evidenceLevel: 'ISOLATED_NATIVE_SIMULATED_INGRESS', productionAcceptance: false,
      simulated: ['WhatsApp ingress and account identity', 'model provider', 'Jessica backend', 'delivery endpoint'],
      composition: 'Existing fixture adapters and native Runs; not the complete installed production plugin topology' } } : {},
    cases, supportedTranscriptProbe, trustedReadOwner: installerOnly ? true : readAuthority?.() === true,
    ...installerOnly ? { nativeInstall, authorityRetired: readAuthority?.() === false } : {},
    limits: 'Native registration with the pinned WhatsApp Plugin and an isolated socket. No real server authentication or production authority.' });
}

/** Actual separately loaded product entries; only the socket and transaction
 * backend are synthetic. No fixture Response binding or Task registration. */
function registerReminderProductObservations(api: OpenClawPluginApi) {
  const failed = Promise.withResolvers<never>(); void failed.promise.catch(() => {});
  const calls: { name: string; callId: string; runId: string; sessionKey: string }[] = [];
  const results: ReturnType<typeof validateDomainResultEnvelope>[] = [];
  const children: { sessionKey: string; success: boolean }[] = [];
  const settlements = new Map<string, { promise: Promise<void>; resolve(): void }>();
  const requestEvents = () => {
    const events = transportGlobal.__bensonIsolatedRequestEvents;
    assert(Array.isArray(events)); return events;
  };
  api.on('before_agent_run', (_event, ctx) => {
    if (ctx.agentId !== 'main') return;
    const events = requestEvents(), admission: unknown = events.at(-1);
    assert(plain(admission)); assert.equal(admission.phase, 'admitted-main');
    assert.equal(admission.destination, 'main'); assert.equal(admission.sessionKey, ctx.sessionKey);
    events.push({ phase: 'main-started', requestId: admission.requestId, sessionKey: ctx.sessionKey });
  });
  api.on('before_tool_call', (event, ctx) => {
    if (event.toolName !== 'reminder_task' && !event.toolName.startsWith('jessica_') && !event.toolName.startsWith('benson_reminder_')) return;
    assert(ctx.toolCallId && ctx.runId && ctx.sessionKey);
    calls.push({ name: event.toolName, callId: ctx.toolCallId, runId: ctx.runId, sessionKey: ctx.sessionKey });
    if (!settlements.has(ctx.runId)) settlements.set(ctx.runId, Promise.withResolvers<void>());
  });
  api.on('after_tool_call', event => {
    if (event.toolName === 'reminder_task' && event.error !== undefined) failed.reject(new Error('Unexpected Reminder error'));
    if (event.toolName.startsWith('jessica_') && event.error !== undefined) failed.reject(new Error('Unexpected Jessica error'));
    // Native hooks expose sanitized payloads. The fixture observes complete
    // model-bound carriers separately after Main settles; hooks grant no authority.
  });
  api.on('agent_end', (event, ctx) => {
    if (ctx.agentId === 'main' && ctx.runId) settlements.get(ctx.runId)?.resolve();
    if (ctx.agentId === 'reminder-service' || ctx.agentId === 'jessica-vacuum') { assert(ctx.sessionKey); children.push({ sessionKey: ctx.sessionKey, success: event.success }); }
  });
  return { calls, results, children, settlements, requestEvents, failed: failed.promise };
}
async function reminderProductProof(api: OpenClawPluginApi, observed: ReturnType<typeof registerReminderProductObservations>) {
  isolated();
  const restored = existsSync('/tmp/product-recovery-restart');
  if (restored) assert.equal(readFileSync('/tmp/reminder-transactions.jsonl', 'utf8').trim().split('\n').length, 1,
    'Restart must not replay a settled transaction');
  const registryUrl = '/repo/node_modules/openclaw/dist/registry-loaded-BqhugwOe.mjs';
  const registry = await import(registryUrl) as {
    r(id: string): { plugin: { config: { resolveAccount(cfg: unknown, id: string): unknown };
      gateway: { startAccount(ctx: unknown): Promise<unknown> } };
      resolveChannelRuntime(): OpenClawPluginApi['runtime']['channel']; captureReadAuthority(): (() => boolean) | undefined } | undefined;
  };
  const registration = registry.r('whatsapp'); assert(registration);
  assert.equal(registration.captureReadAuthority()?.(), true);
  const channel = registration.resolveChannelRuntime(), accountId = 'fixture-0';
  const responseKey = { channelId: 'whatsapp', accountId, capability: 'benson.response-controller.v1' };
  const productBinding = channel.runtimeContexts.get(responseKey); assert(productBinding, 'Actual Response entry must own the binding');
  const { calls, results, children } = observed;
  const abort = new AbortController(), connected = Promise.withResolvers<void>();
  let accepted = Promise.withResolvers<void>(), emitSocket: ((event: string, payload: unknown) => void) | undefined;
  const sends: { jid: string; text: string }[] = [], errors: string[] = [];
  const ev = new EventEmitter(), ws = Object.assign(new EventEmitter(), { isClosed: false, isClosing: false,
    close() { ws.isClosed = true; ws.emit('close'); } });
  ev.on('newListener', event => { if (event === 'connection.update') queueMicrotask(() => ev.emit('connection.update', { connection: 'open' })); });
  transportGlobal[transportSlot] = () => {
    assert.equal(emitSocket, undefined, 'No reconnect');
    emitSocket = AsyncResource.bind((event: string, payload: unknown) => { ev.emit(event, payload); });
    return { ev, ws, user: { id: '15550000002:1@s.whatsapp.net', name: 'Fixture self' },
      async sendPresenceUpdate() {}, async readMessages() {}, async groupFetchAllParticipating() { return {}; },
      async sendMessage(jid: string, content: { text?: string }) {
        assert.equal(jid, '15550000001@s.whatsapp.net'); assert.equal(typeof content.text, 'string');
        sends.push({ jid, text: content.text! }); accepted.resolve();
        return { key: { id: `product-receipt-${sends.length}`, remoteJid: jid, fromMe: true }, message: { conversation: content.text } };
      }, end() { ws.close(); } };
  };
  const monitor = registration.plugin.gateway.startAccount({ cfg: api.config,
    account: registration.plugin.config.resolveAccount(api.config, accountId), accountId, channelRuntime: channel, abortSignal: abort.signal,
    runtime: { log() {}, error(value: unknown) { errors.push(String(value)); }, exit() { throw new Error('Unexpected monitor exit'); } },
    getStatus: () => ({ accountId }), setStatus(status: Record<string, unknown>) { if (status.connected) connected.resolve(); } });
  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(
    `Reminder product deadline: ${JSON.stringify({ calls, results, children, sends, errors })}`)), 150_000); });
  const cases: unknown[] = [];
  try {
    await Promise.race([deadline, connected.promise, monitor.then(() => { throw new Error('Monitor stopped before connection'); })]);
    const inputs = restored ? ['G3_MAIN_READ_REMINDER'] :
      ['G3_MAIN_READ_REMINDER', PRODUCT_REMINDER_PENDING_TEXT, PRODUCT_REMINDER_ANSWER_TEXT, 'G3_MAIN_READ_JESSICA'];
    for (const [index, text] of inputs.entries()) {
      accepted = Promise.withResolvers<void>(); assert(emitSocket);
      // A captionless photo in the same chat must neither start Main nor block the list request.
      if (!restored && index === 0) emitSocket('messages.upsert', { type: 'notify', messages: [{
        key: { remoteJid: '15550000001@s.whatsapp.net', id: 'product-image', fromMe: false },
        message: { imageMessage: { mimetype: 'image/jpeg' }, messageContextInfo: {} }, messageTimestamp: Math.floor(Date.now()/1000) }] });
      emitSocket('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: '15550000001@s.whatsapp.net', id: restored ? 'product-restored' : `product-reminder-${index}`, fromMe: false },
        message: { conversation: text }, messageTimestamp: Math.floor(Date.now()/1000), pushName: 'Fixture sender' }] });
      await Promise.race([deadline, observed.failed, accepted.promise, monitor.then(() => { throw new Error('Monitor stopped before delivery'); })]);
      const mainCalls = calls.filter(call => call.name === 'reminder_task' || call.name === 'jessica_task');
      const expectedId = restored ? 'product-restored' : `product-reminder-${index}`;
      assert.deepEqual(observed.requestEvents().slice(index * 2, index * 2 + 2), [
        { phase: 'admitted-main', requestId: expectedId, sessionKey: 'agent:main:main', destination: 'main' },
        { phase: 'main-started', requestId: expectedId, sessionKey: 'agent:main:main' },
      ], 'The actual Request Controller must admit and route this exact input before native Main');
      assert.equal(mainCalls.length, index + 1); const mainCall = mainCalls[index]!;
      const settlement = observed.settlements.get(mainCall.runId); assert(settlement);
      await Promise.race([deadline, observed.failed, settlement.promise]);
      assert.equal(children.length, 0); assert.equal(calls.length, index + 1);
      const transactionCount = readFileSync('/tmp/reminder-transactions.jsonl', 'utf8').trim().split('\n').length;
      assert.equal(transactionCount, restored ? 2 : 1, 'Only the explicit list input may execute a transaction');
      if (index === 0 || index === 3) {
        // Inspect complete tool results actually serialized to the provider.
        // These are proof observations; runtime authority stays in the entries.
        const carriers: unknown = JSON.parse(readFileSync('/tmp/product-native-carriers.json', 'utf8'));
        assert(Array.isArray(carriers)); const carrier: unknown = carriers.at(-1);
        assert(plain(carrier)); assert.equal(carrier.tool, index === 3 ? 'jessica_task' : 'reminder_task');
        const value = validateDomainResultEnvelope(carrier.value);
        assert.equal(value.domain, index === 3 ? 'jessica-vacuum' : 'reminder'); assert.equal(value.facts.verified, true);
        assert.equal(value.outcome.status, 'success'); assert.equal(value.executionMode, 'deterministic');
        assert.equal(value.effects.status, 'none'); results.push(value);
        if (index === 0) {
          assert(plain(value.facts.data) && Array.isArray(value.facts.data.matches));
          assert.equal(value.facts.data.matches.length, 3);
          for (const item of [1, 2, 3]) assert(sends.at(-1)?.text.includes(`Product reminder ${item}`));
        }
        cases.push({ name: index === 3 ? 'product-jessica-status' : 'product-list', result: value, send: sends.at(-1), childRuns: 0 });
      } else {
        // Stock SDK has no pinned execution receipts. v1 reaches that fence,
        // while v2 must reject at history. Both require a controlled reply.
        assert.equal(sends.length, index + 1);
        const reply = sends.at(-1)!.text;
        assert.match(reply, index === 1 ? /לא הצלחתי להתחיל את פעולת התזכורת/ : /לא הצלחתי לאמת את פרטי השיחה הקודמת/);
        assert(!reply.includes('native_') && !reply.includes('Fixture finished'));
        cases.push({ name: index === 1 ? 'current-v1-no-receipts' : 'history-v2-disabled', childRuns: 0, transactionCount, reply });
      }
    }
    if (restored) {
      assert.equal(sends.length, 1); assert.equal(calls.length, 1); assert.deepEqual(errors, []);
      writeReport({ probe: 'PASS', cases, calls, children, transactionCount: 2,
        requestEvents: observed.requestEvents(), resourceUsage: process.resourceUsage(), restoredFreshRead: true });
      return;
    }
    assert.deepEqual(calls.map(call => call.name), ['reminder_task', 'reminder_task', 'reminder_task', 'jessica_task']);
    assert.deepEqual(transportGlobal.__bensonIsolatedHaReads, [`http://127.0.0.1:8123/api/states/${VACUUM_ENTITY}`, 'http://127.0.0.1:8123/api/states']);
    const transactions = readFileSync('/tmp/reminder-transactions.jsonl', 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
    assert.equal(transactions.length, 1); assert.equal(transactions[0]![0], 'list-reminders');
    // Exercise native retirement and restoration of the same compatible artifact.
    // No state restore, transcript migration or business-operation replay occurs.
    assert(plain(productBinding) && typeof productBinding.createTurn === 'function');
    const recoveryContext = { Provider: 'whatsapp', Surface: 'whatsapp', AccountId: accountId,
      SenderId: '+15550000001', From: '+15550000001', To: '+15550000002',
      MessageSid: 'retired-recovery-probe', SessionKey: 'agent:main:main', RawBody: 'recovery probe' };
    const retiredTurn: unknown = productBinding.createTurn({ ctx: recoveryContext, replyOptions: {} });
    assert(plain(retiredTurn) && typeof retiredTurn.resolve === 'function');
    const resolveRetired = retiredTurn.resolve;
    for (const operation of ['disable', 'enable']) {
      // Bound CLI startup and hot reload together with the rest of the proof.
      await Promise.race([deadline, promisify(execFile)('/usr/bin/node',
        ['/repo/node_modules/openclaw/openclaw.mjs', 'plugins', operation, 'benson-routing'],
        { encoding: 'utf8', signal: abort.signal, maxBuffer: 1024 * 1024 })]);
      const current = channel.runtimeContexts.get(responseKey);
      if (operation === 'disable') assert.equal(current, undefined);
    }
    let retiredResolverCalls = 0;
    await assert.rejects(async () => resolveRetired(async () => { retiredResolverCalls++; },
      { ctx: { ...recoveryContext }, abortSignal: new AbortController().signal }));
    assert.equal(retiredResolverCalls, 0, 'Restoration must not revive retired authority');
    const connection = channel.runtimeContexts.get({ ...responseKey, capability: 'connection-controller' }) as { getActiveListener(): { close(): Promise<void> } };
    assert(connection); await Promise.race([deadline, connection.getActiveListener().close()]);
    assert.equal(sends.length, 4); assert.deepEqual(errors, []);
    writeReport({ probe: 'PASS', G3: 'BLOCKED', whatsappPlugin: '2026.10.10', reminderProduct: true, cases, calls, children,
      coreSdkPatched: false, resourceUsage: process.resourceUsage(),
      requestEvents: observed.requestEvents(),
      productEntries: ['benson-routing', 'benson-reminder-tool', 'benson-jessica-tool'], haReads: transportGlobal.__bensonIsolatedHaReads,
      transactionCount: transactions.length, recovery: { retiredAuthorityRejected: true, retiredResolverCalls,
        hotReloadBindingAvailable: channel.runtimeContexts.get(responseKey) !== undefined, sameArtifact: true },
      limits: 'Actual product entries/native lifecycle; synthetic provider, socket, HA transport ports and transaction backend. Deterministic list/status, controlled v1 receipt and v2 history refusals and same-artifact routing restoration only; zero child Runs or mutations. No native pending, cross-version state recovery, exhaustive concurrency or production acceptance.' });
  } finally {
    clearTimeout(timer!); abort.abort(); try { await monitor; } finally { delete transportGlobal[transportSlot]; }
    assert.equal(ws.isClosed, true); assert.equal(ev.listenerCount('messages.upsert'), 0);
  }
}

/** Empty disposable state and absent credentials are prerequisites. Skip flags
 * prevent channel startup/cron only; they do NOT suppress native recovery. */
async function startupRegistryProof() {
  const signal = AbortSignal.timeout(60_000), changes = watch('/tmp/openclaw');
  const read = () => {
    const messages = startupRegistryMessages();
    if (messages.length) {
      assert.equal(messages.length, 1); const value = messages[0]; assert(plain(value));
      assert.deepEqual(Object.keys(value).sort(), ['phase', 'sameRegistryAsSelected', 'registry', 'jessica', 'reminder'].sort());
      assert.equal(value.registry, 'present');
      assert(value.sameRegistryAsSelected === true || value.sameRegistryAsSelected === 'unavailable');
      for (const [name, tools] of [['jessica', 'd6114a3dc76f02a1dff017b731d76cde221108d67235ef1f805b619157cf5fea'],
        ['reminder', '47a76111821e22e639a02e853801b36dda96352cc60c6ac1b3be52aa4ea45fe6']]) {
        const owner: unknown = value[name!]; assert(plain(owner));
        assert.deepEqual(Object.keys(owner).sort(), ['record', 'source', 'state', 'tools']);
        assert.equal(owner.record, 'one'); assert.equal(owner.state, 'loaded_enabled');
        assert.equal(owner.tools, tools); assert(typeof owner.source === 'string'); assert.match(owner.source, /^[0-9a-f]{64}$/);
      }
      return value;
    }
    return undefined;
  };
  try {
    let observation = read();
    while (!observation) {
      const waiter = new AbortController();
      try {
        const changed = once(changes, 'change', { signal: AbortSignal.any([signal, waiter.signal]) });
        observation = read();
        if (!observation) { await changed; observation = read(); }
        else { waiter.abort(); await Promise.allSettled([changed]); }
      } finally { waiter.abort(); }
    }
    writeReport({ probe: 'PASS', startupOnly: true, observation, mainInputs: 0,
      limits: 'Native full registration observation only; empty isolated state, no credentials or external network. Skip flags do not suppress recovery. No production root cause or WhatsApp E2E proven.' });
  } finally { changes.close(); }
}
export default {
  id: reminderProductOnly ? 'benson-ts04-product-observer' : 'benson-jessica-tool',
  register(api: OpenClawPluginApi) {
    isolated();
    if (startupRegistryOnly) {
      api.on('before_agent_run', () => { startupEffects.agentRuns++; });
      api.on('before_tool_call', () => { startupEffects.toolCalls++; });
      process.once('exit', () => {
        const reads = transportGlobal.__bensonIsolatedHaReads;
        writeFileSync('/tmp/startup-registry-final.json', JSON.stringify({ ...startupEffects,
          observationCount: startupRegistryMessages().length,
          haReads: Array.isArray(reads) ? reads.length : 0,
          reminderTransactions: existsSync('/tmp/reminder-transactions.jsonl') ? readFileSync('/tmp/reminder-transactions.jsonl', 'utf8').trim().split('\n').length : 0 }));
      });
      api.on('gateway_start', async () => {
        try { await startupRegistryProof(); }
        catch (error) { writeReport({ probe: 'FAIL', error: String(error) }); }
      });
      return;
    }
    if (reminderProductOnly) {
      const observed = registerReminderProductObservations(api);
      api.on('gateway_start', async () => {
        try { await reminderProductProof(api, observed); }
        catch (error) { writeReport({ probe: 'FAIL', error: String(error), stack: error instanceof Error ? error.stack : null,
          calls: observed.calls, results: observed.results, children: observed.children,
          transactionCount: existsSync('/tmp/reminder-transactions.jsonl') ? readFileSync('/tmp/reminder-transactions.jsonl', 'utf8').trim().split('\n').length : 0 }); }
      });
      return;
    }
    const business: BusinessProof = { clock: new Date(), reads: 0, guards: [], results: [], calls: [], agenticActive: false, reminderActive: false,
      directCase: '', directRuns: new Map(), createActive: false, mutationActive: false, reminderOperation: 'create' };
    if (installerOnly) {
      const acquiredContexts = new Map<string, Awaited<ReturnType<typeof acquireOriginalUserTurns>>[]>();
      const originalWrites = new Map<string, { id: string; messageId: string; original: unknown;
        write: ReturnType<typeof retainOriginalUserWrite>; senderId: string; accountId: string; request: string }>();
      api.on('before_message_write', (event, context) => {
        if (context.agentId !== 'main' || !context.sessionKey) return;
        const message: unknown = event.message;
        if (!plain(message) || message.role !== 'user') return;
        const meta = message.__openclaw;
        if (!plain(meta) || !plain(meta.transport) || meta.transport.channel !== 'whatsapp') return;
        assert.equal(typeof message.idempotencyKey, 'string');
        assert.equal(typeof meta.transport.messageId, 'string');
        const original = structuredClone({ content: message.content, provenance: message.provenance, metadata: meta });
        supportedTranscriptProbe.writes++;
        const source = supportedWriteScope.getStore();
        assert(source && typeof source.text === 'string' && typeof source.senderId === 'string' && typeof source.accountId === 'string');
        const write = retainOriginalUserWrite(message, { requestId: source.requestId, request: source.text,
          senderId: source.senderId, accountId: source.accountId });
        originalWrites.set(context.sessionKey, { id: String(message.idempotencyKey), messageId: String(meta.transport.messageId), original,
          write, senderId: source.senderId, accountId: source.accountId, request: source.text });
        if (source?.requestId === meta.transport.messageId) supportedTranscriptProbe.resolverScopeMatches++;
        const text = typeof message.content === 'string' ? message.content :
          Array.isArray(message.content) && message.content.length === 1 && plain(message.content[0]) &&
          message.content[0].type === 'text' ? message.content[0].text : undefined;
        if (typeof text === 'string' && text === source?.text) supportedTranscriptProbe.originalTextMatches++;
        if (plain(meta.senderIdentity) && meta.senderId === source?.senderId && meta.senderIdentity.id === source?.senderId &&
          meta.senderIdentity.type === 'observation' && meta.senderIdentity.pluginId === 'whatsapp' &&
          meta.senderIdentity.accountId === source?.accountId) supportedTranscriptProbe.originalSenderMatches++;
        if (plain(message.provenance) && message.provenance.kind === 'external_user') supportedTranscriptProbe.originalProvenanceMatches++;
        if (!Object.hasOwn(message, 'provenance')) supportedTranscriptProbe.originalProvenanceAbsent++;
      });
      api.on('before_prompt_build', event => { if (event.currentUserMessageId) supportedTranscriptProbe.promptAdmissionIds++; });
      api.on('before_tool_call', async (_event, context) => {
        if (context.agentId !== 'main' || !context.sessionKey || !context.sessionId) return;
        supportedTranscriptProbe.reads++;
        try {
          const name = 'openclaw/plugin-sdk/session-transcript-runtime';
          const sdk: unknown = await import(name);
          assert(plain(sdk) || (sdk !== null && typeof sdk === 'object'));
          const read: unknown = Reflect.get(sdk, 'readSessionTranscriptVisibleMessageDelta');
          assert.equal(typeof read, 'function');
          const page: unknown = await Reflect.apply(read as (...args: unknown[]) => unknown, undefined,
            [{ agentId: 'main', sessionKey: context.sessionKey, sessionId: context.sessionId, maxMessages: 1000, maxBytes: 1000000 }]);
          assert(plain(page) && page.kind === 'page' && Array.isArray(page.entries));
          const readRaw: unknown = Reflect.get(sdk, 'readSessionTranscriptRawDelta');
          assert.equal(typeof readRaw, 'function');
          const rawTarget = { agentId: 'main', sessionKey: context.sessionKey, sessionId: context.sessionId,
            maxEvents: 1024, maxBytes: 1048576 };
          const raw: unknown = await Reflect.apply(readRaw as (...args: unknown[]) => unknown, undefined, [rawTarget]);
          assert(plain(raw) && raw.kind === 'page' && raw.hasMore === false && Array.isArray(raw.events));
          assert(raw.events.length <= rawTarget.maxEvents && Number.isSafeInteger(raw.serializedBytes) &&
            Number(raw.serializedBytes) <= rawTarget.maxBytes && typeof raw.cursor === 'string');
          let previousSeq = -1;
          for (const item of raw.events) {
            assert(plain(item) && Number.isSafeInteger(item.seq) && Number(item.seq) > previousSeq && plain(item.event));
            previousSeq = Number(item.seq);
            const event = item.event, message = event.message;
            // Only structural names enter the diagnostic output, never source
            // payloads, cursor contents or persisted tool arguments/results.
            const shape = JSON.stringify({ type: event.type, keys: Object.keys(event).sort(),
              ...plain(message) ? { role: message.role, keysMessage: Object.keys(message).sort(),
                blocks: Array.isArray(message.content) ? message.content.map((part: unknown) => plain(part) ? part.type : typeof part) : typeof message.content } : {} });
            if (!supportedTranscriptProbe.rawShapes.includes(shape)) supportedTranscriptProbe.rawShapes.push(shape);
          }
          supportedTranscriptProbe.rawPages++;
          for (const entry of page.entries) {
            assert(plain(entry) && plain(entry.message));
            const matching: unknown[] = raw.events.filter((item: unknown) => plain(item) && plain(item.event) && item.event.type === 'message' && item.event.id === entry.entryId);
            assert.equal(matching.length, 1);
            const original = matching[0]; assert(plain(original) && plain(original.event));
            assert.deepEqual(original.event.message, entry.message);
          }
          supportedTranscriptProbe.rawVisibleMatches++;
          const continued: unknown = await Reflect.apply(readRaw as (...args: unknown[]) => unknown, undefined,
            [{ ...rawTarget, cursor: raw.cursor }]);
          assert(plain(continued) && continued.kind === 'page' && continued.hasMore === false &&
            Array.isArray(continued.events) && continued.events.length === 0 && continued.cursor === raw.cursor);
          supportedTranscriptProbe.rawCursorContinuations++;
          const write = originalWrites.get(context.sessionKey);
          const matches = page.entries.filter((entry: unknown) => plain(entry) && plain(entry.message) && entry.message.idempotencyKey === write?.id);
          if (!write || matches.length !== 1) { supportedTranscriptProbe.missing++; return; }
          const matched: unknown = matches[0]; assert(plain(matched) && plain(matched.message));
          const meta = matched.message.__openclaw; assert(plain(meta) && plain(meta.transport));
          assert.equal(meta.transport.messageId, write.messageId);
          assert.deepEqual({ content: matched.message.content, provenance: matched.message.provenance, metadata: meta }, write.original);
          supportedTranscriptProbe.persistedMatches++;
          const sessionsName = 'openclaw/plugin-sdk/agent-sessions';
          const sessions: unknown = await import(sessionsName);
          assert(sessions !== null && typeof sessions === 'object');
          const manager: unknown = Reflect.get(sessions, 'SessionManager');
          assert.equal(typeof manager, 'function');
          const readContext: unknown = Reflect.get(manager as object, 'readSessionContext');
          assert.equal(typeof readContext, 'function');
          const seen: unknown = Reflect.apply(readContext as (...args: unknown[]) => unknown, manager,
            [{ agentId: 'main', sessionKey: context.sessionKey, sessionId: context.sessionId },
              (messages: Iterable<unknown>, header: unknown, version: unknown) => {
                assert(plain(header)); assert.equal(header.id, context.sessionId);
                assert(plain(version)); assert.equal(typeof version.generation, 'string');
                let count = 0, bytes = 0, matched = false;
                for (const message of messages) {
                  assert(++count <= 1000); bytes += Buffer.byteLength(JSON.stringify(message)); assert(bytes <= 1000000);
                  if (plain(message) && message.idempotencyKey === write.id) {
                    assert.deepEqual({ content: message.content, provenance: message.provenance, metadata: message.__openclaw }, write.original);
                    supportedTranscriptProbe.synchronousPayloadMatches++; matched = true; break;
                  }
                }
                assert(matched); return true;
              }]);
          assert.equal(seen, true); supportedTranscriptProbe.synchronousVersionMatches++;
          const resolver = supportedWriteScope.getStore(); assert(resolver);
          await assert.rejects(acquireOriginalUserTurns({ target: { agentId: 'main', sessionKey: context.sessionKey, sessionId: context.sessionId },
            binding: { conversationRef: context.sessionKey, channel: 'whatsapp', accountId: write.accountId,
              kind: 'direct', peerId: write.senderId, threadId: null, requesterId: write.senderId },
            request: write.request, write: write.write,
            assertCurrent() { assert.equal(supportedWriteScope.getStore(), resolver); assert(api.lifecycle.signal); api.lifecycle.signal.throwIfAborted(); } }), /native_original_history_resource_bounds_unavailable/);

          supportedTranscriptProbe.historyDisabled++;
        } catch (error) { supportedTranscriptProbe.errors.push(error instanceof Error ? error.stack ?? String(error) : String(error)); }
      });
      api.on('agent_end', (_event, context) => {
        if (context.agentId !== 'main' || !context.runId) return;
        for (const acquired of acquiredContexts.get(context.runId) ?? []) {
          try { acquired.assertCurrent(); supportedTranscriptProbe.settledOriginalContexts++; }
          catch (error) { supportedTranscriptProbe.errors.push(error instanceof Error ? error.stack ?? String(error) : String(error)); }
        }
        acquiredContexts.delete(context.runId);
      });
      const agenticCreate = registerCompletionV6Proof(api, { resultVersion: 3,
        active: () => business.agenticActive, accountId: 'fixture-8', route: '+15550000001',
        parentSessionKey: 'agent:main:main', requestId: 'native-monitor-main-domain-agentic',
        assertCurrent() { assert(business.agenticActive && business.agenticCurrent); business.agenticCurrent(); },
        onCompletion({ guard, ...proof }) {
          business.completion = proof; business.reads = proof.backendReads;
          business.guards.push(guard); business.clock = new Date();
        },
      });
      assert(agenticCreate);
      const mutationCreate = registerCompletionV6Proof(api, { resultVersion: 3,
        active: () => business.mutationActive, accountId: 'fixture-23', route: '+15550000001',
        parentSessionKey: 'agent:main:main', requestId: 'native-monitor-main-jessica-mutation',
        assertCurrent() { assert(business.mutationActive && business.agenticCurrent); business.agenticCurrent(); },
        mutation: { source() { assert(business.createSource); return business.createSource; } },
        onCompletion({ guard, ...proof }) { business.completion = proof; business.reads = proof.backendReads; business.guards.push(guard); business.clock = new Date(); },
      }); assert(mutationCreate);
      for (const [offset, name] of ['direct-agentic-read', 'direct-agentic-cancel'].entries()) {
        const direct = registerCompletionV6Proof(api, { resultVersion: 3,
          active: () => business.directCase === name, accountId: `fixture-${20 + offset}`, route: '+15550000001',
          parentSessionKey: 'agent:main:main', requestId: `native-monitor-${name}`,
          assertCurrent() { assert(business.directCase === name && business.directCurrent); business.directCurrent(); },
          onCompletion({ guard: _guard, ...proof }) { business.completion = proof; },
        });
        assert(direct); business.directRuns.set(name, direct.runDirect);
      }
      api.on('before_tool_call', (event, context) => {
        if (event.toolName === 'jessica_execute' || event.toolName === 'jessica_read' || event.toolName === 'benson_reminder_create' || event.toolName === 'benson_reminder_delete') return;
        assert(['jessica_task', 'reminder_task'].includes(event.toolName)); assert(context.runId && context.toolCallId);
        assert.equal(event.runId, context.runId); assert.equal(event.toolCallId, context.toolCallId);
        assert(context.sessionId && context.sessionKey);
        business.calls.push({ callId: context.toolCallId, runId: context.runId, sessionId: context.sessionId, sessionKey: context.sessionKey });
      });
      const policy = loadPolicy({ version: '1', defaultDecision: 'deny', rules: ['read', 'control'].map(actionClass => ({
        subject: 'reader', actionClass, deviceScope: 'jessica-vacuum', decision: 'allow' })) });
      // Disposable business policy/backend; native provenance alone grants neither.
      const create = createJessicaTaskToolFactory({ roster: { accountId: 'fixture-8', approvedIds: ['reader'],
        subjectForRoute: route => route === '+15550000001' ? 'reader' : null }, policy, clock: () => business.clock,
        async read(request, identity, authority) {
          assert.deepEqual(request, { operation: 'status' }); assert(plain(identity)); assert.equal(identity.senderId, 'reader');
          authority.assertCurrent(); business.guards.push(authority.assertCurrent);
          await Promise.resolve(); authority.assertCurrent(); business.reads++;
          const at = business.clock.toISOString();
          return validateResult({ schemaVersion: '1', domain: 'jessica-vacuum', operation: 'status', status: 'success', verified: true,
            data: { kind: 'status', observedAt: at, sourceUpdatedAt: at, freshness: 'fresh', state: 'docked', batteryLevel: 100,
              activeSegments: [], currentSegment: null }, warnings: [], error: null, pendingContext: null }, null, business.clock);
        }, jsonResult(raw) {
          const value = validateDomainResultEnvelope(raw);
          return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value };
        } });
      let reminderGuard: () => void = () => { throw new Error('Reminder invocation unavailable'); };
      const reminderCreate = createReminderTaskToolFactory({
        identities: loadIdentityContract({ accountId: 'fixture-19', trustedRequesterIds: ['reader'],
          recipients: [{ id: 'reader', type: 'person', channel: 'whatsapp', to: '+15550000001' }] }),
        clock: () => business.clock,
        transaction: { async execute(request) {
          reminderGuard(); assert.equal(request.operation, 'list-reminders'); assert.equal(request.requesterId, 'reader');
          await Promise.resolve(); reminderGuard(); business.reads++;
          const matches = [1, 2, 3].map(index => ({ schemaVersion: 4, reminderId: `native-reminder-${index}`,
            status: 'active', content: `Native reminder ${index}`, schedules: [{ type: 'one-shot',
              resolvedTime: '2026-11-02T10:00:00+02:00', timezone: 'Asia/Jerusalem' }] }));
          return { status: 'success', operation: 'list', verified: true, matchCount: matches.length, matches, warnings: [] };
        } },
        jsonResult(value) { return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }; },
      });
      function reminderMutationFactory(operation: 'create' | 'delete', accountId: string) {
      const active = () => business.createActive && business.reminderOperation === operation;
      const toolName = operation === 'create' ? 'benson_reminder_create' : 'benson_reminder_delete';
      const reminderId = operation === 'create' ? 'isolated-created' : 'isolated-existing';
      const createIdentities = loadIdentityContract({ accountId, trustedRequesterIds: ['reader'],
        recipients: [{ id: 'reader', type: 'person', channel: 'whatsapp', to: '+15550000001' }] });
      let verifyTransaction: ((args: unknown, value: unknown) => void) | undefined;
      let createWork: { callId: string; source: CurrentRequestProjection; deps: Dependencies } | undefined;
      let createChild: { runId: string; callId: string; sessionId: string; sessionKey: string; guard: () => void;
        value: unknown } | undefined;
      let createAfter: { runId: string | undefined; callId: string | undefined; value: unknown; error: string | undefined } | undefined;
      let createHook: { runId: string; callId: string; sessionId: string; sessionKey: string } | undefined;
      let createTerminal: { runId: string | undefined; sessionId: string | undefined; sessionKey: string; success: boolean; messages: unknown[] } | undefined;
      const createSessionKey = `agent:reminder-service:subagent:${randomUUID()}`;
      api.on('before_tool_call', (event, ctx) => {
        if (!active() || event.toolName !== toolName) return;
        assert.equal(createHook, undefined); assert(ctx.runId && ctx.toolCallId && ctx.sessionId && ctx.sessionKey);
        assert.equal(event.runId, ctx.runId); assert.equal(event.toolCallId, ctx.toolCallId);
        createHook = { runId: ctx.runId, callId: ctx.toolCallId, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey };
      });
      api.on('after_tool_call', (event, ctx) => {
        if (active() && event.toolName === toolName) createAfter = { runId: ctx.runId, callId: ctx.toolCallId, value: event.result, error: event.error };
      });
      api.on('agent_end', (event, ctx) => {
        if (ctx.sessionKey === createSessionKey) createTerminal = { runId: ctx.runId, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey, success: event.success, messages: event.messages };
      });
      const createTask = createReminderTaskToolFactory({ resultVersion: 3, identities: createIdentities, clock: () => new Date(),
        transaction: { async execute(request, authority) {
          authority.assertCurrent(); assert.equal(request.operation, operation === 'create' ? 'create-intent' : 'delete-reminder'); await Promise.resolve(); authority.assertCurrent();
          assert(createWork);
          if (request.operation === 'create-intent') { assert(!('items' in request.input)); assert.equal(request.input.provenance?.currentEvidenceId, createWork.source.context.current.entryId); }
          else { assert(request.operation === 'delete-reminder'); assert.equal(request.reminderId, reminderId); }
          business.reads++;
          return { status: 'success', operation, reminderId, transaction: { status: 'success', verified: true },
            data: { ...(operation === 'delete' ? { padding: ['א'.repeat(10000), 'x'.repeat(10000)] } : {}),
              record: { reminderId, status: operation === 'create' ? 'active' : 'deleted',
              content: request.operation === 'create-intent' && !('items' in request.input) ? request.input.content : 'existing reminder',
              ...(request.operation === 'create-intent' && !('items' in request.input) ? { schedule: request.input.schedule, calendar: request.input.calendar } : {}) } }, transport: { deliveries: [] }, warnings: [] };
        } },
        jsonResult(value) { return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }; },
        task: {
          source() { assert(active() && business.createSource); return business.createSource; },
          async run(_request, work) {
            assert.equal(createWork, undefined); createWork = work; work.deps.authority.assertCurrent();
            const parent = business.calls.find(call => call.callId === work.callId); assert(parent?.runId);
            const now = new Date(), inputId = work.source.context.current.entryId, text = work.source.context.current.text;
            const input = { sourceConversation: { type: work.deps.route.sourceType, id: work.deps.route.sourceId }, requesterId: work.deps.route.requesterId,
              recipientIds: [work.deps.route.requesterId], content: 'drink water', schedule: { type: 'one-shot', resolvedTime: '2026-11-02T10:00:00+02:00', timezone: 'Asia/Jerusalem' }, calendar: { requested: false },
              provenance: { schemaVersion: 1, contextId: work.source.context.conversation.conversationRef, revision: 1,
                createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 300_000).toISOString(),
                sourceConversation: { type: work.deps.route.sourceType, id: work.deps.route.sourceId }, requesterId: work.deps.route.requesterId,
                currentEvidenceId: inputId, evidence: [{ id: inputId, text }], fieldEvidence: [
                  { field: 'content', evidenceId: inputId, quote: 'drink water' }, { field: 'schedule', evidenceId: inputId, quote: 'November 2 at 10:00' },
                  { field: 'calendar.requested', evidenceId: inputId, quote: 'without a calendar event' }] } };
            writeFileSync(`/tmp/reminder-${operation}-input.json`, JSON.stringify(operation === 'create' ? { input } : { requesterId: work.deps.route.requesterId, reminderId }), { mode: 0o600 });
            const receiptProvider = await observeOpenClawToolExecution(createSessionKey, () => work.deps.authority.assertCurrent(), new URL('file:///receipt-patch/manifest.json'));
            const normalized = await runReminderNativeTask(_request, work, { executionEvidence: receiptProvider, runtime: api.runtime.subagent,
              toolsAlsoAllow: [toolName], resultVersion: 3,
              sessionKey: createSessionKey, message: `${operation === 'create' ? 'G3_REMINDER_CREATE_CHILD' : 'G3_REMINDER_DELETE_CHILD'} ${JSON.stringify({ input })}`,
              caller: { runId: parent.runId, agentId: 'main', sessionKey: parent.sessionKey, sessionId: parent.sessionId },
              observe() {
                assert(createChild && createTerminal && createAfter);
                const child = createChild; assert.throws(child.guard, 'Retired child invocation is not a live grant');
                const effects = [{ kind: `reminder-${operation}`, reminderId, verified: true }];
                return { validateTool(tool, receipt) { assert(verifyTransaction && receipt); verifyTransaction(receipt.executionArgs, tool.value); }, operation: operation === 'create' ? 'create-intent' : 'delete-reminder',
                  tool: { ...child, name: toolName }, after: createAfter, terminal: createTerminal,
                  effects: { status: 'known', refs: [reminderId], details: effects, reconciliation: { required: false, reason: null } }, uncertainty: [],
                  custody: { assertCurrent() { work.deps.authority.assertCurrent(); assert.equal(createWork, work); assert.equal(createChild, child); } } };
              },
            });
            assert.equal(normalized.completion.completion.outcome, 'NORMAL');
            if (operation === 'delete') {
              assert(JSON.stringify(normalized.completion.facts).length > 16384);
              assert.equal(Buffer.byteLength(JSON.stringify(normalized.completion.facts.data), 'utf8') > 30000, true);
            }
            assert.throws(() => validateCompletion({ ...normalized.completion, binding: { ...normalized.completion.binding, inputId: 'foreign' } }, normalized.authority));
            business.completion = { binding: normalized.completion.binding, backendReads: business.reads, negativeEvidenceCases: 1 }; business.clock = new Date();
            return normalized;
          },
        },
      });
      api.registerTool({ contextVersion: 2, create(ctx) {
        if (!active() || ctx.agentId !== 'reminder-service') return null;
        assert(createWork); const work = createWork;
        return { name: toolName, label: 'Isolated Reminder create', description: 'Create through the existing deterministic Reminder owner, synthetic transaction only.',
          parameters: schemaForTool(toolName, createIdentities, work.deps.route), executionMode: 'sequential',
          async execute(callId, params, signal) {
            const assertCurrent = () => { work.deps.authority.assertCurrent(); signal?.throwIfAborted(); ctx.assertInvocationCurrent(); assert.equal(ctx.sessionKey, createSessionKey); };
            assertCurrent(); assert.equal(createChild, undefined);
            const createRaw = createReminderToolFactory({ name: toolName, source: work.deps, current: work.source,
              jsonResult: (value, verify) => { verifyTransaction = verify; return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }; } });
            const rawTool = createRaw({ ...ctx, assertInvocationCurrent: assertCurrent }); assert(rawTool && !Array.isArray(rawTool));
            const rawResult = await rawTool.execute(callId, params, signal);
            const value = rawResult.details;
            assertCurrent(); assert(createHook && ctx.sessionId && ctx.sessionKey);
            assert.equal(createHook.callId, callId); assert.equal(createHook.sessionId, ctx.sessionId); assert.equal(createHook.sessionKey, ctx.sessionKey);
            createChild = { runId: createHook.runId, callId, sessionId: ctx.sessionId, sessionKey: ctx.sessionKey, guard: assertCurrent, value };
            return rawResult;
          } };
      } });
      return createTask;
      }
      const createTask = reminderMutationFactory('create', 'fixture-22');
      const deleteTask = reminderMutationFactory('delete', 'fixture-24');
      api.registerTool({ contextVersion: 2, create(context) {
        const tool = business.mutationActive ? mutationCreate(context) : business.createActive ? (business.reminderOperation === 'delete' ? deleteTask(context) : createTask(context)) : business.reminderActive ? reminderCreate(context) : business.agenticActive ? agenticCreate(context) : create(context);
        if (!tool || Array.isArray(tool)) return tool;
        return { ...tool, async execute(callId, request, signal, onUpdate) {
          assert.equal(context.agentId, 'main'); assert.equal(context.deliveryContext?.channel, 'whatsapp');
          assert.equal(context.deliveryContext?.accountId, business.mutationActive ? 'fixture-23' : business.createActive ? business.reminderOperation === 'delete' ? 'fixture-24' : 'fixture-22' : business.reminderActive ? 'fixture-19' : 'fixture-8');
          assert.equal(context.deliveryContext?.to, '+15550000001'); assert.equal(context.requesterSenderId, '+15550000001');
          assert.equal(business.calls.at(-1)?.callId, callId);
          if (business.reminderActive) { reminderGuard = () => context.assertInvocationCurrent(); business.guards.push(reminderGuard); }
          const result = await tool.execute(callId, request, signal, onUpdate);
          // Custody starts only after the canonical factory's final live guard
          // succeeds; serialization alone is not a released DomainResult.
          context.assertInvocationCurrent();
          assert(plain(result)); business.results.push(validateDomainResultEnvelope(result.details));
          return result;
        } };
      } });
    }
    const hookCalls = new Map<string, number>();
    api.on('message_sending', async () => {
      hookCalls.set(activeCase, (hookCalls.get(activeCase) ?? 0) + 1);
      if (activeCase === 'hook-error') throw new Error('Isolated hook failure');
      if (activeCase === 'hook-timeout') await new Promise(() => {});
      if (activeCase === 'hook-mutation') return { content: 'Unauthorized replacement' };
      return undefined;
    }, { timeoutMs: 10 });
    let activeCase = '';
    api.on('gateway_start', async () => {
      try {
        if (monitorOnly) { await monitorProof(api, business); return; }
        // Test-only visibility: no native behavior is replaced. The one-file patch
        // is mounted read-only; only private symbols are exported for this proof.
        registerHooks({ load(url, context, nextLoad) {
          const loaded = nextLoad(url, context);
          if (url.endsWith('/monitor-B5qdng3U.mjs')) return { ...loaded,
            source: String(loaded.source) + '\nexport { createBensonResponseDispatch, deliverWebReply, normalizeWhatsAppSendResult };\n' };
          return loaded;
        } });
        const moduleUrl = '/whatsapp/dist/.setup/monitor-B5qdng3U.mjs';
        const native = await import(moduleUrl) as NativeModule;
        const setterUrl = '/whatsapp/dist/runtime-setter-api.js';
        const setter = await import(setterUrl) as { setWhatsAppRuntime(runtime: OpenClawPluginApi['runtime']): void };
        setter.setWhatsAppRuntime(api.runtime);
        const cases: Record<string, unknown>[] = [];
        for (const name of ['success', 'rejection', 'missing-binding', 'resolver-error', 'cancel-before',
          'cancel-after-resolution', 'binding-replaced', 'duplicate', 'model-fallback', 'provider-error', 'native-timeout',
          'hook-mutation', 'hook-error', 'hook-timeout', 'async-turn', 'async-gate',
          'handoff-missing-signal', 'handoff-foreign-context', 'handoff-aborted-signal', 'handoff-retired-signal', 'legacy-consumer']) {
          activeCase = name;
          const abort = new AbortController(), sink: string[] = [], errors: string[] = [];
          const handoffAbort = new AbortController();
          const receipts: unknown[] = [];
          let runId = '', captured: Dispatcher | undefined;
          let handoff: ReturnType<typeof readNativeHandoff> | undefined;
          let nativeArgs: Parameters<typeof getReplyFromConfig> | undefined, forwarded = false, nativeGateCalls = 0;
          const requestId = `whatsapp-${name}`;
          const delivery = createMainResponseDelivery({ mode: 'native-resolver', requestId, agentId: 'main',
            runId: () => runId,
            assertCurrent: () => { isolated(); abort.signal.throwIfAborted(); assert.notEqual(name, 'rejection');
              if (name !== 'legacy-consumer') { assert(handoff); handoff.assertCurrent(); } },
            responseFor: raw => {
              assert(raw && typeof raw === 'object' && 'text' in raw && typeof raw.text === 'string');
              if ('isError' in raw && raw.isError === true) return createResponseEnvelope({ messageCandidate: null }, {
                requestId, source: { type: 'main', agentId: 'main', runId }, status: 'failure', results: [], pendingContext: null,
                provenance: { executionVerified: false, completionCorrelated: false },
                lifecycle: { domainExecution: 'uncertain', failure: { code: 'RUN_OUTCOME_UNRESOLVED' } },
                responsePolicy: { preferredMode: 'safe_failure', allowedModes: ['safe_failure'] },
              });
              return createResponseEnvelope({ messageCandidate: { text: raw.text, language: 'en' } }, {
                requestId, source: { type: 'main', agentId: 'main', runId }, status: 'success', results: [], pendingContext: null,
                provenance: { executionVerified: 'not_applicable', completionCorrelated: false },
                lifecycle: { domainExecution: 'none', failure: null },
                responsePolicy: { preferredMode: 'pass_through', allowedModes: ['pass_through', 'safe_failure'] },
              });
            }, presentation: { language: 'en', now: new Date().toISOString(), timezone: 'UTC' },
          });
          const key = { channelId: 'whatsapp', accountId: 'default', capability: 'benson.response-controller.v1' };
          const binding = Object.freeze({ createTurn({ ctx }: { ctx: Record<string, unknown> }) {
            if (name === 'async-turn') return Promise.reject(new Error('Invalid asynchronous Controller factory'));
            return Object.freeze({ beforeNativeDeliver(payload: unknown, info: { kind: string }) {
              if (name === 'async-gate') return Promise.reject(new Error('Invalid asynchronous Controller gate'));
              nativeGateCalls++; return delivery.beforeNativeDeliver(payload, info);
            },
              resolve: (resolve: () => Promise<unknown>, rawHandoff: unknown) => {
                let signal = abort.signal;
                // Explicit legacy consumer ignores the additive argument and
                // retains its previously accepted Main-only authority profile.
                if (name !== 'legacy-consumer') {
                  handoff = readNativeHandoff(rawHandoff, ctx); signal = handoff.abortSignal;
                  assert(nativeArgs); assert.equal(handoff.ctx, nativeArgs[0]);
                  assert.equal(handoff.abortSignal, nativeArgs[1]?.abortSignal);
                }
                return delivery.resolveNativeCandidate({
                resolve: async () => {
                  if (name === 'resolver-error') throw new Error('Isolated resolver failure');
                  const result = await resolve();
                  if (name === 'cancel-after-resolution') abort.abort();
                  if (name === 'binding-replaced') lease?.dispose();
                  return result;
                }, signal,
                copyMetadata: (source, approved) => copyReplyPayloadMetadata(source as ReplyPayload, approved),
              }).then(prepared => {
                // Retire after Controller preparation, so the final gate must
                // revalidate instead of trusting the earlier signal check.
                if (name === 'handoff-retired-signal') handoffAbort.abort(new Error('Isolated scope retirement'));
                return prepared;
              }); },
            });
          } });
          const lease = name === 'missing-binding' ? undefined : api.runtime.channel.runtimeContexts.register({ ...key, context: binding });
          const nativeDispatch: Dispatch = params => {
            captured = params.dispatcher; const resolver = params.replyResolver; assert(resolver);
            return api.runtime.channel.reply.dispatchReplyFromConfig({ ...params, replyResolver: (...args) => {
              // Negative-only boundary fault injection. Never alter native objects;
              // ordinary cases pass the actual final native argument references.
              if (name === 'handoff-missing-signal') {
                const options = { ...args[1] }; delete options.abortSignal; args = [args[0], options, args[2]];
              }
              if (name === 'handoff-foreign-context') args = [{ ...args[0], AccountId: 'foreign' }, args[1], args[2]];
              if (name === 'handoff-aborted-signal' || name === 'handoff-retired-signal') {
                if (name === 'handoff-aborted-signal') handoffAbort.abort(new Error('Isolated pre-aborted scope'));
                args = [args[0], { ...args[1], abortSignal: handoffAbort.signal }, args[2]];
              }
              nativeArgs = args;
              return resolver(...args);
            } });
          };
          const dispatch = native.createBensonResponseDispatch(nativeDispatch, api.runtime.channel, 'default', abort.signal);
          if (name === 'cancel-before') abort.abort();
          try {
            await api.runtime.channel.reply.dispatchReplyWithBufferedBlockDispatcher({ cfg: api.config,
              ctx: { Body: name === 'model-fallback' ? 'G3_TERMINAL_NATIVE_FALLBACK' : name === 'provider-error'
                  ? 'G3_TERMINAL_PROVIDER_ERROR' : name === 'native-timeout' ? 'G3_TERMINAL_NATIVE_TIMEOUT' : 'G3_BOUNDED_SUCCESS',
                From: 'fixture-operator', To: 'fixture-sink', AgentId: 'main', SessionKey: `agent:main:${requestId}`,
                Provider: 'webchat', Surface: 'webchat', ChatType: 'direct', SenderId: 'fixture-operator', MessageSid: requestId },
              dispatcherOptions: { onError: error => { errors.push(String(error)); }, deliver: async (payload, info) => {
                assert.equal(info.kind, 'final');
                const receipt = await native.deliverWebReply({ replyResult: payload,
                  transport: { accountId: 'default', conversationId: '+15550000001', conversationKind: 'direct',
                    chatJid: '15550000001@s.whatsapp.net', recipientJid: '15550000002@s.whatsapp.net', correlationId: requestId,
                    reply: async (text: string) => {
                      sink.push(text);
                      return native.normalizeWhatsAppSendResult({ key: { id: `${requestId}-${sink.length}`,
                        remoteJid: '15550000001@s.whatsapp.net', fromMe: true } }, 'text');
                    } }, maxMediaBytes: 1024, textLimit: 4096, skipLog: true, tableMode: 'code', chunkMode: 'length',
                  replyLogger: { info() {}, warn() {}, debug() {}, error() {} },
                });
                assert(plain(receipt)); assert.equal(receipt.providerAccepted, true);
                assert(plain(receipt.receipt)); receipts.push(receipt.receipt);
              } }, replyResolver: (...args) => {
                assert(nativeArgs); assert.equal(args.length, nativeArgs.length);
                for (const [index, value] of args.entries()) assert.equal(value, nativeArgs[index]);
                forwarded = true; return getReplyFromConfig(...args);
              }, dispatchReplyFromConfig: dispatch,
              replyOptions: { disableTools: true, abortSignal: abort.signal, timeoutOverrideMs: name === 'native-timeout' ? 1000 : 5000,
                onAgentRunStart(id) { assert.equal(runId, ''); runId = id; } },
            });
            if (name === 'duplicate') {
              assert(captured); assert(sink[0]); captured.sendFinalReply({ text: sink[0] }); await captured.waitForIdle();
            }
          } catch (error) { errors.push(String(error)); }
          finally { lease?.dispose(); }
          const allowed = ['success', 'duplicate', 'model-fallback', 'provider-error', 'native-timeout', 'hook-error', 'hook-timeout', 'legacy-consumer'].includes(name);
          assert.equal(sink.length, allowed ? 1 : 0, JSON.stringify({ name, sink, errors, state: delivery.snapshot() }));
          assert.equal(receipts.length, sink.length);
          if (allowed) assert.deepEqual(errors, [], name);
          if (allowed) assert(forwarded && (handoff || name === 'legacy-consumer'), 'Original native arguments must be forwarded');
          if (name.startsWith('handoff-')) {
            if (name !== 'handoff-retired-signal') assert(errors.length > 0, name);
            else { assert(nativeGateCalls > 0); assert.equal(delivery.snapshot().outcome, 'blocked'); }
            assert.equal(forwarded, name === 'handoff-retired-signal', 'Invalid scope must block before resolver disclosure');
          }
          if (name.startsWith('hook-')) assert((hookCalls.get(name) ?? 0) > 0, 'native hook must actually run');
          if (name === 'provider-error' || name === 'native-timeout') {
            assert.equal(sink[0], 'I cannot verify a final outcome. The operation may have had effects; I will not repeat it automatically.');
          }
          cases.push({ name, deliveries: sink.length, receipts, hookCalls: hookCalls.get(name) ?? 0,
            errors, controller: delivery.snapshot(), nativeHandoffReceived: handoff !== undefined,
            originalArgumentsForwarded: forwarded, nativeGateCalls, injectedHandoffFault: name.startsWith('handoff-') });
        }
        writeReport({ probe: 'PASS', G3: 'BLOCKED', whatsappPlugin: '2026.10.10', cases,
          limits: 'Actual pinned WhatsApp delivery implementation with synthetic in-memory transport receipts. No real WhatsApp server, credentials, listener, registration or production authority proven.' });
      } catch (error) { writeReport({ probe: 'FAIL', error: String(error), stack: error instanceof Error ? error.stack : null }); }
    });
  },
};

// Version-pinned diagnostic profile: real native owners; only lower transport/auth
// and version inputs are synthetic. These scripts execute inside the existing
// disposable namespaces, never through a Gateway command or host runtime.
const connectionDiagnosticSource = `import assert from 'node:assert/strict';
import fs from 'node:fs';
import {registerHooks} from 'node:module';
import {EventEmitter} from 'node:events';
import {randomUUID} from 'node:crypto';
const scenario=process.argv[2]??'controller-428'; const abort=new AbortController();
const secret='SENTINEL_AUTH_NEVER_LOG';
let constructors=0, sock, options, closeFailure=false; const made=Promise.withResolvers();
const unknown=new Error('Synthetic constructor failure');
const orig=Object.assign(new Error('Connection Closed'),{output:{statusCode:428}});
orig.stack='Error: '+secret+'\\n at raw (/private/'+secret+':1:1)\\n at permitted (/node_modules/baileys/lib/Socket/socket.js:111:9)\\n at secret (/node_modules/baileys/lib/'+secret+'.js:12:3)';
const fakeSocket=()=>{
 const ws=new EventEmitter(); ws.isClosed=false;ws.isClosing=false;ws.isOpen=false;
 ws.close=async()=>{ if(closeFailure)throw new Error(secret);ws.isClosed=true;ws.emit('close',1000,Buffer.from(secret));};
 return {ws,ev:new EventEmitter(),user:{},end:async()=>{if(closeFailure)throw new Error(secret);await ws.close();}};
};
globalThis.__diagnosticFactory=(o)=>{constructors++;options=o;if(scenario==='sync')throw orig;if(scenario==='monitor-untyped')throw unknown;sock=fakeSocket();made.resolve(sock);
 if(scenario==='controller-health')setImmediate(()=>{sock.ws.isOpen=true;sock.ev.emit('connection.update',{connection:'open'});});
 if(scenario==='monitor-close')setImmediate(()=>sock.ev.emit('connection.update',{connection:'open'}));
 else if(scenario.startsWith('monitor')&&scenario!=='monitor-408')setImmediate(()=>sock.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:orig}}));
 return sock;};
let liveLookups=0, fallbackLookups=0;
globalThis.__diagnosticLiveVersion=({signal})=>{
 assert(signal instanceof AbortSignal);liveLookups++;globalThis.__diagnosticVersion?.();
 return {isLatest:scenario!=='monitor-428',version:[2,3000,2]};
};
globalThis.__diagnosticFallbackVersion=()=>{fallbackLookups++;return {version:[2,3000,1]};};
globalThis.__diagnosticWire={constructions:0,closes:0};
const wireSource=\`import {EventEmitter} from 'node:events';export default class Wire extends EventEmitter {static OPEN=1;static CONNECTING=0;static CLOSING=2;static CLOSED=3;constructor(){super();this.readyState=0;globalThis.__diagnosticWire.constructions++;globalThis.__diagnosticWire.instance=this;} close(){globalThis.__diagnosticWire.closes++;this.readyState=3;queueMicrotask(()=>this.emit('close',1000,Buffer.from('SENTINEL_AUTH_NEVER_LOG')));}send(data,cb){cb?.();}}\`;
registerHooks({resolve(specifier,ctx,next){if(scenario.startsWith('baileys')&&specifier==='ws'&&ctx.parentURL?.endsWith('/Client/websocket.js'))return {url:'data:text/javascript,'+encodeURIComponent(wireSource),shortCircuit:true};return next(specifier,ctx);},load(url,ctx,next){
 if((scenario==='logging-failure'||scenario==='queue-logging-failure')&&new URL(url).pathname.endsWith('/plugin-sdk/runtime-env.js')){let source=String(next(url,ctx).source);assert(source.includes('r as getChildLogger'));source=source.replace('r as getChildLogger','r as bensonActualLogger');return {format:'module',shortCircuit:true,source:source+\`\\nfunction getChildLogger(...args){if(args[0]?.module==='web-connection-diagnostic')return{info(){globalThis.__diagnosticLogFailures++;throw new Error('synthetic logger failure')}};return bensonActualLogger(...args);}\`};}
 if(scenario.startsWith('baileys')&&new URL(url).pathname.endsWith('/session.runtime-B9asd-5r.mjs'))return{format:'module',shortCircuit:true,source:\`import {makeWASocket,initAuthCreds,DEFAULT_CONNECTION_CONFIG} from '/candidate/whatsapp/node_modules/baileys/lib/index.js';export const a=makeWASocket;export const s=async()=>({state:{creds:initAuthCreds(),keys:{get:async()=>({}),set:async()=>{}}}});export const fetchLatestWaWebVersion=globalThis.__diagnosticLiveVersion;export const r=globalThis.__diagnosticFallbackVersion;export const i=k=>k;export const n=(...args)=>DEFAULT_CONNECTION_CONFIG.makeSignalRepository(...args);export const t=JSON;export const o={BufferJSON:{replacer:(_key,value)=>value}};\`};
 if(new URL(url).pathname.endsWith('/session.runtime-B9asd-5r.mjs'))return{format:'module',shortCircuit:true,source:\`export const a=o=>globalThis.__diagnosticFactory(o);export const s=async()=>({state:{creds:{},keys:{get:async()=>({}),set:async()=>{}}}});export const fetchLatestWaWebVersion=globalThis.__diagnosticLiveVersion;export const r=globalThis.__diagnosticFallbackVersion;export const i=k=>k;export const n=()=>({});export const t=JSON;export const o={BufferJSON:{replacer:(_key,value)=>value}};\`};
 if(scenario==='queue-current'&&new URL(url).pathname.endsWith('/socket-close-BvdLXlbQ.mjs')){const loaded=next(url,ctx),text=String(loaded.source),needle='const seen = new Set();';assert.equal(text.split(needle).length,2);return{format:'module',shortCircuit:true,source:text.replace(needle,needle+' globalThis.__diagnosticSeen=seen;')};}
 return next(url,ctx);
}});
const runtime=await import('/candidate/whatsapp/dist/.setup/runtime-C5kM4SuW.mjs');
const {setLoggerOverride}=await import('/sdk/dist/plugin-sdk/runtime-env.js'); setLoggerOverride({level:'info',file:'/tmp/diagnostic-'+scenario+'.log'});
const native=await import('/candidate/whatsapp/dist/.setup/socket-close-BvdLXlbQ.mjs');
const controllerModule=await import('/candidate/whatsapp/dist/.setup/connection-controller-g_8-U3na.mjs');
const diag=()=>native.bensonCreateConnectionDiagnostic({runId:randomUUID(),connectionId:randomUUID()});
const logpath='/tmp/diagnostic-'+scenario+'.log';
const logger=await import('/sdk/dist/logger-D10DOPMK.mjs');
const records=()=>fs.readFileSync(logpath,'utf8').split('\\n').filter(Boolean).map(s=>JSON.parse(s)).flatMap(o=>Object.values(o).filter(v=>typeof v==='object'&&v?.schemaVersion===1&&v?.event));
if(scenario==='queue-current'||scenario==='queue-logging-failure'){
 globalThis.__diagnosticLogFailures=0;
 const auth=await import('/candidate/whatsapp/dist/.setup/auth-store-DMOniiuA.mjs');
 const d=diag(),dir='/tmp/inert-publication',held=Promise.withResolvers(),started=Promise.withResolvers(),late=Promise.withResolvers(),lateStarted=Promise.withResolvers();
 fs.mkdirSync(dir,{recursive:true});const stages=[],order=[];let errors=0;const rejected=new Error(secret);
 auth.k(dir,async observe=>{order.push('first');started.resolve();await held.promise;await auth.M(dir,{fixture:'inert'},stage=>{stages.push(stage);observe(stage);});throw rejected;},error=>{assert.equal(error,rejected);errors++;},d);
 await started.promise;
 auth.k(dir,async()=>{order.push('second');},()=>assert.fail('Unexpected second error'),d);
 assert.equal(await auth.j(dir,25),'timed_out');
 const captured=auth.j(dir,5000);
 auth.k(dir,async()=>{order.push('later');lateStarted.resolve();await late.promise;},()=>assert.fail('Unexpected later error'),d);
 held.resolve();assert.equal(await captured,'drained');await lateStarted.promise;
 assert.deepEqual(order,['first','second','later']);assert.equal(errors,1);
 late.resolve();assert.equal(await auth.j(dir,5000),'drained');
 assert.deepEqual(JSON.parse(fs.readFileSync(dir+'/creds.json','utf8')),{fixture:'inert'});assert.equal(fs.statSync(dir+'/creds.json').mode&511,384);
 for(const stage of ['current-import','current-serialize','current-path-check','current-atomic-publication','current-before-rename','current-published'])assert(stages.includes(stage));
 d.summary();await logger.n();
 if(scenario==='queue-logging-failure'){
  assert(globalThis.__diagnosticLogFailures>0);console.log(JSON.stringify({probe:'PASS',scenario,unchangedOrdering:true,originalErrorPreserved:true,inertAtomicPublication:true,loggingFailureIsNonInterfering:true,captureComplete:false,records:[]}));
 }else{
  const rows=records(),failed=rows.find(r=>r.event==='queue-barrier-finished'&&r.barrierOutcome==='timed_out');
  assert.equal(failed.tailSaveId,2);assert.equal(failed.activeSaveId,1);assert.equal(failed.pendingSaves,2);assert.equal(failed.saveStage,'save-task');assert(failed.barrierElapsedMs>=20&&failed.barrierElapsedMs<1000);
  const drained=rows.find(r=>r.event==='queue-barrier-finished'&&r.barrierOutcome==='drained'&&r.tailSaveId===2);assert(drained);assert.equal(drained.activeSaveId,3);
  assert(!JSON.stringify(rows).includes(secret));assert(!JSON.stringify(rows).includes(dir));
  for(let id=100;id<1100;id++)d.event('queue-barrier-entered','credential-queue',void 0,{...failed,barrierId:id,barrierOutcome:'waiting'});
  await logger.n();const saturated=records();assert(globalThis.__diagnosticSeen.size<=64);assert(saturated.length<=64);assert(saturated.some(r=>r.event==='overflow'&&r.captureComplete===false));
  assert(!JSON.stringify(saturated).includes(secret));assert(!JSON.stringify(saturated).includes(dir));
  console.log(JSON.stringify({probe:'PASS',scenario,unchangedOrdering:true,originalErrorPreserved:true,capturedTailUnchanged:true,inertAtomicPublication:true,boundedDeduplication:true,saturation:{keys:globalThis.__diagnosticSeen.size,records:saturated.length,overflow:saturated.find(r=>r.event==='overflow')},stages,records:rows}));
 }
}else if(scenario==='queue-backup'){
 const auth=await import('/candidate/whatsapp/dist/.setup/auth-store-DMOniiuA.mjs');
 const d=diag(),held=Promise.withResolvers(),started=Promise.withResolvers();let hold=false;
 await native.r(false,false,{authDir:'/tmp/synthetic-auth',bensonDiagnostic:d,beforeCredentialPersistence:async()=>{if(hold){started.resolve();await held.promise;}}});
 const file='/tmp/synthetic-auth/creds.json';fs.writeFileSync(file,JSON.stringify({fixture:secret}),{mode:384});hold=true;sock.ev.emit('creds.update',{});await started.promise;
 assert.equal(await auth.j('/tmp/synthetic-auth',25),'timed_out');
 await logger.n();let rows=records(),pending=rows.find(r=>r.event==='queue-barrier-finished');assert.equal(pending.saveStage,'backup-before-persistence');assert.equal(pending.activeSaveId,1);
 hold=false;held.resolve();await auth.A('/tmp/synthetic-auth');assert.equal(await auth.j('/tmp/synthetic-auth',100),'drained');
 assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{});assert.equal(fs.statSync(file).mode&511,384);
 native.bensonDiagnosticSocketCleanup(sock);d.summary();await logger.n();rows=records();assert(!JSON.stringify(rows).includes(secret));assert(!JSON.stringify(rows).includes('/tmp/synthetic-auth'));
 console.log(JSON.stringify({probe:'PASS',scenario,actualNativeSaveTask:true,inertBackupAndCurrentPublication:true,timeoutDoesNotCancelSave:true,records:rows}));
}else if(scenario==='logging-failure'){
 globalThis.__diagnosticLogFailures=0;const d=diag();await native.r(false,false,{authDir:'/tmp/synthetic-auth',bensonDiagnostic:d});
 await assert.rejects(()=>native.r(false,false,{authDir:'/tmp/synthetic-auth'}),{code:'DIAGNOSTIC_SOCKET_BUDGET_EXHAUSTED'});
 native.bensonDiagnosticSocketCleanup(sock);d.summary();assert.equal(constructors,1);assert(globalThis.__diagnosticLogFailures>0);
 console.log(JSON.stringify({probe:'PASS',scenario,constructors,captureComplete:false,reason:'LOGGER_FAILURE',records:[]}));
}else if(scenario.startsWith('monitor')){
 runtime.a({channel:{}});
 const {setRuntimeConfigSnapshot}=await import('/sdk/dist/plugin-sdk/runtime-config-snapshot.js');
 setRuntimeConfigSnapshot({channels:{whatsapp:{enabled:true,accounts:{default:{authDir:'/tmp/synthetic-auth'}},sendReadReceipts:false}}});
 const monitor=await import('/candidate/whatsapp/dist/.setup/monitor-B5qdng3U.mjs');
 let sleeps=0,listenerCloses=0;const states=[];
 const tuning={accountId:'default',reconnect:{maxAttempts:3},socketTiming:{connectTimeoutMs:25},
  sleep:async()=>{sleeps++;throw new Error('Unapproved retry wait');},statusSink:s=>states.push(s)};
 const close=Promise.withResolvers();
 const listenerFactory=async()=>{setImmediate(()=>close.resolve({status:428,isLoggedOut:false,error:orig}));return{close:async()=>{listenerCloses++;},onClose:close.promise};};
 // Keep the process alive for the native unref'd local connection timer.
 const keeper=setInterval(()=>{},1000);
 let error;try{await monitor.t(false,listenerFactory,true,async()=>{}, {log(){},error(){},exit(){throw new Error('unexpected exit')}},abort.signal,tuning);}catch(e){error=e;}finally{clearInterval(keeper);}
 assert.equal(sleeps,0);assert.equal(constructors,1);
 assert.equal(liveLookups,1);assert.equal(fallbackLookups,scenario==='monitor-428'?1:0);
 assert.deepEqual(options.version,[2,3000,scenario==='monitor-428'?1:2]);
 if(scenario==='monitor-untyped')assert.equal(error,unknown);else assert.equal(error,undefined);
 await logger.n();const rows=records(),final=states.at(-1);
 assert.equal(rows.filter(r=>r.event==='setup-entered').length,1);
 assert(!rows.some(r=>r.event.startsWith('retry-')));
 assert.equal(rows.at(-1).event,'summary');assert.equal(final.terminalDisconnect,true);
 assert.equal(final.lifecycle,'blocked');assert.equal(final.healthState,'stopped');assert.equal(final.connected,false);assert.equal(final.running,false);
 if(scenario==='monitor-408')assert(rows.some(r=>r.event==='failure'&&r.stage==='wait-open'&&r.error?.status===408));
 if(scenario==='monitor-close'){assert(rows.some(r=>r.event==='stage-finished'&&r.stage==='ready'));assert.equal(listenerCloses,1);}
 if(sock){assert.equal(sock.ws.isClosed,true);assert(rows.some(r=>r.event==='listeners-removed'));}
 // Execute the installed supervisor's actual scheduling branch with the native
 // emitted status. All external dependencies are inert; scheduling is forbidden.
 const host=fs.readFileSync('/sdk/dist/server-channels-BQ5HaSAC.mjs','utf8');
 const start=host.indexOf('if (manuallyStopped.has(rKey)) {',host.indexOf('const trackedPromise ='));
 const end=host.indexOf('}).finally(() => {',start);assert(start>0&&end>start);
 let skipped=false;const AsyncFunction=Object.getPrototypeOf(async function(){}).constructor;
 await new AsyncFunction('manuallyStopped','rKey','clearRecoveryState','getRuntime','channelId','id','restarts','setRestartState','log','recoveryStopTimedOut','store','opts','isCurrentTask',host.slice(start,end))(
  new Set(),'synthetic',()=>{},()=>final,'whatsapp','default',new Map(),v=>assert.equal(v,false),{info:m=>{assert(m.includes('auto-restart skipped, terminal disconnect'));skipped=true;}},new Set(),{stops:new Set()},{isClosing:()=>false},()=>true);
 assert.equal(skipped,true);
 console.log(JSON.stringify({probe:'PASS',scenario,constructors,retryWaits:sleeps,supervisorRestartSkipped:skipped,terminalDisconnect:final.terminalDisconnect,listenerCloses,records:rows}));
}else if(scenario==='cancel'||scenario==='cancel-late'||scenario==='preconstructor'){
 const d=diag();if(scenario==='cancel')abort.abort();if(scenario==='cancel-late')globalThis.__diagnosticVersion=()=>abort.abort();
 const opts={authDir:'/tmp/synthetic-auth',bensonDiagnostic:d,bensonDiagnosticAbortSignal:abort.signal};
 if(scenario==='preconstructor')opts.beforeCredentialPersistence=async()=>{throw orig;};
 await assert.rejects(()=>native.r(false,false,opts));d.summary();await logger.n();assert.equal(constructors,0);assert.equal(records().at(-1).constructorEntered,0);
 console.log(JSON.stringify({probe:'PASS',scenario,constructors,records:records()}));
}else if(scenario==='privacy'){
 let getterCalls=0;const hostile={};Object.defineProperty(hostile,'stack',{get(){getterCalls++;throw new Error(secret)}});Object.defineProperty(hostile,'message',{get(){getterCalls++;return secret;}});
 const cycle=new Error(secret);cycle.cause=cycle;
 const errors=[orig,hostile,cycle,new AggregateError([orig,cycle,orig],secret),Object.assign(new Error(secret),{name:secret,stack:secret.repeat(10000),cause:new Error(secret)})];
 for(const e of errors){const projected=native.bensonDiagnosticError(e);assert(!JSON.stringify(projected).includes(secret));}
 assert.equal(getterCalls,0);assert.equal(native.bensonDiagnosticError(orig).frames.length,1);
 const d=diag();await native.r(false,false,{authDir:'/tmp/synthetic-auth',bensonDiagnostic:d,onQr(){throw orig;}});
 sock.ev.emit('connection.update',{qr:secret});sock.ws.emit('error',orig);
 for(let i=0;i<70;i++)diag().failure(cycle);
 d.summary();await logger.n();const rows=records();assert(rows.length<=64);assert(rows.some(r=>r.event==='overflow'));assert.equal(rows.at(-1).captureComplete,false);
 for(const row of rows)assert(Buffer.byteLength(JSON.stringify(row))<=2048);
 const all=fs.readFileSync(logpath,'utf8');assert(!all.includes(secret));assert(all.includes('connection.update handler error'));assert(all.includes('WebSocket error'));
 console.log(JSON.stringify({probe:'PASS',scenario,getterCalls,records:rows}));
}else if(scenario.startsWith('baileys')){
 const d=diag(), actual=await native.r(false,false,{authDir:'/tmp/synthetic-auth',bensonDiagnostic:d});
 const closed=new Promise(resolve=>actual.ev.on('connection.update',u=>{if(u.connection==='close')resolve(u);}));
 if(scenario==='baileys-wire-close'){const wire=globalThis.__diagnosticWire.instance;wire.readyState=3;wire.emit('close',1006,Buffer.from(secret));}
 else if(scenario==='baileys-stream')actual.ws.emit('CB:xmlstreamend',{secret});
 else {actual.ws.emit('error',orig);}
 await closed;native.bensonDiagnosticSocketCleanup(actual);d.summary();await logger.n();
 const rows=records();assert.equal(globalThis.__diagnosticWire.constructions,1);assert.equal(globalThis.__diagnosticWire.closes,scenario==='baileys-wire-close'?0:1);
 assert.equal(rows.find(r=>r.event==='connection-close').closeMetadata,scenario==='baileys-wire-close'?undefined:'UNAVAILABLE');
 if(scenario==='baileys-stream')assert(rows.some(r=>r.event==='stream-end'));
 if(scenario==='baileys-wire-close'){assert.equal(rows.find(r=>r.event==='transport-close').closeCode,1006);}else assert(!rows.some(r=>r.event==='transport-close'));assert(!JSON.stringify(rows).includes(secret));
 console.log(JSON.stringify({probe:'PASS',scenario,wire:{constructions:globalThis.__diagnosticWire.constructions,closes:globalThis.__diagnosticWire.closes},records:rows}));
}else if(scenario==='factory'){
 const d=diag(); await native.r(false,false,{authDir:'/tmp/synthetic-auth',bensonDiagnostic:d});
 sock.ws.emit('error',orig);sock.ws.emit('CB:xmlstreamend',{secret});sock.ws.emit('close',1006,Buffer.from(secret));
 sock.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:orig},secret});
 await assert.rejects(()=>native.r(false,false,{authDir:'/tmp/synthetic-auth'}),{code:'DIAGNOSTIC_SOCKET_BUDGET_EXHAUSTED'});
 native.bensonDiagnosticSocketCleanup(sock);d.summary();await logger.n();assert.equal(constructors,1);
 assert.equal(sock.ws.listenerCount('CB:xmlstreamend'),0);
 assert(!JSON.stringify(records()).includes(secret));
 console.log(JSON.stringify({probe:'PASS',scenario,constructors,records:records()}));
}else if(scenario==='sync'){
 const d=diag();await assert.rejects(()=>native.r(false,false,{authDir:'/tmp/synthetic-auth',bensonDiagnostic:d}),e=>e===orig);d.summary();await logger.n();
 const rows=records();assert.equal(rows.find(r=>r.event==='failure').transportCreation,'UNKNOWN');assert.equal(rows.at(-1).constructorReturned,0);
 console.log(JSON.stringify({probe:'PASS',scenario,constructors,records:rows}));
}else if(scenario.startsWith('controller')){
 runtime.a({channel:{}});
 const c=new controllerModule.r({accountId:'default',authDir:'/tmp/synthetic-auth',keepAlive:false,verbose:false,heartbeatSeconds:60,transportTimeoutMs:60000,messageTimeoutMs:60000,watchdogCheckMs:60000,reconnectPolicy:{initialDelayMs:0,maxDelayMs:0,factor:1,jitter:0,maxAttempts:3},socketTiming:{connectTimeoutMs:30},abortSignal:abort.signal});
 const d=diag();
 const pending=c.openConnection({connectionId:randomUUID(),bensonDiagnostic:d,createListener:async()=>({close:async()=>{},onClose:new Promise(()=>{})})});
 await made.promise;
 if(scenario==='controller-health'){
  await pending;assert.equal(c.getCurrentSock(),sock);c.reconnectAttempts=2;const previousNow=Date.now;
  try{Date.now=()=>c.current.startedAt+61000;assert.equal(c.resolveCloseDecision({status:428}).reconnectAttempts,1);}finally{Date.now=previousNow;}
  const before=constructors;await c.waitBeforeRetry(0);assert.equal(constructors,before);
  await c.closeCurrentConnection();
  await assert.rejects(()=>c.openConnection({connectionId:randomUUID(),bensonDiagnostic:diag(),createListener:async()=>({})}),{code:'DIAGNOSTIC_SOCKET_BUDGET_EXHAUSTED'});
  await c.shutdown();
  const replacement=new controllerModule.r({...c.params,authDir:'/tmp/synthetic-auth'});
  await assert.rejects(()=>replacement.openConnection({connectionId:randomUUID(),bensonDiagnostic:diag(),createListener:async()=>({})}),{code:'DIAGNOSTIC_SOCKET_BUDGET_EXHAUSTED'});
  await replacement.shutdown();d.summary();await logger.n();assert.equal(constructors,1);assert(records().some(r=>r.stage==='inbox-attach'));assert(records().some(r=>r.stage==='ready'));
  console.log(JSON.stringify({probe:'PASS',scenario,constructors,records:records()}));process.exit(0);
 }
 if(scenario==='controller-428') { closeFailure=true;setImmediate(()=>sock.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:orig}})); }
 const hold=setTimeout(()=>{},300);
 let error; try{await pending;}catch(e){error=e;}finally{clearTimeout(hold);}
 assert(error);
 if(scenario==='controller-428'){ assert(error instanceof AggregateError);assert.equal(error.errors[0],orig); }
 closeFailure=false; await c.shutdown(); d.summary();await logger.n();
 const rows=records(),failure=rows.find(r=>r.event==='failure');assert.equal(failure.stage,'wait-open');assert.equal(failure.error.status,scenario==='controller-428'?428:408);
 if(scenario==='controller-428')assert(failure.sequence<rows.find(r=>r.event==='cleanup-failure').sequence);
 assert(!JSON.stringify(rows).includes(secret));console.log(JSON.stringify({probe:'PASS',scenario,constructors,records:rows}));
}else{throw new Error('Unknown scenario');}

`;
const connectionTopologySource = `import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import {setRuntimeConfigSnapshot} from '/sdk/dist/plugin-sdk/runtime-config-snapshot.js';
import { registerHooks } from 'node:module';
import {r as loadGatewayPlugins} from '/sdk/dist/server-plugins-CYghP9ao.mjs';
import {o as metadata} from '/sdk/dist/plugin-metadata-snapshot-BBKj8yr8.mjs';
import {n as activate} from '/sdk/dist/loader-shared-CtHqSd7V.mjs';
import {i as loadContext} from '/sdk/dist/load-context-Ca_v6V2m.mjs';
import {n as loadAgent} from '/sdk/dist/runtime-plugins-C5G26WGG.mjs';
import { n as getInstance } from '/sdk/dist/plugin-instance-scope-BoTOTPL4.mjs';
let constructors=0;
const events=[];
globalThis.__bensonTopologyConstruct=()=>{constructors++; abort?.abort(); throw Object.assign(new Error('synthetic constructor rejection'),{output:{statusCode:428}});};
registerHooks({load(url,ctx,next){
 if(new URL(url).pathname.endsWith('/session.runtime-B9asd-5r.mjs')) return {format:'module',shortCircuit:true,source:
 'export const a=(...args)=>globalThis.__bensonTopologyConstruct(...args); export const s=async()=>({state:{creds:{},keys:{get:async()=>({}),set:async()=>{}}}}); export const fetchLatestWaWebVersion=async()=>({isLatest:true,version:[2,3000,2]}); export const r=async()=>({version:[2,3000,1]}); export const i=keys=>keys; export const n=()=>({}); export const t=JSON; export const o={};'};
 return next(url,ctx);
}});
const cfg={plugins:{allow:['whatsapp'],load:{paths:['/candidate/whatsapp']},entries:{whatsapp:{enabled:true}},slots:{memory:'none'}},channels:{whatsapp:{enabled:true,dmPolicy:'allowlist',allowFrom:['+15550000001'],accounts:{default:{authDir:'/tmp/synthetic-auth'}},sendReadReceipts:false}}};
writeFileSync('/tmp/config.json',JSON.stringify(cfg));
setRuntimeConfigSnapshot(cfg);
const meta=metadata({config:cfg,env:process.env,workspaceDir:'/tmp/main'});
const stableContext={};
const loaded=await loadGatewayPlugins({cfg,env:process.env,workspaceDir:'/tmp/main',pluginIds:['whatsapp'],pluginMetadataSnapshot:meta,baseMethods:[],resolveGatewayContext:()=>stableContext,channelPluginLoadIntent:'full'});
const registry=loaded.pluginRegistry;
activate(registry,'isolated-native-topology','gateway-bindable','/tmp/main');
assert.equal(registry.plugins.filter(p=>p.id==='whatsapp').length,1);
const record=registry.plugins.find(p=>p.id==='whatsapp');
assert.equal(record.status,'loaded');
const instance=getInstance(record); assert(instance);
const registration=registry.channels.find(p=>p.plugin.id==='whatsapp'); assert(registration);
const path='/candidate/whatsapp/dist/.setup/socket-close-BvdLXlbQ.mjs';
const first=instance.loadModule(path); assert.equal(instance.loadModule(path),first);
let abort;
for(let attempt=1;attempt<=2;attempt++){
 abort=new AbortController();
 const seen=[];
 const p=registration.plugin.gateway.startAccount({cfg,account:registration.plugin.config.resolveAccount(cfg,'default'),accountId:'default',abortSignal:abort.signal,
 runtime:{log(){},error(e){events.push({runtimeError:String(e)});},exit(){throw new Error('unexpected exit');}},getStatus:()=>({accountId:'default'}),setStatus:s=>seen.push({connected:s.connected,running:s.running}),log:{info(){},debug(){},warn(){},error(){}}});
 const timer=setTimeout(()=>abort.abort(),3000);
 try{await p;events.push({attempt,outcome:'settled',constructors});}catch(e){events.push({attempt,outcome:e.code??e.name,message:e.message,constructors});}finally{clearTimeout(timer);abort.abort();}
}
const second=instance.loadModule(path); assert.equal(first,second);
if(constructors!==1){console.log(JSON.stringify({probe:'FAIL',constructors,events}));process.exit(1);}
const prepared=[];
for(const workspaceDir of ['/tmp/main','/tmp/jessica']){
 const view=loadAgent({config:cfg,workspaceDir,env:process.env,allowGatewaySubagentBinding:true,purpose:'tools'});
 const channel=view.channels.find(p=>p.plugin.id==='whatsapp'); assert(channel);
 prepared.push({registrationConfigMatches:loadContext(view)?.registrationConfigKey===loadContext(registry)?.registrationConfigKey,environmentIdentity:loadContext(view)?.env===process.env,sameRecord:view.plugins.find(p=>p.id==='whatsapp')===record,sameInstance:getInstance(view.plugins.find(p=>p.id==='whatsapp'))===instance,sameChannel:channel===registration,workspace:workspaceDir,borrowedRuntimeRecord:channel.borrowedRuntimeRecord===record,channels:view.channels.length,records:view.plugins.filter(p=>p.id==='whatsapp').length});
}
abort=new AbortController();
let finalCode;
try{await registration.plugin.gateway.startAccount({cfg,account:registration.plugin.config.resolveAccount(cfg,'default'),accountId:'default',abortSignal:abort.signal,runtime:{log(){},error(){},exit(){throw new Error('unexpected exit');}},getStatus:()=>({accountId:'default'}),setStatus(){},log:{info(){},debug(){},warn(){},error(){}}});}catch(e){finalCode=e.code;}
assert.equal(finalCode,'DIAGNOSTIC_SOCKET_BUDGET_EXHAUSTED'); assert.equal(constructors,1);
loaded.retireGatewayRuntimeBindings();
console.log(JSON.stringify({probe:'PASS',kind:'native-gateway-load-and-prepared-registry',records:registry.plugins.map(p=>({id:p.id,status:p.status,origin:p.origin})),channels:registry.channels.length,prepared,rootDeniedAfterAgentPreparation:finalCode,sameFactory:true,constructorEntries:constructors,events,limits:'One runtime record, synthetic lower factory rejection; no Gateway, external network or real auth. Prepared registry adoption tested separately; no external admin or config reload exercised.'}));
process.exit(0);
`;
function connectionDiagnosticWorker() {
  isolated();
  const saveStageOnly = process.env.BENSON_NATIVE_SAVE_STAGE_ONLY === '1';
  const noRetryOnly = process.env.BENSON_NATIVE_NO_RETRY_ONLY === '1';
  const cases = noRetryOnly ? ['monitor-408', 'monitor-close', 'monitor-428', 'monitor-untyped'] : saveStageOnly ? ['queue-current', 'queue-backup', 'queue-logging-failure'] : ['factory', 'controller-428', 'controller-408', 'controller-health', 'sync', 'preconstructor',
    'cancel', 'cancel-late', 'monitor-408', 'monitor-close', 'monitor-428', 'monitor-untyped',
    'baileys-stream', 'baileys-error', 'baileys-wire-close', 'privacy', 'logging-failure'];
  writeFileSync('/tmp/diagnostic-driver.mjs', connectionDiagnosticSource);
  writeFileSync('/tmp/runtime-topology-probe.mjs', connectionTopologySource);
  const reports: unknown[] = [];
  for (const scenario of cases) {
    const output = execFileSync(process.execPath, ['/tmp/diagnostic-driver.mjs', scenario], {
      encoding: 'utf8', timeout: 20_000, maxBuffer: 512 * 1024 });
    // Native informational console output may precede the driver's final report.
    const lines = output.trim().split('\n');
    const report: unknown = JSON.parse(lines.at(-1)!);
    assert(plain(report)); assert.equal(report.probe, 'PASS');
    assert.equal(report.scenario, scenario); reports.push(report);
  }
  if (saveStageOnly || noRetryOnly) {
    console.log(JSON.stringify({ probe: 'PASS', diagnosticOnly: true, saveStageOnly, noRetryOnly, cases: reports,
      limits: 'Synthetic queue gates and inert JSON in disposable namespaces; no host credentials, Gateway, socket network or G2 acceptance.' }));
    return;
  }
  const topology: unknown = JSON.parse(execFileSync(process.execPath, ['/tmp/runtime-topology-probe.mjs'], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 512 * 1024 }).trim());
  assert(plain(topology)); assert.equal(topology.probe, 'PASS');
  assert.equal(topology.constructorEntries, 1);
  console.log(JSON.stringify({ probe: 'PASS', diagnosticOnly: true, cases: reports, topology,
    limits: 'Source/isolated evidence only. Module cap is not a cross-process guarantee; Restart=always remains a live qualification blocker.' }));
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--worker') {
  if (process.env.BENSON_NATIVE_CONNECTION_DIAGNOSTIC_ONLY === '1') connectionDiagnosticWorker();
  else void worker('whatsapp-response-delivery').catch(error => { console.error(error); process.exitCode = 1; });
}
