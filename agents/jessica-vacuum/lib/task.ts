import { createHash } from 'node:crypto';
import { assertInvocationCurrent } from '../../../integrations/openclaw/benson-routing/core/invocation.js';
import Type from 'typebox';
import { object, decode, fail, freeze, boundedCopy, assertion } from '../../../integrations/openclaw/benson-routing/core/value.js';
import { isDeepStrictEqual } from 'node:util';
import type { GrantedSourceDependencies } from '../../../integrations/openclaw/benson-routing/core/request-control.js';
import type { DomainNotification, SourceInput, NoRunOutcome } from '../../../integrations/openclaw/benson-routing/core/contracts.js';
import { prepareJessicaWarningEvent, projectJessicaWarningEvent, prepareJessicaCompletionEvent, projectJessicaCompletionEvent, verifyJessicaCompletionProof } from './ha-read.js';
import { loadRegistry, resolveRooms, reviewedRooms, type Registry } from './registry.js';
import { createSourceAdmissionController, NATIVE_READ_ADMISSION_VERSION, type SourceAdmissionController } from '../../../integrations/openclaw/benson-routing/core/request-control.js';
import { TaskEnvelopeSchema, type TaskEnvelope, type ConsumedPending, type AnyDomainResult, type NativeDispatchReadAdmission, type NativeActionOutcome } from '../../../integrations/openclaw/benson-routing/core/contracts.js';
import { reconstructDomainPending, createCurrentRequestContext, type CurrentRequestEvidence, type NativeCurrentInputEvidence, ingressTextHash, type ConversationCutoff, type CurrentRequestProjection } from '../../../integrations/openclaw/benson-routing/core/conversation-context.js';
import { validateTaskEnvelope } from '../../../integrations/openclaw/benson-routing/core/task-envelope.js';
import { readDomainFactsData, withDomainPending } from '../../../integrations/openclaw/benson-routing/core/domain-result.js';
import { createNoRunDomainResult, NATIVE_READ_OUTCOME_VERSION, RESPONSE_CONTRACT_VERSION } from '../../../integrations/openclaw/benson-routing/core/envelope.js';
import { controlReadResponse, controlActionResponse, controlNotificationResponse } from '../../../integrations/openclaw/benson-routing/core/response-control.js';
import { renderJessicaStatusText, renderJessicaStartText, renderJessicaCompletionText, startRoomLabels } from './presentation.js';
import { validateResult, type Observation, type Result } from './results.js';
import { changedFields } from './verification.js';
import { IdentitySchema, parseExecuteRequest, type Preferences, type RoomProfile, type ExecuteRequest } from './schemas.js';
import type { InvocationAuthority } from './ports.js';
import { loadPolicy, authorize } from './policy.js';
import { assertRosterPolicyAgreement, resolveTrustedIdentity, type FamilyRoutes } from './identity.js';
import { DURABLE_COMPLETION_CONTRACT, completionNotificationIdentity, type NotificationGrant, type CompletionReceipt, OperationOriginSchema, operationInputId, type OperationOrigin, type OperationState, type OperationCorrelation } from './operation-state.js';
import type { createJessicaExecutor } from './executor.js';
function sourceOrigin(source: (CurrentRequestEvidence & { readonly cutoff: ConversationCutoff }) | NativeCurrentInputEvidence): OperationOrigin {
  return 'origin' in source ? source.origin : { binding: source.binding, cutoff: source.cutoff };
}
export const JESSICA_TASK_SCHEMA = object({ operation: Type.Literal('status') });

// The original message must be fully consumed. A missing or ambiguous token never
// downgrades an override to an ordinary clean.
const prefix = /^(?:(?:jessica|ג['׳]?סיקה)[, ]+)?(?:(?:please|בבקשה) )?(clean|vacuum and mop|mop after vacuum|vacuum|mop|נקה|נקי|תנקי|תנקה|שאבי|תשאבי|שטפי|תשטפי) (?:the |את )?(.+)$/iu;
function cleaningCommand(text: string) {
  const input = text.trim().toLowerCase().replace(/\s+/gu,' ').replace(/[.!]$/u,'');
  const send = /^(?:בבקשה )?שלחי? את ג['׳]?סיקה (.+)$/u.exec(input);
  if (!send) return prefix.exec(input);
  const clean = /^לנקות (.+)$/u.exec(send[1]!);
  if (clean) return prefix.exec(`נקי ${clean[1]}`);
  const destination = /^ל(.+) ל(שטיפה בלבד|שאיבה בלבד|שאיבה ושטיפה|שטיפה אחרי שאיבה)$/u.exec(send[1]!);
  return destination ? prefix.exec(`נקי ${destination[1]} עם ${destination[2]}`) : null;
}
export function cleaningControl(text: string) {
  if (!/(?:\bjessica\b|\bcleaning\b|ג['׳]?סיקה|הניקוי|לנקות)/iu.test(text)) return null;
  const input = text.trim().toLowerCase().replace(/\s+/gu,' ').replace(/[.!]$/u,'')
    .replace(/^(?:jessica|ג['׳]?סיקה)[, ]+/u,'').replace(/^(?:please|בבקשה) /u,'');
  if (/^(?:pause(?: (?:the )?cleaning| jessica)?|(?:השהה|השהי|תשהי|תשהה|הפסקה זמנית)(?: את (?:הניקוי|ג['׳]?סיקה))?)$/u.test(input)) return 'pause';
  if (/^(?:resume(?: (?:the )?cleaning)?|(?:המשך|המשיכי|תמשיכי|תמשיך)(?: את הניקוי| לנקות)?)$/u.test(input)) return 'resume';
  if (/^(?:stop(?: (?:the )?cleaning| jessica)?|(?:עצור|עצרי|תעצור|תעצרי)(?: את (?:הניקוי|ג['׳]?סיקה))?)$/u.test(input)) return 'stop';
  if (/^(?:(?:(?:terminate|stop|end)(?: (?:the )?cleaning)? and )?(?:dock|return to (?:the )?(?:dock|base))|send jessica (?:back )?to (?:the )?(?:dock|base)|(?:(?:סיימי|סיים|עצרי|עצור|תעצרי|תסיימי)(?: את הניקוי)? ו)?(?:חזרי|חזור|תחזרי|תחזור|החזר את ג['׳]?סיקה|שלח את ג['׳]?סיקה) ל(?:עמדה|בסיס|עמדת הטעינה))$/u.test(input)) return 'dock';
  return null;
}
export function isJessicaRoomActionRequest(text: string): boolean { return !!cleaningControl(text) || !!cleaningCommand(text); }
const modes = new Map<string, NonNullable<RoomProfile['mode']>>([
  ...['vacuum', 'vacuum only', 'שאיבה', 'שאיבה בלבד', 'שאבי', 'תשאבי'].map(v => [v, 'sweeping'] as const),
  ...['mop', 'mop only', 'שטיפה', 'שטיפה בלבד', 'שטפי', 'תשטפי'].map(v => [v, 'mopping'] as const),
  ['vacuum and mop','sweeping_and_mopping'], ['שאיבה ושטיפה','sweeping_and_mopping'],
  ['mop after vacuum','mopping_after_sweeping'], ['שטיפה אחרי שאיבה','mopping_after_sweeping'],
]);
const suction = new Map<string, NonNullable<RoomProfile['suction']>>([
  ['quiet','quiet'], ['שקט','quiet'], ['שקטה','quiet'], ['standard','standard'], ['רגילה','standard'],
  ['strong','strong'], ['חזקה','strong'], ['intense','strong'], ['turbo','turbo'], ['max','turbo'], ['מקסימלית','turbo'],
]);
function parsePreferences(input: string): Partial<Preferences> {
  const values: Partial<Preferences> = {};
  for (const part of input.split(/\s*,\s*|\s+plus\s+/u)) {
    const mode = modes.get(part);
    const fan = /^(?:(?:suction|עוצמת שאיבה|שאיבה) )?(\S+)(?: suction)?$/u.exec(part);
    const level = fan && suction.get(fan[1]!);
    const wet = /^(?:wetness|רטיבות|רמת רטיבות) (\d+)$/u.exec(part);
    const times = /^(?:repeat |repeats )?([1-3])(?:x| times| פעמים)?$/u.exec(part);
    const wash = /^(?:wash (?:mops )?every |שטיפת מטליות כל )(\d+) (m²|m2|מ"ר|מ״ר|minutes|דקות)$/u.exec(part);
    const route = /^(quick|standard)(?: route)?$|^(?:מסלול )?(מהיר|רגיל)$/u.exec(part);
    let add: Partial<Preferences>;
    if (mode) add = { mode };
    else if (wet) add = { wetness: Number(wet[1]) };
    else if (times || ['twice','פעמיים','once','פעם אחת','three times','שלוש פעמים'].includes(part))
      add = { repeats: times ? Number(times[1]) : ['twice','פעמיים'].includes(part) ? 2 : ['once','פעם אחת'].includes(part) ? 1 : 3 };
    else if (level && part !== 'standard') add = { suction: level };
    else if (route && part !== 'standard') add = { route: route[1] === 'quick' || route[2] === 'מהיר' ? 'quick' : 'standard' };
    else if (wash) add = { wash: /minutes|דקות/u.test(wash[2]!) ? { by: 'time', minutes: Number(wash[1]) } : { by: 'area', area: Number(wash[1]) } };
    else if (['wash by area','wash mops by area','שטיפת מטליות לפי שטח'].includes(part)) add = { wash: { by: 'area' } };
    else if (['wash by time','wash mops by time','שטיפת מטליות לפי זמן'].includes(part)) add = { wash: { by: 'time' } };
    else if (['wash by room','wash mops by room','שטיפת מטליות לפי חדר'].includes(part)) add = { wash: { by: 'room' } };
    else return fail('jessica_setting_unknown');
    if (Object.keys(add).some(k => Object.hasOwn(values, k))) fail('jessica_setting_duplicate');
    Object.assign(values, add);
  }
  return values;
}
export function resolveJessicaRoomAction(registry: Registry, text: string) {
  const match = cleaningCommand(text);
  if (!match) return fail('jessica_action_request_unsupported');
  const save = /(?:,? (?:and save settings|and save as default|ושמור כברירת מחדל|ושמרי כברירת מחדל))$/u;
  const lifetime = save.test(match[2]!) ? 'persistent' : 'temporary';
  const body = match[2]!.replace(save,'');
  const [targets, ...options] = (!/ with | עם |:/u.test(body) ?
    body.replace(/ (twice|once|three times|פעמיים|שלוש פעמים|פעם אחת)$/u, ' with $1') : body).split(/ with | עם /u);
  if (!targets || options.length > 1) return fail('jessica_action_request_unsupported');
  const prefs: Preferences = { lifetime, ...(options.length ? parsePreferences(options[0]!) : {}) };
  const verb = modes.get(match[1]!);
  if (verb && prefs.mode) fail('jessica_setting_duplicate');
  if (verb) prefs.mode = verb;
  const home = /^(?:home|whole (?:home|house)|entire (?:home|house)|כל הבית|הבית)$/u.test(targets);
  const then = /(?:,?\s+)(?:(?:and )?then|ואז|ואחר כך)\s+/u;
  const ordered = then.test(targets);
  if (ordered) prefs.ordered = true;
  const pieces = home ? [] : targets.split(ordered ? then : /\s*,\s*(?:and )?|\s+and\s+|\s+ו(?:את )?/u)
    .map(item => item.replace(/^(?:the |את )/u,'').split(/\s*:\s*/u));
  if (pieces.some(p => p.length > 2 || !p[0] || p[1] === '')) fail('jessica_action_request_unsupported');
  const rooms = home ? [] : resolveRooms(registry, pieces.map(p => p[0]!));
  if (!reviewedRooms(registry, rooms)) fail('jessica_action_room_unaccepted');
  for (const [i, piece] of pieces.entries()) if (piece[1]) {
    const settings = parsePreferences(piece[1]);
    if (settings.route || settings.wash) fail('jessica_profile_scope');
    (prefs.profiles ??= []).push({ room: rooms[i]!.slug, settings });
  }
  const hasSettings = Object.keys(prefs).length > 1;
  if (!hasSettings && lifetime === 'persistent') fail('jessica_setting_missing');
  const request = parseExecuteRequest({ operation: 'clean', target: home ? { kind: 'home' } :
    { kind: 'rooms', rooms: rooms.map(room => room.slug) }, ...(hasSettings ? { preferences: prefs } : {}) }) as Extract<ExecuteRequest,{operation:'clean'}>;
  const target = home ? 'home' : rooms.map(room => room.slug).join('.');
  return { request, rooms, target: hasSettings || rooms.length > 1 ? createHash('sha256').update(JSON.stringify(request)).digest('hex') : target };
}
/** Current-input action entry. Unsupported syntax is rejected before
 * admission, state access or dispatch; this is not a general intent parser.
 * The existing native registration is wired in source; installation and
 * runtime activation require separate approval. */
export async function executeJessicaRoomTask(raw: unknown, deps: {
  source: (CurrentRequestEvidence & { readonly cutoff: ConversationCutoff }) | NativeCurrentInputEvidence;
  roster: FamilyRoutes; registryConfig: unknown; policyConfig: unknown;
  executor: ReturnType<typeof createJessicaExecutor>; authority: InvocationAuthority;
  clock?: () => Date;
  /** Private result custody for the native Response owner; never serialized. */
  retainResult?: (assertCurrent: () => void) => void;
  /** Domain plugin/policy lifetime, independent of the normal Tool retirement. Required for ingress. */
  assertResultCurrent?: () => void;
}) {
  const clock = deps.clock ?? (() => new Date()), task = validateTaskEnvelope(raw);
  if (task.version === 2 && task.pending !== null) fail('jessica_action_pending_unsupported');
  const context = createCurrentRequestContext(deps.source), projected = context.projectCurrentRequest({ signal: deps.authority.signal });
  if (projected.status !== 'available') fail('jessica_action_source_unavailable');
  if (task.request !== projected.context.current.text) fail('jessica_action_original_request_mismatch');
  const origin = freeze(structuredClone(decode(OperationOriginSchema,
    'origin' in deps.source ? deps.source.origin : { binding: projected.context.conversation, cutoff: deps.source.cutoff }, 'jessica_action_origin_invalid')));
  if (origin.binding.channel !== 'whatsapp' || origin.binding.kind !== 'direct' || origin.binding.threadId !== null ||
    operationInputId(origin) !== projected.context.current.entryId ||
    (!('cutoff' in origin) && (origin.textHash !== ingressTextHash(task.request) || typeof deps.assertResultCurrent !== 'function' ||
      !('origin' in deps.source) || typeof deps.source.assertRetainedCurrent !== 'function'))) fail('jessica_action_origin_invalid');
  const registry = loadRegistry(deps.registryConfig), policy = loadPolicy(deps.policyConfig);
  assertRosterPolicyAgreement(deps.roster, policy);
  const identity = resolveTrustedIdentity({ channel: origin.binding.channel, accountId: origin.binding.accountId,
    to: origin.binding.peerId, senderId: origin.binding.requesterId }, deps.roster);
  const control = cleaningControl(task.request);
  const { request, rooms, target } = control ? { request: { operation: control }, rooms: [], target: 'current-cleaning' }
    : resolveJessicaRoomAction(registry, task.request);
  // Resolve display names before dispatch. A verified start must be renderable.
  const labels = rooms.length ? startRoomLabels(rooms) : undefined;
  freeze(request);
  const action = { operation: request.operation, target };
  const current = () => {
    deps.authority.signal.throwIfAborted(); assertInvocationCurrent(deps.authority);
    if (!('cutoff' in origin)) {
      if (!deps.assertResultCurrent) fail('jessica_action_result_custody_unavailable');
      assertion(deps.assertResultCurrent(), 'jessica_action_policy_async');
    }
    if (context.revalidateProjection(projected, { signal: deps.authority.signal }).status !== 'available' ||
      !isDeepStrictEqual(sourceOrigin(deps.source), origin) || !isDeepStrictEqual(deps.source.binding, origin.binding)) fail('jessica_action_source_changed');
    const resolved = resolveTrustedIdentity({ channel: origin.binding.channel, accountId: origin.binding.accountId,
      to: origin.binding.peerId, senderId: origin.binding.requesterId }, deps.roster);
    if (!isDeepStrictEqual(resolved, identity)) fail('jessica_action_requester_changed');
    authorize(policy, resolved, 'control');
  };
  let expected: NativeActionOutcome | undefined;
  let witness: Awaited<ReturnType<typeof deps.executor.executeWithCompletion>> | undefined;
  const controller = createSourceAdmissionController({ nativeAction: { requestId: operationInputId(origin),
    domain: 'jessica-vacuum', subject: identity.senderId, request: task.request, action }, now: () => clock().getTime(),
    assertCurrent: current, assertDomainOutcome(outcome) {
      current();
      if (!expected || !witness || !isDeepStrictEqual(outcome, boundedCopy(expected))) fail('jessica_action_outcome_mismatch');
      assertion(witness.assertCompletion(request, outcome.evidence.facts), 'jessica_action_witness_async');
    } });
  const admission = controller.admit({ schemaVersion: 5, kind: 'benson.source-input', domain: 'jessica-vacuum', scope: 'action', request: task.request, action });
  const authority = { signal: deps.authority.signal, assertCurrent: () => controller.assertCurrent(admission) };
  witness = await deps.executor.executeWithCompletion(request, { identity, requestEpoch: operationInputId(origin), origin, authority });
  current(); witness.assertCompletion(request, witness.result);
  const data = witness.result.data && 'operationId' in witness.result.data && !('kind' in witness.result.data) ? witness.result.data : null;
  const correlation = data ? await deps.executor.state.correlation(data.operationId) : null;
  current();
  if (witness.result.status === 'success' && (!correlation || !isDeepStrictEqual(correlation.origin, origin) ||
    correlation.owner.requesterId !== identity.senderId || correlation.plan.operation !== request.operation ||
    (request.operation === 'clean' ? correlation.plan.targetKind !== request.target?.kind || correlation.plan.settings !== null ||
    !isDeepStrictEqual(correlation.plan.profile?.preferences, request.preferences) ||
    !isDeepStrictEqual(correlation.plan.rooms, rooms.map(({ slug, segmentId }) => ({ slug, segmentId }))) : !correlation.plan.controlOf))) fail('jessica_action_correlation_missing');
  const facts = validateResult(witness.result, correlation?.plan ?? null, clock());
  const outcome = control === 'pause' ? 'paused' : control === 'stop' ? 'stopped' : control === 'dock' ? 'docked' : 'started';
  if (facts.operation !== request.operation || facts.pendingContext !== null || facts.status === 'clarification_required' ||
    (data && (!control && !isDeepStrictEqual(data.rooms, rooms.map(room => room.slug)) || Object.keys(data.appliedSettings).length)) ||
    (facts.status === 'success' && data?.outcome !== outcome)) fail('jessica_action_result_scope');
  const possible = facts.error?.sideEffects === 'possible', known = facts.status === 'success' || facts.error?.sideEffects === 'observed';
  const effectStatus = possible ? 'possible' : known ? 'known' : 'none';
  const unsettled = possible || facts.error?.sideEffects === 'observed' || facts.error?.retryMode === 'reconcile';
  const reason = control ? 'JESSICA_CONTROL_NOT_SETTLED' : 'JESSICA_START_NOT_SETTLED';
  const reconciliation = { required: unsettled, reason: unsettled ? reason : null };
  const details = effectStatus === 'none' ? [] : [{ kind: 'jessica-dispatch', requestId: admission.requestId, ...(data ? { operationId: data.operationId } : {}),
    verified: facts.status === 'success', scope: control ?? 'cleaning_start_only' }];
  expected = freeze({ schemaVersion: 5, kind: 'benson.no-run',
    admission: { authorityKind: 'native-action', requestId: admission.requestId, domain: admission.domain, subject: admission.authority.subject, action },
    disposition: facts.status === 'success' ? 'handled' : possible || reconciliation.required ? 'unresolved' : 'failed',
    evidence: { ref: data?.operationId ?? admission.requestId, observedAt: data?.observation?.observedAt ?? null,
      freshness: facts.status === 'success' ? 'fresh' : 'unknown', facts },
    effects: { status: effectStatus, refs: effectStatus === 'none' ? [] : [data?.operationId ?? admission.requestId], details },
    reconciliation, notification: null,
    error: facts.error ? { code: facts.error.code, message: facts.error.message, retryable: false } : null });
  // Both render passes need the verified changes. Keep the executor witness untouched.
  const profile = correlation?.plan.profile;
  const changes = facts.status === 'success' && profile?.preferences.lifetime === 'temporary'
    ? changedFields(profile) : [];
  const display = changes.length && data ? { ...facts, data: { ...data,
    profileChanges: changes.map(({ key, segment, value }) => ({ key, segment, value, status: 'verified' as const })) } } : facts;
  const roomLabels = facts.status === 'success' ? labels : undefined;
  const response = controlActionResponse(expected, { controller, admission,
    renderOutcome: () => ({ schemaVersion: 2, message: renderJessicaStartText(display, roomLabels) }) });
  const result = createNoRunDomainResult(response, { controller, admission, language: 'he', normalizeFacts: () => ({
    status: facts.status, domain: facts.domain, domainSchemaVersion: facts.schemaVersion, operation: facts.operation,
    verified: facts.verified, verificationScope: facts.status === 'success' ? control ? [outcome] : rooms.length ? ['room_cleaning_start'] : ['home_cleaning_start'] : [],
    data: roomLabels ? { ...display.data, roomLabels } : display.data, warnings: facts.warnings, error: facts.error, effects: details,
    uncertainty: possible || reconciliation.required ? [{ code: reason }] : [], pendingContext: null }) });
  const retainedWitness = witness;
  deps.retainResult?.(() => {
    if ('origin' in deps.source) {
      assertion(deps.source.assertRetainedCurrent(), 'jessica_action_retained_source_async');
      if (!deps.assertResultCurrent) fail('jessica_action_result_custody_unavailable');
      assertion(deps.assertResultCurrent(), 'jessica_action_retained_policy_async');
      if (!isDeepStrictEqual(sourceOrigin(deps.source), origin) || deps.source.request !== task.request)
        fail('jessica_action_source_changed');
      const resolved = resolveTrustedIdentity({ channel: origin.binding.channel, accountId: origin.binding.accountId,
        to: origin.binding.peerId, senderId: origin.binding.requesterId }, deps.roster);
      if (!isDeepStrictEqual(resolved, identity)) fail('jessica_action_requester_changed');
      authorize(policy, resolved, 'control');
    } else current();
    retainedWitness.assertCompletion(request, facts);
  });
  return result;
}

// HA publishes availability transitions on the same entity. They establish
// neither a fault nor a clear and must not retire the two event definitions.
function selectWarning(frame: unknown) {
  const request = prepareJessicaWarningEvent(frame);
  const {state} = JSON.parse(request);
  return state === 'unavailable' || state === 'unknown' ? null : request;
}

/** The event branch of the existing domain entry. No identity is synthesized
 * for a person, task or Run, and no operation-state/effect port is available. */
export function createJessicaWarningEventEntry(deps: {
  registry: Registry; now(): number; readAuthority: GrantedSourceDependencies['readAuthority'];
}) {
  return Object.freeze({ id:'jessica.device-warning', description:'Observe a device error or verified clear',
    eventTypes:['state_changed'], scope:'read' as const, entityIds: Object.freeze([deps.registry.mapBinding.deviceEntity]),
    prepareRequest: selectWarning,
    execute(input: SourceInput, assertCurrent: () => void) {
      let expected: NoRunOutcome | undefined;
      const project = () => projectJessicaWarningEvent(JSON.parse(input.request), deps.registry, deps.now());
      const controller = createSourceAdmissionController({ now: deps.now, readAuthority: deps.readAuthority, assertCurrent,
        assertDomainOutcome(outcome) {
          project();
          if (!expected || !isDeepStrictEqual(outcome, boundedCopy(expected))) fail('jessica_warning_outcome_mismatch');
        } });
      if (input.domain !== 'jessica-vacuum' || input.source.type !== 'ha' || input.scope !== 'read') fail('jessica_warning_admission_invalid');
      const admission = controller.admit(input), facts = project();
      expected = freeze({ schemaVersion: 1, kind: 'benson.no-run',
        admission: { inputId: admission.source.inputId, sourceType: admission.source.type, sourceRef: admission.source.ref,
          authorityRef: admission.authority.ref, authorityRevision: admission.authority.revision,
          domain: admission.domain, subject: admission.authority.subject },
        disposition: facts.active ? 'handled' : 'no-change',
        evidence: { ref: admission.source.inputId, observedAt: facts.observedAt, freshness: 'fresh', facts },
        effects: { status: 'none', refs: [] }, reconciliation: { required: false, reason: null }, notification: null, error: null });
      const response = controlReadResponse(expected, { controller, admission, renderOutcome: () => ({ schemaVersion: 2,
        message: facts.active ? 'Jessica reports a device error. Cleaning-task correlation is unknown.' : 'Jessica reports no device error. Cleaning-task correlation is unknown.' }) });
      return createNoRunDomainResult(response, { controller, admission, language: 'en', normalizeFacts: () => ({
        status: 'success', domain: admission.domain, domainSchemaVersion: '1', operation: 'warning', verified: true,
        verificationScope: ['ha_device_error_observation'], data: facts, warnings: [], error: null,
        effects: [], uncertainty: [], pendingContext: null }) });
    } });
}
/** A device alert makes no claim about the origin or outcome of a task. */
export function createJessicaFaultEventEntry(deps: {
  registry: Registry; now():number; readAuthority: GrantedSourceDependencies['readAuthority'];
  route: DomainNotification['route']; policyRevision:string;
  state: Pick<OperationState,'transitionFault'|'archiveFault'>;
  deliver(notification:DomainNotification, guard:()=>void, commit:(guard:()=>void)=>Promise<boolean>,
    archive:(receipt:CompletionReceipt,guard:()=>void)=>Promise<void>):Promise<boolean>;
}) {
  let previous: boolean | undefined, episodeAt: string | undefined, last = -Infinity;
  return Object.freeze({ id:'jessica.device-fault', description:'Notify once per active fault until a verified clear',
    eventTypes:['state_changed'], entityIds:[deps.registry.mapBinding.deviceEntity], scope:'notify' as const,
    prepareRequest(frame:unknown) {
      const request = selectWarning(frame);
      if (request === null) return null;
      const facts = projectJessicaWarningEvent(JSON.parse(request),deps.registry,deps.now());
      const observed = Date.parse(facts.observedAt);
      if (observed <= last || !facts.active && facts.fault !== 'clear') return null;
      last = observed;
      if (previous === facts.active) return null;
      previous = facts.active;
      episodeAt = facts.observedAt;
      return request;
    },
    async execute(input:SourceInput, assertCurrent:()=>void) {
      if (input.domain !== 'jessica-vacuum' || input.source.type !== 'ha' || input.scope !== 'notify')
        fail('jessica_fault_admission_invalid');
      const project = () => projectJessicaWarningEvent(JSON.parse(input.request),deps.registry,deps.now());
      let expected:NoRunOutcome;
      const controller = createSourceAdmissionController({now:deps.now,readAuthority:deps.readAuthority,assertCurrent,
        assertDomainOutcome(outcome) {
          project();
          if (!isDeepStrictEqual(outcome,boundedCopy(expected))) fail('jessica_fault_outcome_mismatch');
        }});
      const admission = controller.admit(input), facts = project(), recipient = deps.route.recipient;
      if (admission.authority.subject !== recipient || !facts.active && facts.fault !== 'clear') fail('jessica_fault_scope_invalid');
      const identity = 'fault-' + createHash('sha256').update(JSON.stringify([facts.deviceEntity,recipient,facts.observedAt])).digest('hex');
      const content = facts.fault === 'brush' ? 'ג׳סיקה מדווחת על תקלה במברשת. יש לבדוק את המברשת.' :
        'ג׳סיקה מדווחת על תקלה. יש לבדוק את המכשיר באפליקציית Dreame.';
      const response = (status:'prepare'|'suppressed'|'confirmed'|'unknown') => {
        const sent = status === 'confirmed', unknown = status === 'unknown';
        expected = freeze({schemaVersion:1,kind:'benson.no-run',
          admission:{inputId:admission.source.inputId, sourceType:'ha', sourceRef:admission.source.ref,
            authorityRef:admission.authority.ref, authorityRevision:admission.authority.revision, domain:admission.domain, subject:recipient},
          disposition: sent || status === 'prepare' ? 'handled' : 'suppressed',
          evidence:{ref:admission.source.inputId,observedAt:facts.observedAt,freshness:'fresh',facts},
          effects:{status:sent?'known':unknown?'possible':'none',refs:sent||unknown?[identity]:[]},
          reconciliation:{required:unknown,reason:unknown?'JESSICA_FAULT_DELIVERY_UNKNOWN':null},
          notification: status === 'prepare' ? {identity,route:deps.route,policyRevision:deps.policyRevision,
            evidenceRef:admission.source.inputId,content} : null,error:null});
        return controlNotificationResponse(expected,{controller,admission,renderOutcome:()=>({schemaVersion:2,message:content})});
      };
      let status:'suppressed'|'confirmed'|'unknown' = 'suppressed';
      if (!facts.active) {
        const clear = response('suppressed').outcome;
        await deps.state.transitionFault(false,facts.observedAt,identity,()=>{controller.validateOutcome(admission,clear);});
      } else {
        const approved = response('prepare').outcome;
        if (!approved.notification) fail('jessica_fault_notification_unavailable');
        let claimed = false;
        const superseded = new Error('jessica_fault_superseded');
        const current = () => {
          if (episodeAt !== facts.observedAt) throw superseded;
          controller.validateOutcome(admission,approved);
        };
        try {
          if (await deps.deliver(approved.notification,current,
              async guard => claimed = await deps.state.transitionFault(true,facts.observedAt,identity,guard),
              deps.state.archiveFault)) status = 'confirmed';
        } catch (error) {
          if (claimed) status = 'unknown';
          else if (error !== superseded) throw error;
        }
      }
      return createNoRunDomainResult(response(status), {controller,admission,language:'he',normalizeFacts:()=>({
        status:status==='unknown'?'unknown':'success',domain:admission.domain,domainSchemaVersion:'1',operation:'device_fault',
        verified:status!=='unknown',verificationScope:['ha_device_error_observation'],data:facts,warnings:[],error:null,effects:[],
        uncertainty:status==='unknown'?[{code:'JESSICA_FAULT_DELIVERY_UNKNOWN'}]:[],pendingContext:null})});
    } });
}

/** Completion evidence and delivery authority remain separate.
 * Original input, native source and independent physical proof remain separate
 * capabilities. Serialized fields and the last requester confer no authority. */
export interface JessicaCompletionSource {
  readEvidence(input: SourceInput, operation: OperationCorrelation, observed: Observation | null | undefined,
    control?: {id:string; at:string} | null): Promise<null | {
    proof: unknown; assertCurrent(proof: unknown): unknown;
  }>;
  readReadiness: Parameters<OperationState['releaseDelivered']>[2];
}
type JessicaCompletionEntryDeps = {
  registry: Registry; policyConfig: unknown; roster: FamilyRoutes;
  now(): number; readAuthority: GrantedSourceDependencies['readAuthority'];
  readEvidence: JessicaCompletionSource['readEvidence'];
};
type JessicaCompletionEntryMode =
  | { source: (CurrentRequestEvidence & { readonly cutoff: ConversationCutoff }) | NativeCurrentInputEvidence;
      state: Pick<OperationState, 'completionCandidate' | 'claimCompletion' | 'completionCurrent'>; notification?: never }
  | { source?: never; state: OperationState; notification: {
      deliver(state: OperationState, binding: OperationCorrelation, claim: Parameters<OperationState['commitNotification']>[1],
        grant: NotificationGrant, assertAuthorized: () => void): Promise<boolean>;
      assertPolicyCurrent(policy: ReturnType<typeof loadPolicy>): void;
      readReadiness: JessicaCompletionSource['readReadiness'];
      restore?: NonNullable<Parameters<OperationState['releaseDelivered']>[4]>;
      requesterGrant?(owner: string, scope: 'notify' | 'reconcile', inputId: string): ReturnType<GrantedSourceDependencies['readAuthority']>;
      readReconciliationAuthority?: GrantedSourceDependencies['readAuthority'];
    } };

/** Original input, native source and independent physical proof are separate capabilities. */
export function createJessicaCompletionEventEntry(deps: JessicaCompletionEntryDeps & JessicaCompletionEntryMode) {
  const policy = loadPolicy(deps.policyConfig); assertRosterPolicyAgreement(deps.roster, policy);
  if (!deps.source && !deps.notification) fail('jessica_completion_authority_missing');
  const policyRevision = 'policy-' + createHash('sha256').update(JSON.stringify(policy)).digest('hex');
  return Object.freeze({ id:'jessica.cleaning-completion', description:'Correlate cleaning evidence and settle the owned operation',
    eventTypes:['state_changed'], scope: deps.notification ? 'notify' as const : 'read' as const,
    entityIds: Object.freeze([deps.registry.mapBinding.deviceEntity]),
    prepareRequest: prepareJessicaCompletionEvent,
    async execute(input: SourceInput, assertCurrent: () => void) {
      if (input.domain !== 'jessica-vacuum' || input.source.type !== 'ha' || input.scope !== (deps.notification ? 'notify' : 'read')) fail('jessica_completion_admission_invalid');
      let expected: NoRunOutcome | undefined;
      let operation: OperationCorrelation | undefined;
      let witness: Awaited<ReturnType<typeof deps.readEvidence>> = null;
      let verifiedProof: ReturnType<typeof verifyJessicaCompletionProof> = null;
      const source = deps.source;
      const originalContext = !deps.notification && source ? createCurrentRequestContext(source) : undefined;
      let originalProjection: CurrentRequestProjection | undefined;
      const authorizeOwner = (operation: OperationCorrelation) => {
        const route = operation.origin.binding;
        const identity = resolveTrustedIdentity({ channel: route.channel, accountId: route.accountId,
          to: route.peerId, senderId: route.requesterId }, deps.roster);
        authorize(policy, identity, 'control');
        if (deps.notification) authorize(policy, identity, 'notify');
        if (identity.senderId !== operation.owner.requesterId) fail('jessica_completion_recipient_changed');
      };
      const current = () => {
        assertion(assertCurrent(), 'jessica_completion_source_async');
        if (deps.notification) assertion(deps.notification.assertPolicyCurrent(policy), 'jessica_notification_policy_async');
        if (operation) {
          if (originalContext && source) {
            if (!originalProjection) {
              const captured = originalContext.projectCurrentRequest();
              if (captured.status !== 'available') fail('jessica_completion_origin_not_current');
              originalProjection = captured;
            }
            const projection = originalContext.revalidateProjection(originalProjection);
            if (projection.status !== 'available' || !isDeepStrictEqual(source.binding, operation.origin.binding) ||
              !isDeepStrictEqual(sourceOrigin(source), operation.origin) ||
              projection.context.current.entryId !== operationInputId(operation.origin)) fail('jessica_completion_origin_not_current');
          }
          authorizeOwner(operation);
        }
        if (verifiedProof && witness) assertion(witness.assertCurrent(verifiedProof), 'jessica_completion_witness_async');
      };
      const project = () => projectJessicaCompletionEvent(JSON.parse(input.request), deps.registry, deps.now());
      // Select grants using the durable owner. A change during admission must
      // fail the existing owner/authority checks before delivery or release.
      const owner = deps.notification?.requesterGrant ? (await deps.state.resource()).owner?.requesterId : undefined;
      current();
      const controller = createSourceAdmissionController({ now: deps.now, readAuthority: input => {
        if (owner && deps.notification?.requesterGrant && (input.scope === 'notify' || input.scope === 'reconcile'))
          return deps.notification.requesterGrant(owner, input.scope, input.source.inputId);
        if (input.scope === 'reconcile' && deps.notification?.readReconciliationAuthority)
          return deps.notification.readReconciliationAuthority(input);
        return deps.readAuthority(input);
      }, assertCurrent: current,
        assertDomainOutcome(outcome) {
          current(); project();
          if (!expected || !isDeepStrictEqual(outcome, boundedCopy(expected))) fail('jessica_completion_outcome_mismatch');
        } });
      const admission = controller.admit(input), event = project();
      const candidate = await deps.state.completionCandidate(); current();
      let disposition: NoRunOutcome['disposition'] = 'unresolved';
      let reason = 'JESSICA_COMPLETION_NOT_PROVEN';
      let level: string | null = null;
      if (candidate) {
        operation = candidate.correlation; current();
        if (candidate.claimed) { disposition = 'suppressed'; reason = 'JESSICA_COMPLETION_ALREADY_CLAIMED'; }
        else {
          const start = candidate.start.data;
          const observed = start && 'observation' in start ? start.observation : null;
          witness = await deps.readEvidence(input, operation, observed, candidate.control); current();
          if (witness && observed) verifiedProof = verifyJessicaCompletionProof(witness.proof, event, operation, input.source, observed, deps.registry);
          current();
          if ((verifiedProof?.version === '3' || verifiedProof?.version === '4' || verifiedProof?.version === '5') && !deps.notification) verifiedProof = null;
          if (verifiedProof) {
            if (deps.notification) {
              if (verifiedProof.level !== 'authenticated' || operation.version !== '2' ||
                  admission.authority.subject !== operation.owner.requesterId) fail('notification_authority_mismatch');
              disposition = 'handled'; level = verifiedProof.level;
            } else {
              const claim = { evidenceRef: admission.source.inputId, observedAt: event.timeFired, sourceRef: admission.source.ref };
              const claimed = await deps.state.claimCompletion(operation, claim); current();
              if (claimed === 'duplicate') { disposition = 'suppressed'; reason = 'JESSICA_COMPLETION_ALREADY_CLAIMED'; }
              else if (claimed === 'claimed' && await deps.state.completionCurrent(operation, claim)) {
                current(); disposition = 'handled'; level = verifiedProof.level;
              }
            }
          }
        }
      }
      current();
      const notification = disposition === 'handled' && deps.notification && operation && verifiedProof ? freeze({
        identity: completionNotificationIdentity(operation), policyRevision, evidenceRef: admission.source.inputId,
        route: { recipient: operation.owner.requesterId, channel: 'whatsapp', accountId: operation.origin.binding.accountId,
          target: operation.origin.binding.peerId }, content: verifiedProof.version === '5' ? {
            failed: 'הניקוי שביקשת נכשל. ג׳סיקה דיווחה על תקלה והמשימה לא הושלמה.',
            interrupted: candidate?.controlByRequester ? 'הניקוי הופסק לבקשתך.' : 'הניקוי שביקשת הופסק לפני שהושלם.',
            uncertain: 'לא ניתן לאמת אם הניקוי שביקשת הושלם.',
          }[verifiedProof.outcome] : verifiedProof.version === '4' ? 'לפי היסטוריית המכשיר, מחזור הניקוי שביקשת הסתיים.' : renderJessicaCompletionText(deps.registry, operation.plan.rooms[0]!,
          verifiedProof.version === '3' ? 'inferred' : verifiedProof.level),
      }) : null;
      function responseFor(settlement: Awaited<ReturnType<OperationState['releaseDelivered']>>) {
        const restored = settlement?.binding;
        const binding = restored ?? operation;
        const negative = settlement?.outcome ?? (verifiedProof?.version === '5' ? verifiedProof.outcome : null);
        const known = !negative && (!!restored || disposition === 'handled');
        const proofLevel = restored ? 'authenticated' : level;
        const inferred = settlement ? settlement.inferred : verifiedProof?.version === '3' || verifiedProof?.version === '4';
        const reconcile = settlement?.delivery === 'unknown' ? 'JESSICA_DELIVERY_UNKNOWN' :
          settlement?.release === 'conflict' ? 'JESSICA_CUSTODY_CHANGED' : null;
        // The observer can report settlement; its result never issues a second grant.
        const eligible = settlement ? null : notification;
        const outcome = restored && (!notification || reconcile) ? 'suppressed' : disposition;
        const failed = negative === 'failed';
        const facts = freeze({ status: failed ? 'failure' : negative ? 'unknown' : known ? 'success' : outcome === 'suppressed' ? 'not_applicable' : 'unknown',
          domain: admission.domain, domainSchemaVersion: '1', operation: 'clean_completion',
          verified: negative ? false : known ? true : outcome === 'suppressed' ? 'not_applicable' : false,
          verificationScope: known ? [inferred ? binding?.plan.targetKind === 'home' ? 'inferred_home_cleaning_completion' : 'inferred_room_cleaning_completion' : proofLevel === 'simulated' ? 'simulated_room_cleaning_completion' : 'room_cleaning_completion'] : [],
          data: { operationId: binding?.owner.operationId ?? null, room: binding?.plan.rooms.length === 1 ? binding.plan.rooms[0]!.slug : null,
            completion: negative ?? (known ? (inferred ? 'inferred' : 'verified') : 'unknown'), proofLevel,
            ...(known && inferred ? { successDependentActions: false } : {}), originalReturnRoute: known ? binding!.origin.binding : null,
            ...(settlement ? { delivery: settlement.delivery, release: settlement.release, physicalCustodyReleased: settlement.release === 'released' } :
              !deps.notification ? { physicalCustodyReleased: false } : {}) },
          warnings: [], error: failed ? { code:'JESSICA_CLEANING_FAILED', message:'Cleaning ended with a device fault.', retryable:false } : null,
          effects: [], uncertainty: reconcile ? [{ code: reconcile }] : negative ? [{code:'JESSICA_CLEANING_' + negative.toUpperCase()}] :
            known || outcome === 'suppressed' ? [] : [{ code: reason }], pendingContext: null });
        const content = notification?.content ?? (negative ? 'Cleaning outcome: ' + negative + '.' : known ? proofLevel === 'simulated'
          ? 'Simulation only: the requested room cleaning completed; no device or message was sent.' : 'The requested cleaning cycle completed.'
          : 'Jessica completion is unverified; no success notification is authorized.');
        expected = freeze({ schemaVersion: 1, kind: 'benson.no-run',
          admission: { inputId: admission.source.inputId, sourceType: admission.source.type, sourceRef: admission.source.ref,
            authorityRef: admission.authority.ref, authorityRevision: admission.authority.revision,
            domain: admission.domain, subject: admission.authority.subject }, disposition: outcome,
          evidence: { ref: admission.source.inputId, observedAt: event.timeFired, freshness: 'fresh', facts },
          effects: settlement ? { status: settlement.delivery === 'unknown' ? 'possible' : 'known',
            refs: [completionNotificationIdentity(settlement.binding)] } : { status: 'none', refs: [] },
          reconciliation: { required: reconcile !== null, reason: reconcile }, notification: eligible,
          error: known || negative || outcome === 'suppressed' ? null : { code: reason, message: 'Available evidence does not establish a unique room-cleaning completion.', retryable: false } });
        return (deps.notification ? controlNotificationResponse : controlReadResponse)(expected, { controller, admission,
          renderOutcome: () => ({ schemaVersion: 2, message: content }) });
      }
      if (notification && deps.notification && operation && verifiedProof) {
        const approved = responseFor(null).outcome;
        if (!approved.notification) fail('notification_response_unavailable');
        const grant: NotificationGrant = { version: '1', notification: approved.notification, preparation: { contract: DURABLE_COMPLETION_CONTRACT },
          proof: verifiedProof, authority: { ref: admission.authority.ref, revision: admission.authority.revision, subject: admission.authority.subject },
          grantedAt: new Date(deps.now()).toISOString() };
        const claim = { evidenceRef: admission.source.inputId, observedAt: verifiedProof.terminal.observedAt, sourceRef: admission.source.ref };
        if (!await deps.notification.deliver(deps.state, operation, claim, grant, () => { controller.validateOutcome(admission, approved); }))
          fail('notification_already_claimed');
      }
      const settlement = deps.notification ? await deps.state.releaseDelivered(deps.registry.mapBinding.deviceEntity, deps.now,
        deps.notification.readReadiness, binding => {
          if (!deps.notification?.readReconciliationAuthority) return null;
          const permit = controller.admit({ ...input, scope: 'reconcile', source: { ...input.source,
            inputId: 'release-' + completionNotificationIdentity(binding) }, request: JSON.stringify(binding.owner) });
          if (permit.authority.subject !== binding.owner.requesterId || admission.authority.subject !== binding.owner.requesterId)
            fail('jessica_release_authority_mismatch');
          return () => { controller.assertCurrent(permit); authorizeOwner(binding); };
        }, deps.notification.restore) : null;
      if (settlement) {
        operation = settlement.binding;
        if (admission.authority.subject !== operation.owner.requesterId) fail('notification_authority_mismatch');
        current();
      }
      return createNoRunDomainResult(responseFor(settlement), { controller, admission, language: notification ? 'he' : 'en', normalizeFacts: facts => facts });
    } });
}

/** Opt-in intent entry; deterministic status remains independently strict. */
// Native parameter normalization inspects direct object variants only.
export const JESSICA_TASK_ENTRY_SCHEMA = Type.Union([JESSICA_TASK_SCHEMA, ...TaskEnvelopeSchema.anyOf]);

/** Semantic custody only. The executor still owns policy, idempotency, device
 * reservation and every pre-dispatch authorization check. */
export function bindJessicaTaskPending(task: TaskEnvelope, history: Parameters<typeof reconstructDomainPending>[0],
  source: CurrentRequestProjection, clock: () => Date, assertCurrent: () => void) {
  const reference = (pending: NonNullable<AnyDomainResult['pendingContext']>, result: AnyDomainResult,
    at = new Date(Date.parse(pending.expiresAt) - 1)): ConsumedPending => {
    const value = validateResult({ schemaVersion: result.domainSchemaVersion, status: result.outcome.status,
      domain: result.domain, operation: result.operation, verified: result.facts.verified,
      data: readDomainFactsData(result.facts.data).value, warnings: result.warnings, error: result.failures.domain,
      pendingContext: pending.value }, null, at);
    if (result.executionMode !== 'agentic' || value.status !== 'clarification_required' || value.operation !== 'clean' ||
      !value.pendingContext || value.pendingContext.expiresAt !== pending.expiresAt) fail('jessica_pending_invalid');
    return { schemaVersion: 1, domain: 'jessica-vacuum', binding: pending.binding, clarificationId: value.pendingContext.clarificationId };
  };
  const view = reconstructDomainPending(history, { domain: 'jessica-vacuum',
    binding: { requesterId: source.context.conversation.requesterId, conversationId: source.context.conversation.conversationRef },
    currentInputId: source.context.current.entryId!, reference, clock, assertCurrent,
    replacement(previous, result) {
      if (!result.pendingContext || previous.value.clarificationId === result.pendingContext.value.clarificationId) fail('jessica_pending_replacement_invalid');
    } });
  const binding = view.bindTask(task), selected = binding.selected;
  return Object.freeze({ ...binding,
    assertRequest(raw: unknown) {
      binding.assertCurrent(); if (!selected) return;
      const request = parseExecuteRequest(raw), data = readDomainFactsData(selected.result.facts.data).value;
      if (request.operation !== 'clean' || request.target.kind !== 'rooms' || request.settings !== undefined ||
        request.target.rooms.length !== 1) fail('jessica_pending_request_mismatch');
      const room = request.target.rooms[0];
      if (!data || typeof data !== 'object' || Array.isArray(data) ||
        !Array.isArray(data.candidates) || !data.candidates.some(item => item && typeof item === 'object' &&
          !Array.isArray(item) && item.room === room)) fail('jessica_pending_request_mismatch');
    },
    project(result: AnyDomainResult): AnyDomainResult {
      binding.assertCurrent();
      if (!selected) return result;
      if (result.domain !== 'jessica-vacuum' || result.operation !== 'clean') fail('jessica_pending_outcome_mismatch');
      const terminal = ['success', 'failure', 'clarification_required'].includes(result.outcome.status) &&
        result.failures.handling === null && !result.evidence.gaps.length && !result.uncertainty.length &&
        result.effects.status !== 'possible' && !result.effects.reconciliation.required;
      if (terminal && result.pendingContext) {
        const next = reference(result.pendingContext, result, clock());
        if (next.domain !== 'jessica-vacuum' || next.clarificationId === selected.pending.value.clarificationId ||
          next.binding.requesterId !== selected.reference.binding.requesterId ||
          next.binding.conversationId !== selected.reference.binding.conversationId) fail('jessica_pending_replacement_invalid');
      }
      return withDomainPending(result, terminal ? selected.reference : null);
    },
  });
}
export async function executeJessicaStatusTask(source: string | { controller: SourceAdmissionController<NativeDispatchReadAdmission>;
  admission: NativeDispatchReadAdmission }, raw: unknown, { identity, authority, read, clock = () => new Date() }:
  { identity: unknown; authority: InvocationAuthority; read: (request: unknown, identity: unknown, authority: InvocationAuthority) => Promise<Result>; clock?: () => Date }) {
  decode(JESSICA_TASK_SCHEMA, raw, 'jessica_task_intent_invalid');
  const trusted = decode(IdentitySchema, identity, 'jessica_task_identity_invalid');
  const controller: SourceAdmissionController = typeof source === 'string' ? createSourceAdmissionController({ invocation: { callId: source, domain: 'jessica-vacuum', subject: trusted.senderId }, now: () => clock().getTime(),
    assertCurrent() { authority.signal.throwIfAborted(); assertInvocationCurrent(authority); }, assertDomainOutcome(outcome) {
      const facts = validateResult(outcome.evidence.facts, null, clock());
      if (facts.operation !== 'status' || outcome.disposition !== (facts.status === 'success' ? 'handled' : 'failed') ||
        outcome.evidence.observedAt !== (facts.data && 'observedAt' in facts.data ? facts.data.observedAt : null)) throw new Error('jessica_task_evidence_mismatch');
    } }) : source.controller;
  const admission = typeof source === 'string' ? controller.admit({ schemaVersion: NATIVE_READ_ADMISSION_VERSION, kind: 'benson.source-input', domain: 'jessica-vacuum', scope: 'read', request: JSON.stringify(raw) }) : source.admission;
  if ((admission.schemaVersion !== 2 && admission.schemaVersion !== 3) || admission.domain !== 'jessica-vacuum' || admission.authority.subject !== trusted.senderId ||
      admission.request !== JSON.stringify(raw)) throw new Error('jessica_task_admission_mismatch');
  controller.assertCurrent(admission);
  authority.signal.throwIfAborted(); assertInvocationCurrent(authority);
  const facts = await read(raw, trusted, { signal: authority.signal, assertCurrent: () => controller.assertCurrent(admission) });
  const data = facts.data && 'kind' in facts.data && facts.data.kind === 'status' ? facts.data : null;
  const correlation = admission.schemaVersion === 3 ? { schemaVersion: 3 as const,
    admission: { authorityKind: admission.authority.kind, requestId: admission.requestId, domain: admission.domain, subject: admission.authority.subject } } :
    admission.schemaVersion === 2 ? { schemaVersion: NATIVE_READ_OUTCOME_VERSION,
      admission: { authorityKind: admission.authority.kind, callId: admission.callId, domain: admission.domain, subject: admission.authority.subject } } :
      (() => { throw new Error('jessica_task_admission_mismatch'); })();
  const response = controlReadResponse({ ...correlation, kind: 'benson.no-run', disposition: facts.status === 'success' ? 'handled' : 'failed',
    evidence: { ref: admission.schemaVersion === 3 ? admission.requestId : admission.callId, observedAt: data?.observedAt ?? null, freshness: data?.freshness ?? 'unknown', facts },
    effects: { status: 'none', refs: [] }, reconciliation: { required: false, reason: null }, notification: null,
    error: facts.error ? { code: facts.error.code, message: facts.error.message, retryable: facts.error.retryable } : null }, { controller, admission,
      renderOutcome: () => ({ schemaVersion: RESPONSE_CONTRACT_VERSION, message: renderJessicaStatusText(facts, clock()) }) });
  const result = createNoRunDomainResult(response, { controller, admission, language: 'he', normalizeFacts(value) {
    const validated = validateResult(value, null, clock());
    return { status: validated.status, domain: validated.domain, domainSchemaVersion: validated.schemaVersion, operation: validated.operation,
      verified: validated.verified, verificationScope: validated.verified ? ['status_read'] : [], data: validated.data, warnings: validated.warnings, error: validated.error,
      effects: [], uncertainty: [], pendingContext: null };
  } });
  controller.assertCurrent(admission); return result;
}
