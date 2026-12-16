import { type Static } from 'typebox';
import { DomainSchema, type DomainResult, GrantSchema, InvocationSchema, NativeReadInputSchema, NativeDispatchReadInputSchema, NativeDispatchRunInputSchema, NativeDispatchSchema, NativeActionSchema, NativeActionInputSchema, SourceInputSchema,
  NativeRequestAdmissionSchema, type Admission, type SourceAdmission, type SourceInput,
  type NativeReadAdmission, type NativeDispatchReadAdmission, type NativeDispatchRunAdmission, type NativeActionAdmission, type NoRunOutcome, type TaskEnvelope } from './contracts.js';
import { isDeepStrictEqual } from 'node:util';
import { assertion, decode, exact, fail, freeze, identifier, read, synchronous } from './value.js';
import { createTaskEnvelope } from './task-envelope.js';
import { validateNoRunOutcome } from './no-run.js';
export { SOURCE_ADMISSION_VERSION, NATIVE_READ_ADMISSION_VERSION, NATIVE_DISPATCH_READ_ADMISSION_VERSION } from './contracts.js';

/** Trusted startup contributions. Only the domain projection interprets HA attributes. */
export type EventDefinition = {
  id: string; description: string; domain: SourceInput['domain']; scope: 'read' | 'notify';
  eventTypes: readonly string[]; entityIds: readonly string[];
  prepareRequest(frame: unknown): string | null;
  execute(input: SourceInput, assertCurrent: () => void): DomainResult | Promise<DomainResult>;
  composite?: true;
};

export function initializeEventRoutes(definitions: readonly EventDefinition[], onFailure?: (id:string)=>void) {
  const routes = new Map<string, EventDefinition[]>(), ids = new Set<string>();
  const valid = (value: unknown) => identifier(value) && value.trim() === value && value.length > 0;
  for (const def of definitions) {
    read(DomainSchema, def.domain, 'ha_route_binding_invalid');
    if (!valid(def.id) || ids.has(def.id) || !valid(def.description) || !['read','notify'].includes(def.scope) ||
        typeof def.prepareRequest !== 'function' || typeof def.execute !== 'function' ||
        (def.composite !== undefined && def.composite !== true)) fail('ha_route_binding_invalid');
    ids.add(def.id);
    for (const values of [def.eventTypes, def.entityIds])
      if (!Array.isArray(values) || !values.length || !values.every(valid) || new Set(values).size !== values.length)
        fail('ha_route_binding_invalid');
    const bound = Object.freeze({ ...def, entityIds:Object.freeze([...def.entityIds]), eventTypes:Object.freeze([...def.eventTypes]) });
    for (const type of bound.eventTypes) for (const entity of bound.entityIds) {
      const key = type + '\0' + entity;
      const matches = routes.get(key) ?? [];
      matches.push(bound);
      routes.set(key, matches);
    }
  }
  return (type: string, entity: string, frame: unknown, source: SourceInput['source']) => {
    const matches: { entry: EventDefinition; input: SourceInput }[] = [];
    for (const entry of routes.get(type + '\0' + entity) ?? []) {
      let request: string | null;
      try { request = synchronous(entry.prepareRequest(frame), 'ha_event_projection_must_be_synchronous'); }
      catch (error) {
        if (!onFailure) throw error;
        onFailure(entry.id);
        continue;
      }
      if (request !== null) matches.push({ entry, input: { schemaVersion:1, kind:'benson.source-input',
        domain:entry.domain, scope:entry.scope, source, request } });
    }
    return matches;
  };
}

export const MAX_CLASSIFIER_REQUEST_BYTES = 8192;
export const ROUTING_PREVIOUS_MESSAGES = 5;
export const MAX_ROUTING_CONTEXT_BYTES = 32768;
export const MAX_ROUTING_WORKFLOW_BYTES = 8192;
export const MAX_ROUTING_REFERENCES = 16;
export const MAX_TRANSCRIPT_HYDRATION_BYTES = 1048576;
export const MAX_TRANSCRIPT_HYDRATION_EVENTS = 1024;
export const ROUTING_TRANSCRIPT_TIERS = Object.freeze([
  Object.freeze({ maxBytes: 262144, maxEvents: 256 }),
  Object.freeze({ maxBytes: 524288, maxEvents: 512 }),
  Object.freeze({ maxBytes: MAX_TRANSCRIPT_HYDRATION_BYTES, maxEvents: MAX_TRANSCRIPT_HYDRATION_EVENTS }),
]);
const REASONS = new Set(['non_external', 'command', 'plugin_binding', 'already_owned', 'cancelled',
  'duplicate_or_recovery', 'unsupported_input', 'identity_unavailable', 'non_main_owner', 'empty_or_oversized']);
type ProjectedAdmission = Readonly<{ kind: 'candidate'; trusted: Readonly<{ requestId: string; sessionKey: string }>;
  taskEnvelope: TaskEnvelope }> | Readonly<{ kind: 'main_only' | 'bypass'; reason: string }>;
export function projectRequestAdmission(raw: unknown): ProjectedAdmission {
  exact(raw, Object.keys(NativeRequestAdmissionSchema.properties), 'admission_shape_or_version');
  if (raw.schemaVersion !== 1) fail('admission_shape_or_version');
  const value = decode(NativeRequestAdmissionSchema, raw, raw.kind === 'candidate' ? 'candidate_admission_invalid' : 'blocked_admission_invalid');
  if (value.kind === 'candidate') {
    if (value.reason !== null || !identifier(value.requestId) || !identifier(value.sessionKey) ||
        !validRequest(value.request)) fail('candidate_admission_invalid');
    return freeze({ kind: 'candidate', trusted: freeze({ requestId: value.requestId, sessionKey: value.sessionKey }),
      taskEnvelope: createTaskEnvelope(value.request) });
  }
  if (value.reason === null || !REASONS.has(value.reason) || value.request !== null ||
      (value.requestId !== null && !identifier(value.requestId)) ||
      (value.sessionKey !== null && !identifier(value.sessionKey))) fail('blocked_admission_invalid');
  return freeze({ kind: value.kind, reason: value.reason });
}
function validRequest(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && Buffer.byteLength(value, 'utf8') <= MAX_CLASSIFIER_REQUEST_BYTES;
}
/** Private pre-Main admission, not a serialized grant or a domain operation
 * authorization. The native adapter owns source facts and the live callback;
 * the existing domain owners still authorize each delegated task. */
export function createMainRequestAdmissionController(deps: {
  assertCurrent(): unknown;
  authorize(): Readonly<{ requesterId: string; targetAgentId: string }>;
}) {
  let issued: Readonly<{ destination: 'main'; requesterId: string; requestId: string;
    sessionKey: string; taskEnvelope: TaskEnvelope }> | undefined;
  let retired = false;
  const current = () => {
    if (retired) fail('request_admission_retired');
    assertion(deps.assertCurrent(), 'request_authority_must_be_synchronous');
    const authority = synchronous(deps.authorize(), 'request_authority_must_be_synchronous');
    if (!identifier(authority.requesterId) || authority.targetAgentId !== 'main' ||
        issued && authority.requesterId !== issued.requesterId) fail('request_main_route_unauthorized');
    return authority;
  };
  return Object.freeze({
    admit(raw: unknown) {
      if (issued) fail('request_admission_duplicate');
      const projected = projectRequestAdmission(raw);
      if (projected.kind !== 'candidate') fail('request_admission_not_external_candidate');
      const authority = current();
      issued = freeze({ destination: 'main' as const, requesterId: authority.requesterId,
        ...projected.trusted, taskEnvelope: projected.taskEnvelope });
      return issued;
    },
    assertCurrent(admission: unknown) {
      if (!issued || admission !== issued) fail('request_admission_unowned');
      current();
    },
    retire() { retired = true; },
  });
}
/** Version 4 deliberately has no validateOutcome/NoRun entry. Serialized fields
 * correlate the request; only the retained native/domain callback grants use. */
export function createNativeDispatchRunAdmissionController(deps: {
  nativeDispatch: Static<typeof NativeDispatchSchema>;
  assertCurrent(admission?: NativeDispatchRunAdmission): unknown;
  now(): unknown;
}) {
  if (typeof deps.assertCurrent !== 'function' || typeof deps.now !== 'function') fail('native_run_dependencies_unavailable');
  const dispatch = freeze(read(NativeDispatchSchema, deps.nativeDispatch, 'native_dispatch_context_invalid'));
  if (!Object.values(dispatch).every(identifier)) fail('native_dispatch_context_invalid');
  const issued = new WeakSet<object>();
  const current = (admission?: NativeDispatchRunAdmission) => assertion(deps.assertCurrent(admission), 'source_authority_must_be_synchronous');
  return freeze({
    admit(raw: unknown): NativeDispatchRunAdmission {
      exact(raw, Object.keys(NativeDispatchRunInputSchema.properties), 'source_contract_shape');
      const input = read(NativeDispatchRunInputSchema, raw, 'native_dispatch_run_input_invalid');
      if (input.domain !== dispatch.domain || !validRequest(input.request)) fail('native_dispatch_run_input_invalid');
      current();
      const admittedAt = synchronous(deps.now(), 'source_authority_must_be_synchronous');
      if (typeof admittedAt !== 'number' || !Number.isSafeInteger(admittedAt) || admittedAt < 0 || admittedAt > 8640000000000000) fail('source_clock_invalid');
      const admission: NativeDispatchRunAdmission = freeze({ ...input, kind: 'benson.source-admission', requestId: dispatch.requestId,
        authority: { kind: 'native-dispatch', subject: dispatch.subject }, admittedAt });
      current(admission); issued.add(admission); return admission;
    },
    assertCurrent(admission: NativeDispatchRunAdmission): void {
      if (!issued.has(admission)) fail('source_admission_unowned');
      current(admission);
    },
  });
}
export interface SourceAdmissionController<A extends Admission = Admission> {
  admit(raw: unknown): A;
  assertCurrent(admission: A): void;
  validateOutcome(admission: A, raw: unknown): NoRunOutcome;
}
interface CommonDependencies<A extends Admission> {
  assertCurrent(admission?: SourceInput | A): unknown;
  assertDomainOutcome(outcome: NoRunOutcome, admission: A): unknown;
  now(): unknown;
}
export interface GrantedSourceDependencies extends CommonDependencies<SourceAdmission> {
  nativeAction?: never;
  readAuthority(input: SourceInput | SourceAdmission): unknown;
  invocation?: never;
  nativeDispatch?: never;
}
export interface NativeReadDependencies extends CommonDependencies<NativeReadAdmission> {
  nativeAction?: never;
  invocation: Static<typeof InvocationSchema>;
  readAuthority?: never;
  nativeDispatch?: never;
}
export interface NativeDispatchReadDependencies extends CommonDependencies<NativeDispatchReadAdmission> {
  nativeAction?: never;
  nativeDispatch: Static<typeof NativeDispatchSchema>;
  invocation?: never;
  readAuthority?: never;
}
export interface NativeActionDependencies extends CommonDependencies<NativeActionAdmission> {
  nativeAction: Static<typeof NativeActionSchema>;
  invocation?: never;
  readAuthority?: never;
  nativeDispatch?: never;
}
type SourceDependencies = GrantedSourceDependencies | NativeReadDependencies | NativeDispatchReadDependencies | NativeActionDependencies;
export function createSourceAdmissionController(deps: NativeActionDependencies): SourceAdmissionController<NativeActionAdmission>;
export function createSourceAdmissionController(deps: NativeDispatchReadDependencies): SourceAdmissionController<NativeDispatchReadAdmission>;
export function createSourceAdmissionController(deps: NativeReadDependencies): SourceAdmissionController<NativeReadAdmission>;
export function createSourceAdmissionController(deps: GrantedSourceDependencies): SourceAdmissionController<SourceAdmission>;
export function createSourceAdmissionController(deps: SourceDependencies): SourceAdmissionController;
export function createSourceAdmissionController(deps: SourceDependencies): SourceAdmissionController {
  if (![deps.assertCurrent, deps.assertDomainOutcome, deps.now].every(part => typeof part === 'function') ||
      (deps.nativeAction !== undefined ? deps.nativeDispatch !== undefined || deps.invocation !== undefined || deps.readAuthority !== undefined :
      deps.nativeDispatch !== undefined ? deps.invocation !== undefined || deps.readAuthority !== undefined :
        deps.invocation === undefined ? typeof deps.readAuthority !== 'function' : deps.readAuthority !== undefined)) {
    fail('source_authority_dependencies_unavailable');
  }
  const invocation = deps.invocation === undefined ? undefined : freeze(read(InvocationSchema, deps.invocation, 'native_read_context_invalid'));
  const dispatch = deps.nativeDispatch === undefined ? undefined : freeze(read(NativeDispatchSchema, deps.nativeDispatch, 'native_dispatch_context_invalid'));
  const action = deps.nativeAction === undefined ? undefined : freeze(read(NativeActionSchema, deps.nativeAction, 'native_action_context_invalid'));
  if (action && (![action.requestId, action.domain, action.subject, action.action.operation, action.action.target].every(identifier) ||
    !validRequest(action.request))) fail('native_action_context_invalid');
  if (invocation && !Object.values(invocation).every(identifier)) fail('native_read_context_invalid');
  if (dispatch && !Object.values(dispatch).every(identifier)) fail('native_dispatch_context_invalid');
  const admissions = new WeakSet<object>();
  const current = (input?: SourceInput | Admission): void => {
    // The discriminant narrows the callback together with the owned input.
    if (deps.nativeAction !== undefined) {
      assertion(deps.assertCurrent(input?.schemaVersion === 5 ? input : undefined), 'source_authority_must_be_synchronous');
    } else if (deps.nativeDispatch !== undefined) {
      assertion(deps.assertCurrent(input?.schemaVersion === 3 ? input : undefined), 'source_authority_must_be_synchronous');
    } else if (deps.invocation !== undefined) {
      assertion(deps.assertCurrent(input?.schemaVersion === 2 ? input : undefined), 'source_authority_must_be_synchronous');
    } else {
      assertion(deps.assertCurrent(input?.schemaVersion === 1 ? input : undefined), 'source_authority_must_be_synchronous');
    }
  };
  function clock(): number {
    const time = synchronous(deps.now(), 'source_authority_must_be_synchronous');
    if (typeof time !== 'number' || !Number.isSafeInteger(time) || time < 0 || time > 8640000000000000) fail('source_clock_invalid');
    return time;
  }
  function authority(input: SourceInput | SourceAdmission, expected?: SourceAdmission['authority']) {
    current(input);
    if (deps.invocation !== undefined || deps.nativeDispatch !== undefined || deps.nativeAction !== undefined) fail('source_authority_dependencies_unavailable');
    const raw = synchronous(deps.readAuthority(input), 'source_authority_must_be_synchronous');
    exact(raw, Object.keys(GrantSchema.properties), 'source_contract_shape');
    const grant = read(GrantSchema, raw, 'source_grant_rejected');
    if (![grant.subject, grant.authorityRef, grant.authorityRevision].every(identifier) ||
        grant.inputId !== input.source.inputId || grant.sourceType !== input.source.type || grant.sourceRef !== input.source.ref ||
        grant.domain !== input.domain || !grant.scopes.includes(input.scope) || grant.expiresAt <= clock()) fail('source_grant_rejected');
    if (expected && (grant.authorityRef !== expected.ref || grant.authorityRevision !== expected.revision ||
        grant.subject !== expected.subject)) fail('source_grant_replaced');
    return { authority: { ref: grant.authorityRef, revision: grant.authorityRevision, subject: grant.subject }, scopes: grant.scopes };
  }
  function check(admission: Admission) {
    if (!admissions.has(admission)) fail('source_admission_unowned');
    if (admission.schemaVersion === 5 && action !== undefined) {
      current(admission); return { scopes: ['action'] };
    }
    if (admission.schemaVersion === 3 && dispatch !== undefined) {
      current(admission); return { scopes: ['read'] };
    }
    if (admission.schemaVersion === 2 && invocation !== undefined) {
      current(admission); return { scopes: ['read'] };
    }
    if (admission.schemaVersion !== 1 || invocation !== undefined || dispatch !== undefined || action !== undefined) fail('source_admission_unowned');
    return authority(admission, admission.authority);
  }
  return freeze({
    admit(raw: unknown): Admission {
      if (action !== undefined) {
        exact(raw, Object.keys(NativeActionInputSchema.properties), 'source_contract_shape');
        const input = read(NativeActionInputSchema, raw, 'native_action_input_invalid');
        if (input.domain !== action.domain || input.request !== action.request || !isDeepStrictEqual(input.action, action.action)) fail('native_action_input_mismatch');
        current();
        const admission: NativeActionAdmission = freeze({ ...input, kind: 'benson.source-admission', requestId: action.requestId,
          authority: { kind: 'native-action', subject: action.subject }, admittedAt: clock() });
        current(admission); admissions.add(admission); return admission;
      }
      if (dispatch !== undefined) {
        exact(raw, Object.keys(NativeDispatchReadInputSchema.properties), 'source_contract_shape');
        const input = read(NativeDispatchReadInputSchema, raw, 'native_dispatch_read_input_invalid');
        if (input.domain !== dispatch.domain || !validRequest(input.request)) fail('native_dispatch_read_input_invalid');
        current();
        const admission: NativeDispatchReadAdmission = freeze({ ...input, kind: 'benson.source-admission', requestId: dispatch.requestId,
          authority: { kind: 'native-dispatch', subject: dispatch.subject }, admittedAt: clock() });
        admissions.add(admission); return admission;
      }
      if (invocation !== undefined) {
        exact(raw, Object.keys(NativeReadInputSchema.properties), 'source_contract_shape');
        const input = read(NativeReadInputSchema, raw, 'native_read_input_invalid');
        if (input.domain !== invocation.domain || !validRequest(input.request)) fail('native_read_input_invalid');
        current();
        const admission: NativeReadAdmission = freeze({ ...input, kind: 'benson.source-admission', callId: invocation.callId,
          authority: { kind: 'native-invocation', subject: invocation.subject }, admittedAt: clock() });
        admissions.add(admission); return admission;
      }
      exact(raw, Object.keys(SourceInputSchema.properties), 'source_contract_shape');
      exact(raw.source, ['type', 'ref', 'inputId'], 'source_contract_shape');
      const input = freeze(read(SourceInputSchema, raw, 'source_input_invalid'));
      if (![input.source.ref, input.source.inputId].every(identifier) || !validRequest(input.request)) fail('source_input_invalid');
      const captured = authority(input);
      const admission: SourceAdmission = freeze({ ...input, kind: 'benson.source-admission',
        authority: captured.authority, admittedAt: clock() });
      authority(admission, admission.authority); admissions.add(admission); return admission;
    },
    assertCurrent(admission: Admission): void { check(admission); },
    validateOutcome(admission: Admission, raw: unknown): NoRunOutcome {
      check(admission);
      const outcome = validateNoRunOutcome(raw, admission);
      if (admission.schemaVersion === 5 && deps.nativeAction !== undefined) {
        assertion(deps.assertDomainOutcome(outcome, admission), 'source_authority_must_be_synchronous');
      } else if (admission.schemaVersion === 3 && deps.nativeDispatch !== undefined) {
        assertion(deps.assertDomainOutcome(outcome, admission), 'source_authority_must_be_synchronous');
      } else if (admission.schemaVersion === 2 && deps.invocation !== undefined) {
        assertion(deps.assertDomainOutcome(outcome, admission), 'source_authority_must_be_synchronous');
      } else if (admission.schemaVersion === 1 && deps.invocation === undefined && deps.nativeDispatch === undefined && deps.nativeAction === undefined) {
        assertion(deps.assertDomainOutcome(outcome, admission), 'source_authority_must_be_synchronous');
      } else fail('source_admission_unowned');
      const latest = check(admission);
      if (outcome.notification !== null && !latest.scopes.includes('notify')) fail('source_notification_scope_missing');
      if (outcome.evidence.observedAt !== null && Date.parse(outcome.evidence.observedAt) > clock()) fail('source_evidence_in_future');
      return outcome;
    },
  });
}
