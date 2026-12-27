import { assertInvocationCurrent } from '../../../integrations/openclaw/benson-routing/core/invocation.js';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { createDomainCore } from './domain-core.js';
import { DomainError } from './errors.js';
import { authorize, loadPolicy } from './policy.js';
import { assertFreshMap, loadRegistry } from './registry.js';
import { validateResult, type Result, type Observation } from './results.js';
import { parseExecuteRequest, EXECUTE_OPERATIONS, type ExecuteRequest } from './schemas.js';
import { createOperationState, OperationOriginSchema, operationInputId, type OperationOrigin, type Intent, type Active, type StateRecords, type OperationState } from './operation-state.js';
import type { AtomicKeyedState, JessicaDevice, InvocationAuthority, DeviceStep } from './ports.js';
import { CLEAN_START_WINDOW_MS, READBACK_MS, SETTING_READS, waitForReadback, changedFields, observation, preconditions, requireHomeBefore, stepsFor, baselineMatches, verifyStep, type Verdict } from './verification.js';
import { assertion, plain, decode } from '../../../integrations/openclaw/benson-routing/core/value.js';

type Operation = ExecuteRequest['operation'];
type ErrorInfo = NonNullable<Result['error']>;
export interface ExecutionContext {
  readonly identity: unknown; readonly requestEpoch: string; readonly authority: InvocationAuthority;
  /** Trusted host's current original input and return route, outside model arguments.
   * Historical retention is not authority to send a later notification. */
  readonly origin?: OperationOrigin;
}
interface Dependencies {
  registryConfig: unknown; policyConfig: unknown; store: AtomicKeyedState<StateRecords>; driver: JessicaDevice;
  clock?: () => Date; wait?: (ms: number) => Promise<void>;
  pollCounts?: Partial<Record<Operation | 'setting', number>>;
  assertControlCurrent?: (active: Active, phase: 'prepare'|'verified', observed?: Observation) => void;
  assertNotificationReady?: () => Promise<void>;
  assertStartCurrent?: (requesterId: string, marked?: Active) => void;
  hooks?: Partial<Record<'afterIntent' | 'afterDispatchMarker' | 'afterPost' | 'afterAcceptedState', (value: Active) => void>>;
}
const TIMEOUT: Record<Extract<DeviceStep,{kind:'command'}>['operation'], number> = { station: 15_000, clean: CLEAN_START_WINDOW_MS, pause: 30_000, resume: 240_000, stop: 15_000, dock: 240_000 };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requestKey = (subject: string, epoch: string) => digest(['jessica-vacuum', subject, epoch]);
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => ordered(item));
  return plain(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, ordered(v)])) : value;
}
function rawOperation(raw: unknown): Operation | null {
  return plain(raw) ? EXECUTE_OPERATIONS.find(operation => operation === raw.operation) ?? null : null;
}
function failure(operation: Operation | null, code: string, stage: ErrorInfo['stage'], message: string, now: Date,
  { active = null, sideEffects = (active?.plan.profile && active.stepIndex > 0 || Object.keys(active?.appliedSettings ?? {}).length) ? 'observed' : 'none', retryMode = 'none' }:
  { active?: Active | null; sideEffects?: ErrorInfo['sideEffects']; retryMode?: ErrorInfo['retryMode'] } = {}): Result {
  const profileChanges = active?.plan.profile && sideEffects !== 'none' ?
    changedFields(active.plan.profile).slice(0, active.stepIndex + Number(active.phase !== 'prepared'))
      .map(({key,segment,value}, i) => ({key,segment,value,
        status: i < active.stepIndex || code === 'PARTIAL_SETTING_APPLIED' ? 'verified' : 'uncertain'})) : [];
  return validateResult({ schemaVersion: '1', status: 'failure', domain: 'jessica-vacuum', operation, verified: false,
    data: active ? { operationId: active.operationId, rooms: active.plan.rooms.map(room => room.slug),
      outcome: sideEffects === 'none' ? 'not_sent' : 'unknown', dispatch: sideEffects === 'none' ? 'not_attempted' : 'unknown',
      ...(profileChanges.length ? { profileChanges } : {}),
      observation: active.lastObservation, appliedSettings: active.appliedSettings } : null,
    warnings: [], error: { code, stage, message, retryMode, retryable: retryMode !== 'none', sideEffects }, pendingContext: null }, null, now);
}
function success(active: Active, outcome: string | null, observed: Observation, now: Date): Result {
  return validateResult({ schemaVersion: '1', status: 'success', domain: 'jessica-vacuum', operation: active.plan.operation, verified: true,
    data: { operationId: active.operationId, rooms: active.plan.rooms.map(room => room.slug), outcome, dispatch: 'accepted', observation: observed,
      ...(active.plan.profile ? { requestedProfile: active.plan.profile.preferences } : {}),
      appliedSettings: { ...active.appliedSettings, ...(active.suctionAlreadySet && active.plan.settings?.suction ? { suction: active.plan.settings.suction } : {}) } },
    warnings: [], error: null, pendingContext: null }, active.plan, now);
}
export function createJessicaExecutor({ registryConfig, policyConfig, store, driver, clock = () => new Date(),
  wait = waitForReadback, pollCounts = {}, hooks = {}, assertStartCurrent, assertControlCurrent, assertNotificationReady }: Dependencies) {
  const core = createDomainCore(registryConfig, policyConfig), registry = loadRegistry(registryConfig), policy = loadPolicy(policyConfig);
  const state = createOperationState(store);
  const checkStart = (requester: string, marked?: Active) =>
    assertion(assertStartCurrent?.(requester, marked), 'jessica_start_authority_async');
  function checkControl(active: Active, phase: 'prepare'|'verified', observed?: Observation) {
    if (!assertControlCurrent) throw new Error('Jessica continuous control evidence unavailable');
    assertion(assertControlCurrent(active,phase,observed), 'jessica_control_authority_async');
  }
  const unavailable = (op: Operation | null, active: Active | null = null) => failure(op, 'RESOURCE_STATE_UNAVAILABLE', 'verification',
    'Jessica ownership cannot be verified; retain known effects and reconcile read-only', clock(),
    { active, sideEffects: Object.keys(active?.appliedSettings ?? {}).length ? 'observed' : 'possible', retryMode: 'reconcile' });
  function identity(raw: unknown, context: ExecutionContext) {
    assertInvocationCurrent(context.authority); context.authority.signal.throwIfAborted();
    const request = parseExecuteRequest(raw), auth = authorize(policy, context.identity, 'control'), epoch = context.requestEpoch;
    if (!epoch || epoch.length > 160) throw new DomainError('EPOCH_UNTRUSTED', 'identity', 'Trusted external request epoch is unavailable');
    const origin = context.origin === undefined ? undefined : structuredClone(decode(OperationOriginSchema, context.origin, 'jessica_origin_invalid'));
    if (origin !== undefined && (operationInputId(origin) !== epoch || origin.binding.channel !== 'whatsapp' || origin.binding.kind !== 'direct')) {
      throw new DomainError('ORIGIN_UNTRUSTED', 'identity', 'Original input and return route are unavailable or mismatched');
    }
    return { request, key: requestKey(auth.subject, epoch),
      requestHash: digest(ordered(origin === undefined ? request : { request, origin })),
      requesterId: auth.subject, requestEpoch: epoch, origin };
  }
  function belongsToRequest(active: Active, request: ReturnType<typeof identity>): boolean {
    return active.requestKey === request.key && active.requestHash === request.requestHash &&
      active.requestEpoch === request.requestEpoch && active.requesterId === request.requesterId;
  }
  async function read(authority: InvocationAuthority) {
    assertInvocationCurrent(authority); authority.signal.throwIfAborted();
    const value = await driver.read(authority);
    authority.signal.throwIfAborted(); assertInvocationCurrent(authority);
    return value;
  }
  async function pending(state: OperationState, known: Active, code = 'OPERATION_PENDING'): Promise<Result> {
    let active = known;
    try {
      const canonical = await state.operation(active.operationId);
      if (canonical?.kind === 'terminal') return canonical.value;
      if (canonical?.kind === 'active') {
        if (!state.matchesOperation(active, canonical.value)) return unavailable(active.plan.operation, active);
        active = { ...canonical.value, lastObservation: canonical.value.lastObservation ?? active.lastObservation,
          appliedSettings: { ...active.appliedSettings, ...canonical.value.appliedSettings } };
      }
    } catch { return unavailable(active.plan.operation, active); }
    return failure(active.plan.operation, code, 'verification', 'Operation needs read-only reconciliation', clock(),
      { active, sideEffects: Object.keys(active.appliedSettings).length ? 'observed' : 'possible', retryMode: 'reconcile' });
  }
  async function recover(state: OperationState, key: string, hash: string, op: Operation | null, expected: Active | null = null): Promise<Result | null> {
    const active = await state.active(), prior = await state.history(key);
    if (prior) return prior.requestHash === hash ? prior.result : failure(op, 'EPOCH_CONFLICT', 'precondition', 'Request epoch belongs to a different operation', clock());
    if (!active || active.requestKey !== key) return null;
    if (active.requestHash !== hash) return failure(op, 'EPOCH_CONFLICT', 'precondition', 'Request epoch belongs to a different operation', clock());
    if (active.phase === 'terminal' && active.result) return state.finish(active, active.result);
    if (expected && active.phase === 'prepared' && state.matchesSnapshot(expected, active)) return null;
    return pending(state, expected && state.matchesOperation(expected, active) ? expected : active);
  }
  async function poll(active: Active, step: DeviceStep, authority: InvocationAuthority): Promise<Verdict> {
    const count = pollCounts[step.kind === 'setting' ? 'setting' : active.plan.operation] ??
      (step.kind === 'setting' ? SETTING_READS : Math.ceil(TIMEOUT[active.plan.operation] / READBACK_MS));
    if (!Number.isSafeInteger(count) || count < 0 || count > 120) throw new Error('Invalid bounded observation budget');
    for (let i = 0; i < count; i++) {
      assertInvocationCurrent(authority); authority.signal.throwIfAborted();
      try {
        const verdict = verifyStep(active, step, await read(authority), clock(), registry);
        if ((active.plan.controlOf || active.plan.operation === 'station') && verdict.kind === 'verified')
          checkControl(active,'verified',verdict.observation);
        if (verdict.kind !== 'pending') return verdict;
      }
      catch { authority.signal.throwIfAborted(); assertInvocationCurrent(authority); }
      if (i + 1 < count) await wait(READBACK_MS);
    }
    return { kind: 'pending' };
  }
  function observed(active: Active, step: DeviceStep, verdict: Extract<Verdict, { kind: 'verified' }>): Active {
    return { ...active, lastObservation: verdict.observation, appliedSettings: step.kind === 'setting' && step.name !== 'profile' ? { ...active.appliedSettings, [step.name]: step.value } : active.appliedSettings };
  }
  async function advance(state: OperationState, initial: Active, context: ExecutionContext, remember: (value: Active) => void,
    control?: { intent: Intent; parentTrial: string | null }): Promise<Result> {
    let active = initial;
    const steps = stepsFor(active);
    while (active.stepIndex < steps.length) {
      const step = steps[active.stepIndex];
      if (!step) throw new Error('Jessica command step is unavailable');
      const preflightFailure = (code: string, message: string) => control ?
        failure(active.plan.operation, code, 'precondition', message, clock()) :
        state.finish(active, failure(active.plan.operation, code, 'precondition', message, clock(), { active }));
      let evidence;
      try {
        evidence = await read(context.authority); observation(evidence, clock());
        if (active.plan.mapFingerprint) assertFreshMap(registry, evidence.map, clock());
        if (active.plan.targetKind === 'home') requireHomeBefore(active.plan, evidence, clock(), registry);
      } catch (error) {
        if (control) throw error;
        if (error instanceof DomainError && ['MAP_CHANGED', 'MAP_STALE', 'ROOM_MAP_MISMATCH', 'WORKFLOW_CHANGED'].includes(error.code)) return state.finish(active,
          failure(active.plan.operation, error.code, error.stage, error.message, clock(), { active }));
        return await recover(state, active.requestKey, active.requestHash, active.plan.operation, active) ??
          failure(active.plan.operation, 'READ_UNAVAILABLE', 'precondition', 'Fresh pre-dispatch state is unavailable', clock(), { active, retryMode: 'read_only' });
      }
      if (!baselineMatches(active, evidence, clock())) return preflightFailure('PRECONDITION_CHANGED','Vacuum changed before dispatch');
      if (control) checkControl(active,'prepare');
      if (active.plan.underTestId) {
        if (registry.underTest?.id !== active.plan.underTestId || clock().getTime() >= Date.parse(registry.underTest.expiresAt)) return preflightFailure('CANARY_SCOPE_EXPIRED','Under-test scope expired before dispatch');
        if (active.plan.operation !== 'station' && !await state.claimUnderTest(active.plan.underTestId, active.requestKey, active.operationId, clock())) return preflightFailure('CANARY_ALREADY_USED','Under-test dispatch has already been claimed');
      }
      assertInvocationCurrent(context.authority); context.authority.signal.throwIfAborted();
      checkStart(active.requesterId);
      const observedStep = step.kind === 'command' || step.name === 'profile';
      if (!control) {
        const claimed = await state.claimMutation(active, clock());
        if (!claimed.changed || !claimed.active) return pending(state, active);
        active = claimed.active; remember(active);
        if (observedStep) hooks.afterDispatchMarker?.(structuredClone(active));
      }
      // The adapter repeats this after credentials and immediately before POST.
      let snapshot = active;
      const assertCurrent = () => {
        assertInvocationCurrent(context.authority);
        if (snapshot.plan.underTestId && (registry.underTest?.id !== snapshot.plan.underTestId ||
            clock().getTime() >= Date.parse(registry.underTest.expiresAt))) throw new Error('Jessica canary expired');
        if (control?.parentTrial && (control.parentTrial !== registry.underTest?.id ||
            clock().getTime() >= Date.parse(registry.underTest.expiresAt))) throw new Error('Jessica cleaning authority expired');
        if (control && snapshot.phase === 'prepared') checkControl(snapshot,'prepare');
        checkStart(snapshot.requesterId, observedStep && snapshot.phase === 'dispatching' ? snapshot : undefined);
      };
      const guard = { ...context.authority, signal: context.authority.signal, assertCurrent,
        assertMutationCurrent: async () => {
          context.authority.signal.throwIfAborted(); assertInvocationCurrent(context.authority);
          if (snapshot.plan.controlOf || snapshot.plan.operation === 'station' || snapshot.plan.profile || snapshot.plan.settings || snapshot.plan.targetKind === 'home' || snapshot.plan.rooms.length > 1 && snapshot.plan.operation === 'clean') {
            const fresh = await read(context.authority);
            assertFreshMap(registry, fresh.map, clock());
            if (snapshot.plan.targetKind === 'home') requireHomeBefore(snapshot.plan, fresh, clock(), registry);
            if (snapshot.plan.controlOf || snapshot.plan.operation === 'station') preconditions(snapshot.plan, fresh, clock(), registry);
            if (!baselineMatches(snapshot, fresh, clock())) throw new Error('Jessica setting or launch scope changed');
          }
          // Only the final transport fence may supplant normal completion. Until
          // this CAS a rejected control leaves the original cleaning untouched.
          if (control) {
            if (snapshot.phase !== 'prepared') throw new Error('Repeated control dispatch');
            const reserved = await state.reserve(control.intent, context.origin, { at: clock().toISOString(), assertCurrent });
            if (reserved.kind !== 'reserved') throw new Error('Jessica control lost ownership');
            active = snapshot = reserved.active; remember(active);
            hooks.afterDispatchMarker?.(structuredClone(active));
          } else if (!await state.mutationCurrent(snapshot)) throw new DomainError('RESOURCE_OWNER_STALE', 'dispatch', 'Jessica mutation authority is stale');
          assertCurrent();
        } };
      let accepted = false;
      try {
        if (!control) await guard.assertMutationCurrent();
        accepted = (await driver.dispatch(step, guard)).accepted === true;
      } catch (error) {
        if (control && snapshot.phase === 'prepared') throw error;
        // After the durable dispatch marker an unknown effect retains custody.
      }
      if (control && snapshot.phase === 'prepared') throw new Error('Missing control dispatch marker');
      hooks.afterPost?.(structuredClone(active));
      const moved = await state.settleMutation(active, accepted);
      if (!moved.changed || !moved.active) return pending(state, active);
      active = moved.active; remember(active); hooks.afterAcceptedState?.(structuredClone(active));
      const verdict = await poll(active, step, context.authority);
      if (verdict.kind !== 'verified') {
        await state.transition(active, ['verifying'], value => ({ ...value, phase: 'uncertain', lastObservation: verdict.observation ?? null }));
        return pending(state, active, verdict.kind === 'mismatch' ? 'TARGET_MISMATCH' : 'VERIFICATION_TIMEOUT');
      }
      const known = observed(active, step, verdict); remember(known);
      if (active.dispatch !== 'accepted') {
        await state.transition(active, ['verifying'], value => ({ ...value, phase: 'uncertain', lastObservation: verdict.observation, appliedSettings: known.appliedSettings }));
        return pending(state, known, 'DISPATCH_UNCERTAIN');
      }
      if (step.kind === 'setting') {
        const updated = await state.transition(active, ['verifying'], value => ({ ...value, phase: 'prepared', stepIndex: value.stepIndex + 1,
          lastObservation: known.lastObservation,
          before: { observedAt: verdict.observation.observedAt, sourceUpdatedAt: verdict.observation.sourceUpdatedAt,
            ...(verdict.observation.profileUpdatedAt ? { profileUpdatedAt: verdict.observation.profileUpdatedAt } : {}),
            state: verdict.observation.state, activeSegments: verdict.observation.activeSegments, currentSegment: verdict.observation.currentSegment,
            taskId: evidence.taskId ?? null, taskScope: evidence.taskScope ?? null,
            taskStatus: active.plan.roomTaskSignal ? verdict.taskStatus : null,
            taskDevice: verdict.taskDevice ?? null, homeGeometry: evidence.homeGeometry ?? null,
            settings: verdict.settings, settingSources: verdict.settingSources ?? null }, appliedSettings: known.appliedSettings }));
        if (!updated.changed || !updated.active) return pending(state, known);
        active = updated.active; remember(active); continue;
      }
      let result;
      try { result = success(active, verdict.outcome, verdict.observation, clock()); }
      catch {
        await state.transition(active, ['verifying'], value => ({ ...value, phase: 'uncertain', lastObservation: verdict.observation }));
        return pending(state, known, 'INTEGRITY_UNVERIFIED');
      }
      return await state.finish(active, result, active.plan.controlOf || active.plan.operation === 'station' ? () => checkControl(active!, 'verified',verdict.observation) : undefined);
    }
    throw new Error('Jessica execution plan has no command step');
  }
  function invocationState(authority: InvocationAuthority): OperationState {
    async function checked<T>(access: () => Promise<T>): Promise<T> {
      assertInvocationCurrent(authority);
      const value = await access();
      assertInvocationCurrent(authority);
      return value;
    }
    // Domain fences bracket awaits; the native adapter must additionally fence the atomic write itself.
    const guarded: AtomicKeyedState<StateRecords> = {
      observe: key => checked(() => store.observe(key)),
      lookup: key => checked(() => store.lookup(key)),
      compareAndSet: (key, observed, value) => checked(() => store.compareAndSet(key, observed, value)),
      compareAndSetAuthorized: (key, observed, value, guard) => checked(() => {
        if (!store.compareAndSetAuthorized) throw new Error('Jessica guarded write unavailable');
        return store.compareAndSetAuthorized(key, observed, value, guard);
      }),
      registerIfAbsent: (key, value) => checked(() => store.registerIfAbsent(key, value)),
    };
    return createOperationState(guarded);
  }
  async function run(raw: unknown, context: ExecutionContext, reconcile: boolean): Promise<Result> {
    const state = invocationState(context.authority);
    let op = rawOperation(raw), key: string | undefined, hash: string | undefined, last: Active | null = null;
    try {
      const derived = identity(raw, context); key = derived.key; hash = derived.requestHash; op = derived.request.operation;
      const prior = await state.history(key);
      if (prior) return prior.requestHash === hash ? prior.result : failure(op, 'EPOCH_CONFLICT', 'precondition', 'Request epoch belongs to a different operation', clock());
      let active = await state.active();
      if (active?.requestKey === key && !belongsToRequest(active, derived)) return failure(op, 'EPOCH_CONFLICT', 'precondition', 'Request epoch belongs to a different operation', clock());
      if (active?.requestKey === key) last = active;
      if (active?.requestKey === key && active.phase === 'terminal' && active.result) return state.finish(active, active.result);
      if (reconcile) {
        if (!active || active.requestKey !== key || active.requestHash !== hash) return await recover(state, key, hash, op) ?? failure(op, 'OPERATION_NOT_FOUND', 'precondition', 'No matching Jessica intent exists', clock());
        if (active.phase === 'prepared') return await recover(state, key, hash, op, active) ?? failure(op, 'NOT_DISPATCHED', 'verification', 'Intent exists but dispatch was not marked', clock(), { active, retryMode: 'read_only' });
        const step = stepsFor(active)[active.stepIndex];
        if (!step) throw new Error('Jessica reconciliation step is invalid');
        let verdict: Verdict;
        try { verdict = verifyStep(active, step, await read(context.authority), clock(), registry); } catch { verdict = { kind: 'pending' }; }
        if (verdict.kind !== 'verified') {
          await state.transition(active, ['dispatching', 'verifying', 'uncertain'], value => ({ ...value, phase: 'uncertain', lastObservation: verdict.observation ?? value.lastObservation }));
          return pending(state, active, verdict.kind === 'mismatch' ? 'TARGET_MISMATCH' : 'RECONCILIATION_UNRESOLVED');
        }
        last = observed(active, step, verdict);
        if (step.kind === 'setting') {
          const updated = await state.transition(active, ['dispatching', 'verifying', 'uncertain'], () => last);
          if (!updated.changed || !updated.active) return pending(state, last);
          return state.finish(updated.active, failure(op, 'PARTIAL_SETTING_APPLIED', 'verification', 'A setting changed; the cleaning command was not sent', clock(), { active: last, sideEffects: 'observed' }));
        }
        if (active.plan.controlOf || active.plan.operation === 'station') checkControl(active,'verified',verdict.observation);
        if (active.dispatch !== 'accepted') return pending(state, last, 'DISPATCH_UNCERTAIN');
        let result;
        try { result = success(active, verdict.outcome, verdict.observation, clock()); } catch { return pending(state, active, 'INTEGRITY_UNVERIFIED'); }
        return await state.finish(active, result, active.plan.controlOf || active.plan.operation === 'station' ? () => checkControl(active!, 'verified',verdict.observation) : undefined);
      }
      if (active?.requestKey === key && active.phase !== 'prepared') return pending(state, active);
      if (active && active.requestKey !== key) return await recover(state, key, hash, op) ?? failure(op, 'CONFLICT_UNRESOLVED', 'precondition', 'Another Jessica operation is unresolved', clock());
      if (op === 'station' && (!derived.origin || 'cutoff' in derived.origin || !assertNotificationReady || !assertControlCurrent ||
          !assertStartCurrent || !hooks.afterDispatchMarker)) return failure(op,'EXECUTION_UNAVAILABLE','precondition','Station authority unavailable',clock());
      const control = !!derived.origin && (derived.request.operation === 'station'
        ? derived.request.target.action === 'stop_drying' : op !== 'clean');
      if (control && op === 'resume') return failure(op,'VERIFICATION_UNAVAILABLE','precondition','No conditional same-task resume',clock());
      const owned = control ? await state.controlTarget() : undefined;
      if (control && !owned) return failure(op,'NO_ACTIVE_TASK','precondition','No controllable cleaning',clock());
      if (!active && !owned && (await state.resource()).owner) return await recover(state, key, hash, op) ?? failure(op, 'RESOURCE_BUSY', 'precondition', 'Jessica physical ownership has not been verifiably released; try later', clock());
      // Sender qualification gates new operations only. It must never suppress
      // read-only reconciliation or verification of an earlier physical effect.
      if (op === 'clean' || op === 'station') await assertNotificationReady?.();
      const evidence = await read(context.authority), plan = core.prepareExecute(derived.request, context.identity, evidence, clock(), owned ?? undefined);
      const before = preconditions(plan, evidence, clock(), registry), planHash = digest(ordered(plan));
      if (active && active.planHash !== planHash) return failure(op, 'PRECONDITION_CHANGED', 'precondition', 'Prepared operation no longer matches current evidence', clock(), { active });
      if (!active) {
        checkStart(derived.requesterId);
        const intent: Intent = { version: '1', requestKey: key, requestHash: hash, planHash,
          requesterId: derived.requesterId, requestEpoch: derived.requestEpoch, operationId: `j4-${digest([key, hash]).slice(0, 32)}`, plan,
          phase: 'prepared', stepIndex: 0, before, suctionAlreadySet: plan.settings?.suction !== undefined && before.settings.suction === plan.settings.suction,
          appliedSettings: {}, lastObservation: null, createdAt: clock().toISOString() };
        if (owned) {
          const proposed = { ...intent, revision: 0, resourceGeneration: owned.binding.owner.generation };
          return await advance(state, proposed, context, value => { last = value; }, { intent, parentTrial:owned.binding.plan.underTestId });
        }
        const reservation = await state.reserve(intent, derived.origin);
        switch (reservation.kind) {
          case 'completed': return reservation.completed.requestHash === hash ? reservation.completed.result :
            failure(op, 'EPOCH_CONFLICT', 'precondition', 'Request epoch belongs to a different operation', clock());
          case 'busy': case 'conflict': return await recover(state, key, hash, op) ??
            failure(op, reservation.kind === 'busy' ? 'RESOURCE_BUSY' : 'CONFLICT_UNRESOLVED', 'precondition', 'Jessica ownership is unavailable', clock());
          case 'reserved': case 'duplicate': {
            const raced = await state.history(key);
            if (raced) return raced.requestHash === hash ? raced.result : failure(op, 'EPOCH_CONFLICT', 'precondition', 'Request epoch belongs to a different operation', clock());
            if (!belongsToRequest(reservation.active, derived) || reservation.active.planHash !== planHash) return failure(op, 'EPOCH_CONFLICT', 'precondition', 'Request epoch belongs to a different operation', clock());
            active = reservation.active; last = active;
            break;
          }
          default: { const unreachable: never = reservation; throw new Error(`Invalid reservation: ${String(unreachable)}`); }
        }
        if (active.phase === 'terminal' && active.result) return state.finish(active, active.result);
        if (active.phase !== 'prepared') return pending(state, active);
      }
      hooks.afterIntent?.(structuredClone(active));
      return await advance(state, active, context, value => { last = value; });
    } catch (error) {
      try { const recovered = key && hash ? await recover(state, key, hash, op, last) : null; if (recovered) return recovered; }
      catch { return unavailable(op, last); }
      const known = error instanceof DomainError;
      return failure(op, known ? error.code : reconcile ? 'RECONCILIATION_UNAVAILABLE' : 'EXECUTION_UNAVAILABLE', known ? error.stage : 'verification',
        known ? error.message : 'Jessica execution is unavailable', clock(), { active: last,
          sideEffects: Object.keys(last?.appliedSettings ?? {}).length ? 'observed' : last || reconcile && !known ? 'possible' : 'none',
          retryMode: last ? reconcile ? 'reconcile' : 'read_only' : 'none' });
    }
  }
  async function currentResult(raw: unknown, context: ExecutionContext, reconcile: boolean): Promise<Result> {
    const result = await run(raw, context, reconcile);
    try { assertInvocationCurrent(context.authority); }
    catch {
      // Retain canonical effects/history, but disclose no stored facts to a retired invocation.
      const sideEffects = result.status === 'success' ? 'observed' : result.error?.sideEffects ?? 'possible';
      return failure(rawOperation(raw), 'INVOCATION_NOT_CURRENT', 'identity', 'Invocation is no longer current', clock(),
        { sideEffects, retryMode: sideEffects === 'none' ? 'none' : 'reconcile' });
    }
    return result;
  }
  // Read existing authoritative state while invocation custody is still live.
  // Failure to capture evidence never changes/replays the already executed result.
  async function executeWithCompletion(raw: unknown, context: ExecutionContext) {
    const result = await currentResult(raw, context, false);
    let verified = false, request: ExecuteRequest | null = null;
    try {
      const derived = identity(raw, context); request = derived.request;
      const guarded = invocationState(context.authority);
      const history = await guarded.history(derived.key);
      if (history) verified = history.requestHash === derived.requestHash && isDeepStrictEqual(history.result, result);
      else if (result.status === 'failure' && result.error?.sideEffects === 'none' && !result.data) verified = true;
      else {
        const active = await guarded.active();
        verified = !!active && belongsToRequest(active, derived) && result.status !== 'success' &&
          !!result.data && 'operationId' in result.data && result.data.operationId === active.operationId;
      }
      assertInvocationCurrent(context.authority);
    } catch { verified = false; }
    const retained = structuredClone(result);
    return { result, assertCompletion(args: unknown, value: unknown) {
      if (!verified || !request || !isDeepStrictEqual(ordered(parseExecuteRequest(args)), ordered(request)) ||
          !isDeepStrictEqual(ordered(value), ordered(retained))) throw new Error('jessica_operation_evidence_unavailable');
    } };
  }
  // Interpretation can change between deliveries of one input. Look up the
  // original commitment independently of the new proposal, without advancing it.
  async function previousAction(context: ExecutionContext & { origin: OperationOrigin }) {
    const subject = authorize(policy, context.identity, 'read').subject;
    const key = requestKey(subject, operationInputId(context.origin));
    const guarded = invocationState(context.authority);
    // Read active first so a concurrent transition to history cannot disappear.
    const active = await guarded.active(), history = await guarded.history(key);
    if (!history && active?.requestKey !== key) return null;
    const prior = history ?? active!;
    const result = prior.result ?? await pending(guarded, active!);
    const data = result.data;
    const correlation = data && 'operationId' in data ? await guarded.correlation(data.operationId) : null;
    if (!correlation || correlation.owner.requestKey !== key || correlation.owner.requesterId !== subject ||
        correlation.owner.requestEpoch !== context.requestEpoch || correlation.requestHash !== prior.requestHash ||
        correlation.planHash !== prior.planHash || !isDeepStrictEqual(correlation.origin,context.origin))
      throw new Error('jessica_operation_evidence_unavailable');
    return { result, correlation };
  }
  return Object.freeze({ executeWithCompletion, previousAction, execute: (raw: unknown, context: ExecutionContext) => currentResult(raw, context, false),
    reconcile: (raw: unknown, context: ExecutionContext) => currentResult(raw, context, true), state });
}
