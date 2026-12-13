import { getPluginRuntimeGatewayRequestScope } from 'openclaw/plugin-sdk/plugin-runtime';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { definePluginEntry, type OpenClawPluginToolContext } from 'openclaw/plugin-sdk/plugin-entry';
import { jsonResult } from 'openclaw/plugin-sdk/tool-results';
import { PublicSchemas, parseRequest, type ToolName } from '../../../../../agents/reminder-service/lib/schemas.js';
import { assertInvocationCurrent } from '../../../benson-routing/core/invocation.js';
import { currentNativeTurn } from '../../../benson-routing/adapters/openclaw/response.js';
import type { NativeOriginalUserTurns } from '../../../benson-routing/adapters/openclaw/conversation.js';
import { createOpenClawDomainRunCollector, observeOpenClawToolExecution } from '../../../benson-routing/adapters/openclaw/tool-execution-evidence.js';
import { readToolExecutionEvidence } from '../../../benson-routing/core/tool-execution-evidence.js';
import { fail, synchronous } from '../../../benson-routing/core/value.js';
import { loadCanonicalIdentityContract } from './identity.js';
import { createReminderTransaction } from './runner.js';
import { createReminderTaskToolFactory, createReminderToolFactory } from './tool.js';
import { collectReminderRunEffects, reminderCreateFacts, runReminderNativeTask } from './completion.js';

export default definePluginEntry({
  id: 'benson-reminder-tool', name: 'Benson Reminder Tool',
  description: 'Existing Reminder transactions and native Task entry with controlled Completion.',
  register(api) {
    const full = api.registrationMode === 'full';
    // OpenClaw 2026.10.10 selects distinct module captures for Main, child
    // hooks and tool factories. Bind only the admitted session for its lifetime.
    type Scope = ReturnType<ReturnType<typeof createOpenClawDomainRunCollector>['begin']>;
    type Binding = Scope['hooks'] & {
      create(name: ToolName, context: OpenClawPluginToolContext<2>): ReturnType<ReturnType<typeof createReminderToolFactory>>;
    };
    const slot = (session: string) => 'benson.reminder-task.v1.' + session;
    const lookup = (ctx: { agentId?: string; sessionKey?: string }): Binding | undefined => {
      if (ctx.agentId !== 'reminder-service' || !ctx.sessionKey?.startsWith('agent:reminder-service:subagent:')) return;
      return Object.getOwnPropertyDescriptor(globalThis, slot(ctx.sessionKey))?.get?.() as Binding | undefined;
    };
    if (api.registrationMode === 'discovery') {
      // Forward actual native observations. Only full activation owns scopes.
      api.on('before_tool_call', (event, ctx) => lookup(ctx)?.before_tool_call(event, ctx));
      api.on('after_tool_call', (event, ctx) => lookup(ctx)?.after_tool_call(event, ctx));
      api.on('agent_end', (event, ctx) => lookup(ctx)?.agent_end(event, ctx));
      return;
    }
    if (!full && api.registrationMode !== 'tool-discovery') return;
    // Retain the selected resource roots before native capture rebinds the
    // plugin record. Path resolution performs no resource or backend access.
    const identitiesPath = api.resolvePath('../../../../agents/reminder-service/config/recipients.json');
    const servicePath = api.resolvePath('../../../../agents/reminder-service/tools/reminder-service');
    const receiptManifest = pathToFileURL(api.resolvePath('../../patches/tool-execution-receipts/manifest.json'));
    const tools = Object.keys(PublicSchemas) as ToolName[];
    // Tool discovery advertises capabilities without acquiring Run hooks or
    // lifecycle ownership. Those remain with the existing full activation.
    const collector = full ? createOpenClawDomainRunCollector(api, { agentId: 'reminder-service', tools }) : undefined;
    for (const name of tools) api.registerTool({ contextVersion: 2, create(context) {
      return lookup(context)?.create(name, context) ?? null;
    } }, { name, optional: true });
    api.registerTool({ contextVersion: 2, create(context) {
      if (context.agentId !== 'main') return null;
      // Native capture relocates modules: use the package-root resolver for
      // existing nonsecret resources. The transaction runs only at execution.
      const identities = loadCanonicalIdentityContract(identitiesPath);
      const transaction = createReminderTransaction({ servicePath });
      let originalHistory: NativeOriginalUserTurns | undefined;
      const tool = createReminderTaskToolFactory({ identities, transaction, resultVersion: 3,
        jsonResult(value, callId, assertCompletion) {
          const turn = currentNativeTurn(api, context);
          turn.record(context, callId, value, () => { turn.assertCurrent(); assertCompletion?.(); });
          return jsonResult(value);
        },
        task: {
          source: ctx => currentNativeTurn(api, ctx).source(ctx),
          async history(ctx, callId, task) {
            const turn = currentNativeTurn(api, ctx);
            // Keep the native MessageSid from turn.source. No inferred absence
            // of pending work and no fallback after a failed history read.
            if (task.version === 1) return { status: 'not_acquired' as const, assertRetainedCurrent: turn.assertCurrent };
            try {
              originalHistory = await turn.originalUserTurns(ctx);
              return await originalHistory.acquireTaskResults(callId);
            } catch (error) {
              if (!(error instanceof TypeError) || !['native_original_history_resource_bounds_unavailable',
                'native_original_context_unavailable'].includes(error.message)) throw error;
              turn.assertCurrent();
              return 'unavailable';
            }
          },
          async originalUserTurns() {
            const history = originalHistory;
            if (!history) fail('reminder_original_context_unavailable');
            history.assertCurrent();
            return { turns: history.turns.map(turn => ({ text: turn.text })), assertCurrent: history.assertCurrent };
          },
          async run(request, work) {
            if (!collector) fail('reminder_native_scope_unavailable');
            assertInvocationCurrent(work.deps.authority);
            const turn = currentNativeTurn(api, context), caller = turn.caller(context, work.callId);
            if (typeof turn.recordUnverified !== 'function') fail('reminder_failure_reporting_unavailable');
            const originals = originalHistory;
            if (request.version === 2 && !originals) fail('reminder_original_context_unavailable');
            const retainedCurrent = () => { turn.assertCurrent(); originals?.assertCurrent(); };
            const allowed = request.version === 1
              ? tools.filter(name => name === 'benson_reminder_create' || name === 'benson_reminder_create_plan') : tools;
            const sessionKey = `agent:reminder-service:subagent:${randomUUID()}`;
            const scope = collector.begin(sessionKey, retainedCurrent);
            let release: (() => void) | undefined;
            let provider: Awaited<ReturnType<typeof observeOpenClawToolExecution>> | undefined;
            try {
              try { provider = await observeOpenClawToolExecution(sessionKey, retainedCurrent, receiptManifest); }
              catch (error) {
                // Only this pre-launch refusal proves no Run. Never downgrade
                // a Run, receipt settlement or transaction error to no effects.
                if (!(error instanceof TypeError) || error.message !== 'native_receipt_source_drift') throw error;
                scope.discard();
                return 'launch_unavailable';
              }
              assertInvocationCurrent(work.deps.authority); retainedCurrent();
              // A session key alone conveys no authority. The host supplies
              // plugin identity and selected source on every hook and tool.
              const key = slot(sessionKey);
              const lifecycle = api.lifecycle.signal!;
              const signal = AbortSignal.any([work.deps.authority.signal, lifecycle]);
              let launchedRun: string | undefined;
              const check = () => {
                const owner = getPluginRuntimeGatewayRequestScope();
                if (!api.id || !api.source || owner?.pluginId !== api.id || owner.pluginSource !== api.source ||
                  Object.getOwnPropertyDescriptor(globalThis, key)?.get !== read) fail('reminder_native_scope_unavailable');
                assertInvocationCurrent(work.deps.authority); scope.assertExecuting();
              };
              const read = (): Binding => { check(); return binding; };
              const create: Binding['create'] = (name, child) => {
                if (child.agentId !== 'reminder-service' || child.sessionKey !== sessionKey || !allowed.includes(name)) return null;
                check();
                const raw = createReminderToolFactory({ name, current: work.source,
                  source: { ...work.deps, authority: { signal: lifecycle, assertCurrent: retainedCurrent } },
                  jsonResult(value, verify, callId) {
                    scope.record(child, callId, name, value, verify);
                    if (request.version !== 1) return jsonResult(value);
                    const facts = reminderCreateFacts(name, value, callId, work.callId);
                    return { ...jsonResult({ facts }), details: value };
                  },
                })({ ...child, assertInvocationCurrent() {
                  synchronous(child.assertInvocationCurrent(), 'reminder_tool_authority_must_be_synchronous'); check();
                } });
                if (!raw || Array.isArray(raw)) return null;
                return { ...raw, async execute(callId, args, signal, update) {
                  check(); scope.claimToolCall(launchedRun, child, callId, name);
                  return raw.execute(callId, args, signal, update);
                } };
              };
              const binding: Binding = Object.freeze({
                create,
                before_tool_call: (event, ctx) => { check(); if (ctx.sessionKey === sessionKey) return scope.hooks.before_tool_call(event, ctx); },
                after_tool_call: (event, ctx) => { check(); if (ctx.sessionKey === sessionKey) return scope.hooks.after_tool_call(event, ctx); },
                agent_end: (event, ctx) => { check(); if (ctx.sessionKey === sessionKey) return scope.hooks.agent_end(event, ctx); },
              } satisfies Binding);
              if (Object.hasOwn(globalThis, key)) fail('reminder_native_scope_unavailable');
              Object.defineProperty(globalThis, key, { configurable: true, get: read });
              release = () => {
                signal.removeEventListener('abort', release!);
                if (Object.getOwnPropertyDescriptor(globalThis, key)?.get === read) Reflect.deleteProperty(globalThis, key);
              };
              signal.addEventListener('abort', release, { once: true });
              check();
              const evidence = provider;
              const settled = await runReminderNativeTask(request, work, { runtime: api.runtime.subagent,
                lifecycle, onLaunch(runId) { launchedRun = runId; },
                sessionKey, caller, toolsAlsoAllow: allowed, executionEvidence: evidence, resultVersion: 3,
                // Original text remains quoted data. Native agent guidance and
                // deterministic domain checks retain all execution authority.
                message: JSON.stringify({ request: request.request, contextId: work.source.context.conversation.conversationRef,
                  currentEvidenceId: work.source.context.current.entryId,
                  requesterId: work.deps.route.requesterId,
                  sourceConversation: { type: work.deps.route.sourceType, id: work.deps.route.sourceId },
                  pendingBinding: { requesterId: work.source.context.conversation.requesterId,
                    conversationId: work.source.context.conversation.conversationRef },
                  now: (work.deps.clock?.() ?? new Date()).toISOString(),
                  pendingContext: work.pending?.selected?.pending ?? null,
                  history: originals ? { status: 'acquired' } : work.source.context.history,
                  originalUserTurns: work.pending?.selected ? (originals ?? fail('reminder_original_context_unavailable')).turns.map(item => ({ text: item.text }))
                    : [{ text: work.source.context.current.text }] }),
                observe(runId) {
                  const identity = evidence.inspectIdentity(runId), native = evidence.evidence(runId);
                  const observed = scope.complete(identity, native), selected = observed.observations.at(-1);
                  if (!selected) return { noTools: true as const, terminal: observed.terminal, custody: observed.custody };
                  const coverage = readToolExecutionEvidence(native, identity), receipt = coverage.receipts.at(-1);
                  if (!receipt || receipt.callId !== selected.tool.callId) fail('reminder_native_receipt_missing');
                  const operation = parseRequest(selected.tool.name as ToolName, receipt.executionArgs).operation;
                  return { ...selected, preceding: observed.observations.slice(0, -1), terminal: observed.terminal,
                    custody: observed.custody, validateTool: observed.validateTool, operation,
                    ...collectReminderRunEffects(observed.observations.map(item => item.tool), work.callId) };
                } });
              scope.release(); evidence.close(); return settled;
            } catch (error) {
              scope.discard(); provider?.dispose();
              turn.recordUnverified(context, work.callId, 'reminder_task');
              throw error;
            }
            finally { release?.(); }
          },
        },
      })(context);
      if (!tool || Array.isArray(tool)) return null;
      return { ...tool, async execute(callId, request, signal, onUpdate) {
        // Fence the deterministic zero-Run list path before transaction access,
        // as well as the agentic path's later original-source checks.
        currentNativeTurn(api, context).caller(context, callId);
        return tool.execute(callId, request, signal, onUpdate);
      } };
    } }, { name: 'reminder_task', optional: true });
  },
});
