import { readFileSync } from 'node:fs';
import { decode, freeze } from '../../../benson-routing/core/value.js';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { buildJsonPluginConfigSchema, definePluginEntry, type OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import { normalizePluginsConfig, resolveEffectiveEnableState } from 'openclaw/plugin-sdk/plugin-config-runtime';
import manifest from '../openclaw.plugin.json' with { type: 'json' };
import { resolveAgentConfig, resolveAgentDir, resolveAgentWorkspaceDir, resolveDefaultModelForAgent } from 'openclaw/plugin-sdk/agent-runtime';
import { jsonResult } from 'openclaw/plugin-sdk/tool-results';
import { createJessicaReader } from '../../../../../agents/jessica-vacuum/lib/read-service.js';
import { createHaReader, createHaTransport } from '../../../../../agents/jessica-vacuum/lib/adapters/ha-transport.js';
import { authorize, authorizeSubject, loadPolicy } from '../../../../../agents/jessica-vacuum/lib/policy.js';
import { resolveTrustedIdentity } from '../../../../../agents/jessica-vacuum/lib/identity.js';
import { IdentitySchema, parseReadRequest } from '../../../../../agents/jessica-vacuum/lib/schemas.js';
import { matchesJessicaRequest, ResultSchema } from '../../../../../agents/jessica-vacuum/lib/results.js';
import { createJessicaExecutor } from '../../../../../agents/jessica-vacuum/lib/executor.js';
import { CLEAN_START_WINDOW_MS } from '../../../../../agents/jessica-vacuum/lib/verification.js';
import { createJessicaCompositeSource } from '../../../../../agents/jessica-vacuum/lib/ha-read.js';
import { createHaDevice, restoreProfile } from '../../../../../agents/jessica-vacuum/lib/adapters/ha-device.js';
import { loadRegistry } from '../../../../../agents/jessica-vacuum/lib/registry.js';
import { createOperationState } from '../../../../../agents/jessica-vacuum/lib/operation-state.js';
import { createJessicaWarningEventEntry, createJessicaFaultEventEntry, createJessicaCompletionEventEntry } from '../../../../../agents/jessica-vacuum/lib/task.js';
import { createNativeJessicaState } from './state.js';
import { eventContext, knownEventAuthority, type DomainEvents } from '../../../benson-routing/src/index.js';
import type { createHaEventHostBinding } from '../../../benson-routing/adapters/openclaw/ha-event-host.js';
import { HA_DREAME_TASK_EVENT, type HaEventOptions } from '../../../benson-routing/adapters/openclaw/ha-event-service.js';
import { createNotificationDelivery, loadNotificationSender } from '../../../benson-routing/adapters/openclaw/completion-notification.js';
import { renderDeliverySummary } from '../../../../../agents/jessica-vacuum/lib/presentation.js';
import { currentNativeTurn, type PrivateDisclosure } from '../../../benson-routing/adapters/openclaw/response.js';
import { createOpenClawDomainRunCollector, observeOpenClawToolExecution } from '../../../benson-routing/adapters/openclaw/tool-execution-evidence.js';
import { receiptDomainValue } from '../../../benson-routing/core/tool-execution-evidence.js';
import { collectJessicaReasoning, jessicaReasoningFormat } from './completion.js';
import { loadCanonicalIdentityContract } from '../../benson-reminder-tool/src/identity.js';
import { captureJessicaRequesterDelegation, createJessicaTaskToolFactory, createJessicaReadToolFactory, resolveJessicaRequesterDelegation } from './tool.js';

type HaHost = Parameters<typeof createHaEventHostBinding>[0];
type GrantTerms = Pick<HaHost['grant'], 'authorityRef' | 'authorityRevision' | 'expiresAt'>;
type SubjectTerms = { subject: string; notify: GrantTerms; reconcile?: GrantTerms };
type CompletionAuthority = SubjectTerms & { sourceRef: string; family?: Array<Required<SubjectTerms>> };
const configSchema = buildJsonPluginConfigSchema(manifest.configSchema);
function completionAuthority(config: unknown): CompletionAuthority | undefined {
  const parsed = configSchema.safeParse!(config === undefined ? {} : config);
  if (!parsed.success) throw new Error('jessica_plugin_config_invalid');
  return (parsed.data as { completionAuthority?: CompletionAuthority }).completionAuthority;
}

type JessicaHost = {
  observeExecution?: typeof observeOpenClawToolExecution;
  deviceFor?: (scope: Parameters<typeof createHaDevice>[1]) => ReturnType<typeof createHaDevice>;
  completionIO?: Pick<HaHost, 'loadSocket' | 'readCredential'> & {
    transport?: ReturnType<typeof createHaTransport>;
    observe?: HaEventOptions['observe'];
  };
};

export function createJessicaToolEntry({ deviceFor = scope => createHaDevice(createHaTransport(), scope), observeExecution = observeOpenClawToolExecution,
  completionIO }: JessicaHost = {}) {
  function register(api: OpenClawPluginApi) {
    if (api.registrationMode !== 'full' && api.registrationMode !== 'tool-discovery') return;
    // Resolve against the selected package while registration owns that root;
    // native loading may later rebind its record to a captured module root.
    const identitiesPath = api.resolvePath('../../../../agents/reminder-service/config/recipients.json');
    const policyPath = api.resolvePath('../../../../agents/jessica-vacuum/config/policy.v2.json');
    const registryPath = api.resolvePath('../../../../agents/jessica-vacuum/config/registry.v1.json');
    let startAuthority: Required<Pick<Parameters<typeof createJessicaExecutor>[0], 'assertStartCurrent' | 'assertControlCurrent' | 'hooks'>> | undefined;
    let privateHistory:PrivateDisclosure | undefined;
    const configured = api.registrationMode === 'full' ? completionAuthority(api.pluginConfig) : undefined;
    const routing = (plugins:ReturnType<typeof normalizePluginsConfig>) =>
      resolveEffectiveEnableState({id:'benson-routing',origin:'config',config:plugins}).enabled ?
        knownEventAuthority(plugins.entries['benson-routing']?.config) : undefined;
    const known = api.registrationMode === 'full' ? structuredClone(routing(normalizePluginsConfig(api.config?.plugins))) : undefined;
    if (configured || known) {
      const signal = api.lifecycle.signal;
      if (!signal) throw new Error('jessica_plugin_lifecycle_unavailable');
      const events:DomainEvents = {definitions:[]};
      const policyText = readFileSync(policyPath, 'utf8');
      const policyConfig = loadPolicy(JSON.parse(policyText));
      const registry = loadRegistry(JSON.parse(readFileSync(registryPath, 'utf8')));
      const identities = loadCanonicalIdentityContract(identitiesPath);
      const state = createOperationState(createNativeJessicaState(api.runtime.state, { signal, assertCurrent() { signal.throwIfAborted(); } }));
      const send = createNotificationDelivery({runtime:api.runtime,signal});
      // This subscription owns all original handoffs. A null receipt is still
      // provisional while its owner can archive a provider result.
      let sending = 0, started = 0;
      const deliver:typeof send = async (...args) => {
        sending++; started++;
        try { return await send(...args); }
        finally { sending--; }
      };
      let assertDeviceGrant:(()=>void) | undefined, assertOperationGrant:((recipient:string)=>void) | undefined;
      const refs = new Set<string>();
      const currentPlugins = () => {
        signal.throwIfAborted();
        const plugins = normalizePluginsConfig(api.runtime.config.current({clone:true}).plugins);
        if (!resolveEffectiveEnableState({id:manifest.id,origin:'config',config:plugins}).enabled ||
            !resolveEffectiveEnableState({id:'benson-routing',origin:'config',config:plugins}).enabled)
          throw new Error('jessica_event_domain_disabled');
        return plugins;
      };
      if (known) {
        const {faultNotify, ...read} = known;
        const readGrant:HaHost['grant'] = {...read,domain:'jessica-vacuum',sourceType:'ha',scopes:['read'],status:'active',
          cancelled:false,replayState:'fresh',commitment:'uncommitted'};
        const assertRead = () => {
          const live = routing(currentPlugins());
          if (!live || Date.now() >= read.expiresAt || live.subject !== read.subject || live.sourceRef !== read.sourceRef ||
              live.authorityRef !== read.authorityRef || live.authorityRevision !== read.authorityRevision || live.expiresAt !== read.expiresAt ||
              !isDeepStrictEqual(registry,loadRegistry(JSON.parse(readFileSync(registryPath,'utf8')))))
            throw new Error('jessica_warning_authority_changed');
        };
        refs.add(read.authorityRef);
        const warning = createJessicaWarningEventEntry({registry,now:Date.now,
          readAuthority:input=>({...readGrant,inputId:input.source.inputId})});
        events.definitions.push({grant:readGrant,assertCurrent:assertRead,entry:{domain:'jessica-vacuum',...warning}});
        if (faultNotify) {
          if (refs.has(faultNotify.authorityRef)) throw new Error('jessica_duplicate_grant');
          refs.add(faultNotify.authorityRef);
          const recipient = faultNotify.subject;
          authorizeSubject(policyConfig,recipient,'notify');
          const route = () => {
            const peers = JSON.parse(readFileSync(identitiesPath,'utf8')).recipients as {id:string;to:string}[];
            const target = peers.find(peer=>peer.id===recipient)?.to;
            const roster = loadCanonicalIdentityContract(identitiesPath);
            if (!target || roster.requesterForPrivateRoute(target)!==recipient || roster.accountId !== identities.accountId)
              throw new Error('jessica_fault_recipient_changed');
            return {recipient,accountId:roster.accountId,channel:'whatsapp',target};
          };
          const original = route();
          const grant:HaHost['grant'] = {...readGrant,...faultNotify,scopes:['notify']};
          const assertFault = () => {
            assertRead();
            if (Date.now() >= faultNotify.expiresAt || !isDeepStrictEqual(routing(currentPlugins())?.faultNotify,faultNotify) ||
                !isDeepStrictEqual(original,route()) || readFileSync(policyPath,'utf8') !== policyText)
              throw new Error('jessica_fault_authority_changed');
          };
          assertDeviceGrant = assertFault;
          const fault = createJessicaFaultEventEntry({registry,state,now:Date.now,route:original,
            policyRevision:'policy-'+createHash('sha256').update(JSON.stringify(policyConfig)).digest('hex'),
            deliver,
            readAuthority:input=>({...grant,inputId:input.source.inputId})});
          events.definitions.push({grant,assertCurrent:assertFault,entry:{domain:'jessica-vacuum',...fault}});
        }
      }
      if (configured) {
        const bound = structuredClone(configured);
        const subjects = new Map<string, SubjectTerms>();
        for (const terms of [bound, ...bound.family ?? []]) {
          authorizeSubject(policyConfig, terms.subject, 'notify');
          authorizeSubject(policyConfig, terms.subject, 'control');
          if (subjects.has(terms.subject)) throw new Error('jessica_duplicate_subject');
          for (const grant of [terms.notify, terms.reconcile]) {
            if (!grant) continue;
            if (refs.has(grant.authorityRef)) throw new Error('ha_reconciliation_grant_invalid');
            refs.add(grant.authorityRef);
          }
          subjects.set(terms.subject, terms);
        }
        const assertGrantCurrent: NonNullable<HaHost['assertGrantCurrent']> = scope => {
          const publishedPolicy = readFileSync(policyPath, 'utf8');
          if (publishedPolicy !== policyText && !isDeepStrictEqual(loadPolicy(JSON.parse(publishedPolicy)), policyConfig))
            throw new Error('jessica_completion_policy_changed');
          // Native publication can update an existing config object in place.
          const live = completionAuthority(currentPlugins().entries[manifest.id]?.config);
          if (!live || scope === 'read' || Date.now() >= bound.notify.expiresAt || live.subject !== bound.subject || live.sourceRef !== bound.sourceRef ||
              !isDeepStrictEqual(live.family, bound.family) || !bound[scope] || !isDeepStrictEqual(live[scope], bound[scope])) throw new Error('jessica_completion_authority_changed');
        };
        assertOperationGrant = recipient => {
          assertGrantCurrent('notify');
          const terms = subjects.get(recipient);
          if (!terms || terms.notify.expiresAt <= Date.now()) throw new Error('jessica_subject_grant_missing');
          authorizeSubject(policyConfig,recipient,'control');
        };
        const grant = (scope: 'notify' | 'reconcile', terms: GrantTerms, subject = bound.subject): HaHost['grant'] => ({
          ...terms, sourceType: 'ha', sourceRef: bound.sourceRef, domain: 'jessica-vacuum', subject,
          scopes: [scope], status: 'active', cancelled: false, replayState: 'fresh', commitment: 'uncommitted' });
        const transport = completionIO?.transport ?? createHaTransport();
        const source = createJessicaCompositeSource(registry, [...subjects.keys()], Date.now,
          (entity, authority) => transport.get(`/api/states/${entity}`, authority));
        const notify = grant('notify', bound.notify);
        if (bound.reconcile) {
          const expiresAt = Math.min(bound.notify.expiresAt, bound.reconcile.expiresAt);
          startAuthority = {
            hooks: { afterDispatchMarker: source.dispatch },
            assertControlCurrent: source.assertControlCurrent,
            assertStartCurrent(requester, marked) {
              // The subscribed source rechecks notify. Neither grant may lapse during
              // the launch window. Later delivery and release keep their own fences.
              source.assertStartCurrent(requester, marked);
              assertGrantCurrent('reconcile');
              const terms = subjects.get(requester);
              if (!terms?.reconcile || Math.min(expiresAt, terms.notify.expiresAt, terms.reconcile.expiresAt) <= Date.now() + CLEAN_START_WINDOW_MS) throw new Error('jessica_completion_authority_expiring');
            },
          };
        }
        const entry = createJessicaCompletionEventEntry({ registry, policyConfig, state, now: Date.now,
          readAuthority: input => ({...notify,inputId:input.source.inputId}), readEvidence: source.readEvidence,
          roster: { accountId: identities.accountId, approvedIds: identities.trustedRequesterIds,
            subjectForRoute: route => loadCanonicalIdentityContract(identitiesPath).requesterForPrivateRoute(route) },
          notification: {
            deliver,
            readAdvisory: source.readAdvisory,
            readReadiness: source.readReadiness,
            async restore(binding, updatedAt, assertCurrent, assertMutationCurrent) {
              await restoreProfile(transport, registry, binding.plan, () => source.restorationRevisions(binding, updatedAt), { signal, assertCurrent, assertMutationCurrent,
                capture: sequence => source.restorationFence(binding.owner.operationId, sequence) });
            },
            ...(bound.family ? { requesterGrant(owner: string, scope: 'notify' | 'reconcile', inputId: string) {
              signal.throwIfAborted();
              assertGrantCurrent(scope);
              const terms = subjects.get(owner)?.[scope];
              if (!terms || !bound[scope] || Date.now() >= bound[scope].expiresAt) throw new Error('jessica_subject_grant_missing');
              return { ...grant(scope, terms, owner), inputId };
            } } : {}),
            ...(bound.reconcile ? { readReconciliationAuthority(input) {
              assertGrantCurrent('reconcile');
              return {...grant('reconcile',bound.reconcile!),inputId:input.source.inputId};
            } } : {}),
            assertPolicyCurrent(policy) {
              signal.throwIfAborted();
              const current = loadCanonicalIdentityContract(identitiesPath);
              if (!isDeepStrictEqual(policy, policyConfig) ||
                  !isDeepStrictEqual(registry, loadRegistry(JSON.parse(readFileSync(registryPath, 'utf8')))) ||
                  current.accountId !== identities.accountId || !isDeepStrictEqual(current.trustedRequesterIds, identities.trustedRequesterIds))
                throw new Error('jessica_completion_policy_changed');
            },
          } });
        events.definitions.push({grant:notify,assertCurrent:()=>assertGrantCurrent('notify'),
          entry:{domain:'jessica-vacuum',...entry,composite:true,eventTypes:['state_changed',HA_DREAME_TASK_EVENT],
            entityIds:source.entityIds,prepareRequest:source.prepareRequest}});
        events.observeServiceCall = source.observeServiceCall;
        events.onSubscribed = (abort,guard) => source.onSubscribed(abort,()=>{guard();assertGrantCurrent('notify');});
      }
      privateHistory = async (recipient,target,requestId,authorize) => {
        // The interactive response is a new disclosure. No grant, historical
        // text, device identity or receipt is returned to a model.
        const route = {recipient,target,channel:'whatsapp',accountId:identities.accountId};
        const permitted = (check:()=>void) => { try { check(); return true; } catch { return false; } };
        const operations = !!assertOperationGrant && permitted(()=>assertOperationGrant!(recipient));
        const faults = known?.faultNotify?.subject === recipient && !!assertDeviceGrant && permitted(assertDeviceGrant);
        if (sending || !operations && !faults) return;
        const revision = started;
        const history = await state.deliverySummary(route,operations,faults);
        // An overlapping original send can change a row during the async read.
        if (!history || revision !== started) return;
        const assertCurrent = () => {
          const current = loadCanonicalIdentityContract(identitiesPath);
          if (current.accountId !== route.accountId || current.requesterForPrivateRoute(target) !== recipient)
            throw new Error('jessica_history_recipient_changed');
          authorizeSubject(policyConfig,recipient,'read');
          authorizeSubject(policyConfig,recipient,'notify');
          if (operations) assertOperationGrant!(recipient);
          if (faults) assertDeviceGrant!();
        };
        const notification = freeze({identity:history.identity,route,evidenceRef:requestId,
          policyRevision:'policy-'+createHash('sha256').update(JSON.stringify(policyConfig)).digest('hex'),
          content:renderDeliverySummary(history.summary,new Date())});
        const claim = history.claim(notification);
        await send(notification,
          () => { assertCurrent(); authorize(notification); },claim.commit,claim.archive);
      };
      const key = eventContext(manifest.id), contexts = api.runtime.channel.runtimeContexts;
      if (contexts.get(key) !== undefined) throw new Error('jessica_event_binding_already_owned');
      const lease = contexts.register({...key,context:freeze(events),abortSignal:signal});
      api.lifecycle.onDispose?.(()=>lease.dispose());
    }
    const receiptManifest = pathToFileURL(api.resolvePath('../../patches/tool-execution-receipts/manifest.json'));
    const collector = api.registrationMode === 'full'
      ? createOpenClawDomainRunCollector(api, { agentId: 'jessica-vacuum', tools: ['jessica_read'], terminalSource: 'native-seal',
        readOnly: { name: 'jessica_read', validate(receipt) {
          const request = parseReadRequest(receipt.executionArgs);
          // This guard is also used after dispatch. Collection validates live
          // freshness once. Retained evidence stays bound to the sealed bytes.
          const value = decode(ResultSchema, receiptDomainValue(receipt), 'jessica_native_read_unverified');
          if (!['status','rooms','capabilities','maintenance','statistics'].includes(request.operation) ||
            !matchesJessicaRequest(request, value) || value.pendingContext !== null ||
            (value.error && value.error.sideEffects !== 'none')) throw new Error('jessica_native_read_unverified');
          return value;
        } } }) : undefined;
    // Stock hosts expose no delegatedRequester, so the optional child read
    // remains unavailable there. Observation changes require separate deployment.
    api.registerTool({ contextVersion: 2, create(context) {
      if (context.agentId !== 'jessica-vacuum') return null;
      if (!('delegatedRequester' in context) || context.delegatedRequester === undefined) return null;
      const identities = loadCanonicalIdentityContract(identitiesPath);
      const roster = { accountId: identities.accountId, approvedIds: identities.trustedRequesterIds,
        subjectForRoute: (route: string) => identities.requesterForPrivateRoute(route) };
      const source = resolveJessicaRequesterDelegation(context, roster, message => api.logger?.info(message));
      if (!source) return null;
      const policyConfig: unknown = JSON.parse(readFileSync(policyPath, 'utf8'));
      const registryConfig: unknown = JSON.parse(readFileSync(registryPath, 'utf8'));
      const tool = createJessicaReadToolFactory({ roster, source, policy: loadPolicy(policyConfig), registryConfig,
        read: createJessicaReader({ registryConfig, policyConfig, source: createHaReader(completionIO?.transport ?? createHaTransport()) }),
        jsonResult: value => jsonResult(value) })(context);
      if (!tool || Array.isArray(tool)) return null;
      return tool;
    } }, { name: 'jessica_read', optional: true });
    // Model-callable completion validation and effectful child tools remain unavailable.
    for (const name of ['jessica_execute', 'jessica_validate_completion']) {
      api.registerTool({ contextVersion: 2, create() { return null; } }, { name, optional: true });
    }
    api.registerTool({ contextVersion: 2, create(context) {
      if (context.agentId !== 'main') return null;
      // Scoped native discovery needs the same tool schema. Canonical config
      // reads are deferred to construction; HA credentials/IO remain execute-only.
      const identities = loadCanonicalIdentityContract(identitiesPath);
      const policyConfig: unknown = JSON.parse(readFileSync(policyPath, 'utf8'));
      const registryConfig: unknown = JSON.parse(readFileSync(registryPath, 'utf8'));
      const roster = { accountId: identities.accountId, approvedIds: identities.trustedRequesterIds,
        subjectForRoute: (route: string) => identities.requesterForPrivateRoute(route) };
      const read = createJessicaReader({ registryConfig, policyConfig, source: createHaReader(completionIO?.transport ?? createHaTransport()) });
      // Stock hosts retain the exact deterministic entry. K11 supplies authority,
      // never model arguments; diagnostics grant no authority or completion.
      const task: NonNullable<Parameters<typeof createJessicaTaskToolFactory>[0]['task']> = {
          source() {
            const turn = currentNativeTurn(api, context);
            const { drainSignal } = turn.source(context, { fenceGatewayDrain: true });
            if (!drainSignal) throw new Error('native_gateway_drain_signal_unavailable');
            return { ...turn.currentInput(context), drainSignal };
          },
          async run(request, work) {
            const authority = work.execution.authority;
            authority.assertCurrent();
            const { reasoning } = work;
            if (reasoning.disposition !== 'reasoning-required' ||
              reasoning.admission.callId !== work.callId || reasoning.admission.subject !==
                decode(IdentitySchema, work.execution.identity, 'jessica_task_identity_invalid').senderId ||
              reasoning.admission.domain !== 'jessica-vacuum' || reasoning.effects.status !== 'none' ||
              reasoning.reconciliation.required || work.execution.requestEpoch !== work.source.context.current.entryId ||
              request.request !== work.source.context.current.text) throw new Error('native_domain_collection_unavailable');
            const background = api.lifecycle.runInBackgroundContext;
            const agentId = 'jessica-vacuum', config = api.config;
            if (!collector || !background || !('captureRequesterDelegation' in context) ||
                typeof context.captureRequesterDelegation !== 'function' || !resolveAgentConfig(config,agentId))
              return { started:false };
            const requesterDelegation = captureJessicaRequesterDelegation(context, authority);
            const params = { agentId, config, requesterDelegation,
              streamParams: { responseFormat: jessicaReasoningFormat },
              sessionPersistence: 'detached' as const, sessionId: randomUUID(), runId: randomUUID(),
              sessionKey: `agent:${agentId}:subagent:${randomUUID()}`, lane: 'subagent',
              workspaceDir: resolveAgentWorkspaceDir(config, agentId), agentDir: resolveAgentDir(config, agentId),
              ...resolveDefaultModelForAgent({ cfg: config, agentId }),
              timeoutMs: api.runtime.agent.resolveAgentTimeoutMs({ cfg: config }), abortSignal: authority.signal,
              prompt: JSON.stringify({ request: request.request, history: work.source.context.history }) };
            const turn = currentNativeTurn(api, context), caller = turn.caller(context, work.callId);
            const source = work.source.context.conversation;
            const route = Object.freeze({ channel: source.channel, accountId: source.accountId,
              to: source.peerId, senderId: source.requesterId });
            const policy = loadPolicy(policyConfig);
            // Result custody outlives the Main tool invocation, never the live
            // original Request/Response owner. This grants no tool execution.
            const retainedCurrent = () => {
              turn.assertCurrent();
              assertConfigCurrent();
              const identity = resolveTrustedIdentity(route, roster);
              if (!isDeepStrictEqual(identity, work.execution.identity)) throw new Error('jessica_task_identity_changed');
              authorize(policy, identity, 'read');
            };
            const scope = collector.begin(params.sessionKey, retainedCurrent);
            let receipts: Awaited<ReturnType<typeof observeOpenClawToolExecution>> | undefined;
            try {
              receipts = await observeExecution(params.sessionKey, retainedCurrent, receiptManifest);
              authority.assertCurrent();
              await background(() => api.runtime.agent.runEmbeddedAgent(params));
              authority.assertCurrent();
              const executionEvidence = receipts.evidence(params.runId);
              const collected = scope.complete(receipts.inspectIdentity(params.runId), executionEvidence, receipts.terminal(params.runId));
              const normalized = collectJessicaReasoning({ ...collected, source: work.source, binding: {
                inputId: work.execution.requestEpoch, admissionId: work.callId,
                conversationId: work.source.context.conversation.conversationRef,
                runId: params.runId, agentId, sessionKey: params.sessionKey, sessionId: params.sessionId,
                domain: 'jessica-vacuum', taskId: work.callId, caller,
                completionTarget: 'CALLER', authorizationId: work.callId,
                parentContinuation: { eligible: true, reason: null }, deliveryPolicy: { eligible: false, reason: null },
              }, executionEvidence,
                onReportFailure(diagnostic) { api.logger?.info(`benson.completion_v6_report ${JSON.stringify(diagnostic)}`); } });
              scope.release(); receipts.close();
              return normalized;
            } catch (error) {
              scope.discard();
              // No Run is launched until native receipt observation is installed.
              if (!receipts) { authority.assertCurrent(); return { started:false }; }
              receipts.dispose();
              throw error;
            }
          },
        };
      const assertConfigCurrent = () => {
        if (!isDeepStrictEqual(loadRegistry(JSON.parse(readFileSync(registryPath, 'utf8'))), loadRegistry(registryConfig)) ||
            !isDeepStrictEqual(loadPolicy(JSON.parse(readFileSync(policyPath, 'utf8'))), loadPolicy(policyConfig)))
          throw new Error('jessica_policy_changed');
      };
      const tool = createJessicaTaskToolFactory({ roster, policy: loadPolicy(policyConfig), read, resultVersion: 3,
        roomAction: {
          registryConfig,
          async source(context) { return currentNativeTurn(api, context).currentInput(context); },
          assertResultCurrent() {
            // Domain registration/policy custody survives Tool retirement, never plugin retirement.
            if (!api.lifecycle.signal) throw new Error('jessica_plugin_lifecycle_unavailable');
            api.lifecycle.signal.throwIfAborted();
            assertConfigCurrent();
          },
          executor(context, source, action) {
            if (!api.lifecycle.signal) throw new Error('jessica_plugin_lifecycle_unavailable');
            const pluginSignal = api.lifecycle.signal;
            const authority = { signal: pluginSignal, assertCurrent() {
              pluginSignal.throwIfAborted(); context.assertInvocationCurrent(); source.assertCurrent();
              assertConfigCurrent();
            } };
            const store = createNativeJessicaState(api.runtime.state, authority);
            if (!action || !startAuthority) {
              // The executor checks prior effects before preflight. With no
              // completion authority this invocation has no device access.
              const unavailable = (): never => { throw new Error('jessica_completion_authority_unavailable'); };
              return createJessicaExecutor({ registryConfig, policyConfig, store, driver: { read: unavailable, dispatch: unavailable } });
            }
            const { request, rooms } = action;
            if (request.operation !== 'clean' && request.operation !== 'station') {
              const control = request.operation;
              let device: ReturnType<typeof createHaDevice> | undefined;
              return createJessicaExecutor({ registryConfig, policyConfig, store, ...startAuthority, driver: {
                async read(guard) {
                  if (!device) {
                    const target = await createOperationState(store).controlTarget();
                    if (!target || control === 'resume') throw new Error('jessica_control_scope_unavailable');
                    const plan = target.binding.plan;
                    device = deviceFor({ control, owned:true, home:plan.targetKind === 'home', segments:plan.rooms.map(room => room.segmentId) });
                  }
                  return device.read(guard);
                },
                dispatch(step, guard) {
                  if (!device) throw new Error('jessica_control_unbound');
                  return device.dispatch(step, guard);
                },
              } });
            }
            return createJessicaExecutor({ registryConfig, policyConfig, store, ...startAuthority,
              async assertNotificationReady() { await loadNotificationSender(api.runtime); },
              driver: deviceFor(request.operation==='station'
                ? {segments:[],station:{action:request.target.action,expiresAt:Date.parse(loadRegistry(registryConfig).underTest?.expiresAt ?? '') || 0}}
                : { segments: rooms.map(r => r.segmentId), home: request.target.kind === 'home',
                ...'preferences' in request && request.preferences ? { preferences:request.preferences, slugs:rooms.map(r => r.slug) } : {} }) });
          },
        },
        task,
        jsonResult(value, callId, assertCompletion) {
          const turn = currentNativeTurn(api, context);
          turn.record(context, callId, value, () => { turn.assertCurrent(); assertCompletion?.(); },privateHistory);
          return jsonResult(value);
        },
      })(context);
      if (!tool || Array.isArray(tool)) return null;
      return { ...tool, async execute(callId, request, signal, onUpdate) {
        const turn = currentNativeTurn(api, context);
        turn.caller(context, callId);
        try { return await tool.execute(callId, request, signal, onUpdate); }
        catch (error) {
          // Report a bound failure while the invocation is still live. The
          // Response owner rejects stale, cancelled or already settled calls.
          if (!signal?.aborted) turn.recordUnverified?.(context, callId, 'jessica_task');
          throw error;
        }
      } };
    } }, { name: 'jessica_task', optional: true });
  }
  return definePluginEntry({ id: manifest.id, name: 'Benson Jessica Tool', configSchema,
    description: 'Jessica task entry with native requester and Response custody.', register });
}
export default createJessicaToolEntry();
