import type { GrantedSourceDependencies } from '../core/request-control.js';
import { NO_RUN_DISPOSITIONS, type NoRunOutcome, type SourceAdmission } from '../core/contracts.js';
import { validateResult } from '../../../../agents/jessica-vacuum/lib/results.js';
import { bindNativeCompletion, validateNativeCompletion } from '../core/completion-control.js';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { assertPendingContextBinding, completionRoute, createExecutionRoute, deriveResponseStatus, normalizeLegacyTaskResult, validateRenderedOutput, validateTaskResultEnvelope, createDirectResponseEnvelope, createDirectFailureResponseEnvelope, createMainResponseEnvelope, createResponseEnvelope, createResponseV3Envelope, validateResponseEnvelope, validateResponseV3Envelope } from '../core/legacy-response.js';
import { jsonResult } from 'openclaw/plugin-sdk/tool-results';
import { Check } from 'typebox/value';
import { createNoRunDomainResult, DOMAIN_RESULT_OUTPUT_SCHEMA, validateDomainResult } from '../core/domain-result.js';
import { controlReadResponse, type ResponseOptions, controlResponse, createMainResponseDelivery, createDirectReadResponseDelivery, createDirectAgenticResponseDelivery, type ResponseV3Options } from '../core/response-control.js';
import { createSourceAdmissionController, createNativeDispatchRunAdmissionController } from '../core/request-control.js';
import { type DomainResult, type ResponseV3, type TaskResult, CONTROL_CONTRACT_VERSION, RESPONSE_CONTRACT_VERSION } from '../core/contracts.js';
import { MAX_RENDERED_TEXT, MAX_RESPONSE_RESULTS, boundedCopy } from '../core/value.js';
import { renderJessicaDomainResult, renderJessicaPresentation } from '../../../../agents/jessica-vacuum/lib/presentation.js';
import { renderReminderDomainResult, renderReminderPresentation } from '../../../../agents/reminder-service/lib/presentation.js';

const settings = { language: 'en' as const, now: '2026-10-26T00:00:00Z', timezone: 'UTC' };
for (const fault of ['none', 'foreign-run', 'effects', 'revoked', 'mutated', 'duplicate'] as const) {
  test(`direct agentic v4 uses existing Response v3 custody and gate: ${fault}`, async () => {
    let live = true;
    const controller = createNativeDispatchRunAdmissionController({ nativeDispatch: { requestId: 'direct-run', domain: 'jessica-vacuum', subject: 'reader' },
      assertCurrent() { assert(live); }, now: () => Date.parse(settings.now) });
    const admission = controller.admit({ schemaVersion: 4, kind: 'benson.source-input', domain: 'jessica-vacuum', scope: 'read', request: 'Explain status' });
    const value = result('jessica-vacuum', { executionMode: 'agentic', ...fault === 'effects' ? {
      effects: { status: 'known', refs: ['effect'], details: [], reconciliation: { required: false, reason: null } } } : {} });
    const response = createResponseV3Envelope({ messageCandidate: null }, { requestId: 'direct-run',
      source: { type: 'direct', executionMode: 'agentic', agentId: 'jessica-vacuum', runId: fault === 'foreign-run' ? 'foreign' : 'actual-child' },
      results: [value], lifecycle: { domainExecution: 'attempted', failure: null },
      responsePolicy: { preferredMode: 'deterministic', allowedModes: ['deterministic'] } });
    const delivery = createDirectAgenticResponseDelivery({ mode: 'native-resolver', requestId: 'direct-run', agentId: 'jessica-vacuum', admission,
      runId: () => 'actual-child', assertCurrent() { assert(live); }, responseFor: () => response,
      presentation: { ...settings, assertResponseCurrent(candidate) { assert(live); assert.deepEqual(candidate.results, [value]); },
        renderDomainResult: () => ({ kind: 'rendered', text: 'Authorized read-only explanation.', pendingContext: null }) } });
    const candidate = delivery.resolveNativeCandidate({ signal: AbortSignal.any([]), resolve: async () => ({ text: 'model candidate' }), copyMetadata: (_source, approved) => approved });
    if (fault === 'foreign-run' || fault === 'effects') { await assert.rejects(candidate); assert.equal(delivery.beforeNativeDeliver({ text: 'fallback' }, { kind: 'final' }), null); return; }
    const prepared = await candidate;
    if (fault === 'revoked') live = false;
    const output = delivery.beforeNativeDeliver(fault === 'mutated' ? { text: 'unapproved' } : prepared, { kind: 'final' });
    assert.equal(output !== null, fault !== 'revoked' && fault !== 'mutated');
    if (fault === 'duplicate') assert.equal(delivery.beforeNativeDeliver(prepared, { kind: 'final' }), null);
  });
}
for (const fault of ['none', 'foreign-request', 'foreign-subject', 'foreign-domain', 'main-source', 'revoked', 'mutation', 'duplicate', 'fallback'] as const) {
  test(`direct native read uses the shared mandatory Response gate: ${fault}`, async () => {
    let live = true;
    const controller = createSourceAdmissionController({ nativeDispatch: { requestId: 'direct-request', domain: 'jessica-vacuum', subject: 'reader' },
      assertCurrent() { assert(live); }, assertDomainOutcome() {}, now: () => Date.parse(settings.now) });
    const admission = controller.admit({ schemaVersion: 3, kind: 'benson.source-input', domain: 'jessica-vacuum', scope: 'read', request: 'status' });
    const binding = { authorityKind: 'native-dispatch', requestId: admission.requestId, domain: admission.domain, subject: admission.authority.subject };
    const source = { type: 'direct', executionMode: 'deterministic', agentId: 'jessica-vacuum', admission: binding };
    const response = () => createResponseV3Envelope({ messageCandidate: null }, { requestId: 'direct-request', source:
      fault === 'main-source' ? { type: 'main', agentId: 'main', runId: 'run' } : { ...source, admission: { ...binding,
        ...fault === 'foreign-subject' ? { subject: 'foreign' } : {},
        ...fault === 'foreign-domain' ? { domain: 'foreign' } : {} } }, results: [result()],
      lifecycle: { domainExecution: 'attempted', failure: null }, responsePolicy: { preferredMode: 'deterministic', allowedModes: ['deterministic'] } });
    const delivery = createDirectReadResponseDelivery({ mode: 'native-resolver', requestId: fault === 'foreign-request' ? 'foreign' : 'direct-request',
      agentId: 'jessica-vacuum', admission, assertCurrent() { assert(live); }, responseFor: response,
      presentation: { ...settings, renderDomainResult(value) { assert(value.content?.state === 'usable'); return { kind: 'rendered', text: value.content.text, pendingContext: boundedCopy(value.pendingContext) }; },
        assertResponseCurrent(value) { assert(live); assert.deepEqual(boundedCopy(value.source), boundedCopy(source)); assert.deepEqual(value.results, [result()]); } } });
    if (['foreign-request', 'foreign-subject', 'foreign-domain', 'main-source'].includes(fault)) {
      assert.throws(() => delivery.prepare({ text: 'candidate' })); assert.equal(delivery.beforeNativeDeliver({ text: 'fallback' }, { kind: 'final' }), null); return;
    }
    if (fault === 'fallback') {
      await assert.rejects(delivery.resolveNativeCandidate({ resolve: async () => ({ text: 'Fallback', isFallbackNotice: true }),
        copyMetadata: (_raw, approved) => approved }), /terminal_candidate_required/);
      assert.equal(delivery.snapshot().outcome, 'blocked');
      assert.equal(delivery.beforeNativeDeliver({ text: 'Fallback' }, { kind: 'final' }), null); return;
    }
    const prepared = delivery.prepare({ text: 'candidate' });
    if (fault === 'revoked') live = false;
    const payload = fault === 'mutation' ? { text: 'changed' } : prepared;
    const allowed = delivery.beforeNativeDeliver(payload, { kind: 'final' });
    assert.equal(allowed, fault === 'revoked' || fault === 'mutation' ? null : payload);
    assert.equal(delivery.beforeNativeDeliver(payload, { kind: 'final' }), null);
  });
}
const pending = (id: string) => ({ schemaVersion: 1, value: { question: `Question ${id}` },
  binding: { requesterId: 'reader', conversationId: id }, expiresAt: '2026-10-27T00:00:00Z' });
function result(domain = 'jessica-vacuum', overrides: Record<string, unknown> = {}): DomainResult {
  return validateDomainResult({ schemaVersion: 2, kind: 'benson.domain-result', executionMode: 'deterministic',
    domain, domainSchemaVersion: '1', operation: domain === 'reminder' ? 'list' : 'status',
    outcome: { status: 'success', disposition: 'handled' }, facts: { verified: true, verificationScope: ['read'], data: { complete: [1, 2, 3] } },
    evidence: { observations: [], gaps: [] }, warnings: [], failures: { domain: null, handling: null },
    effects: { status: 'none', refs: [], details: [], reconciliation: { required: false, reason: null } }, uncertainty: [], pendingContext: null,
    content: { state: 'usable', text: `Full ${domain} result.`, language: 'en' }, ...overrides });
}
function envelope(results: DomainResult[] = [], overrides: Record<string, unknown> = {}) {
  return createResponseV3Envelope({ messageCandidate: results.length ? null : { text: 'Ordinary reply.', language: 'en' } }, {
    requestId: 'request', source: { type: 'main', agentId: 'main', runId: 'run' }, results,
    lifecycle: { domainExecution: results.length ? 'attempted' : 'none', failure: null },
    responsePolicy: { preferredMode: 'pass_through', allowedModes: ['pass_through', 'deterministic', 'safe_failure'] }, ...overrides });
}
function options(expected: ResponseV3): ResponseV3Options {
  return { ...settings, assertResponseCurrent(value) { assert.deepEqual(value, expected); },
    renderDomainResult(value) { assert(value.content?.state === 'usable');
      return { kind: 'rendered', text: value.content.text, pendingContext: boundedCopy(value.pendingContext) }; } };
}
test('v3 has exact fields, bounded full results and all three discriminated sources', () => {
  const r = result();
  const admissions = [{ authorityKind: 'native-invocation', callId: 'call', domain: r.domain, subject: 'reader' },
    { inputId: 'input', sourceType: 'user', sourceRef: 'source', authorityRef: 'grant', authorityRevision: 'revision', domain: r.domain, subject: 'reader' }];
  for (const admission of admissions) {
    const v = envelope([r], { source: { type: 'direct', executionMode: 'deterministic', agentId: 'jessica-vacuum', admission } });
    assert.equal(v.results[0]?.executionMode, 'deterministic'); assert(!('runId' in v.source));
  }
  const a = envelope([result('jessica-vacuum', { executionMode: 'agentic' })],
    { source: { type: 'direct', executionMode: 'agentic', agentId: 'jessica-vacuum', runId: 'child' } });
  assert.equal(a.source.type, 'direct');
  assert.equal(envelope(Array.from({ length: 16 }, () => r)).results.length, 16);
  assert(Object.isFrozen(a.results[0]));
});
for (const mode of ['unknown-version', 'legacy-status', 'legacy-pending', 'legacy-provenance', 'mixed-result-version', 'extra-source',
  'too-many', 'direct-empty', 'direct-many', 'direct-mode', 'direct-domain', 'fake-no-run', 'zero-uncertain', 'bad-policy', 'byte-bound'] as const) {
  test(`strict v3 rejects ${mode}`, () => {
    const r = result(), v: Record<string, unknown> = JSON.parse(JSON.stringify(envelope([r])));
    if (mode === 'unknown-version') v.schemaVersion = 999;
    if (mode === 'legacy-status') v.status = 'success';
    if (mode === 'legacy-pending') v.pendingContext = null;
    if (mode === 'legacy-provenance') v.provenance = { completionCorrelated: true };
    if (mode === 'mixed-result-version') v.results = [r, { ...r, schemaVersion: 1 }];
    if (mode === 'extra-source') v.source = { type: 'main', agentId: 'main', runId: 'run', executionMode: 'agentic' };
    if (mode === 'too-many') v.results = Array.from({ length: 17 }, () => r);
    if (mode.startsWith('direct-') || mode === 'fake-no-run') {
      v.source = { type: 'direct', executionMode: 'deterministic', agentId: 'jessica-vacuum',
        admission: { authorityKind: 'native-invocation', callId: 'call', domain: mode === 'direct-domain' ? 'reminder' : r.domain, subject: 'reader' },
        ...mode === 'fake-no-run' ? { runId: 'fake' } : {} };
      if (mode === 'direct-empty') v.results = [];
      if (mode === 'direct-many') v.results = [r, r];
      if (mode === 'direct-mode') v.results = [result(r.domain, { executionMode: 'agentic' })];
    }
    if (mode === 'zero-uncertain') { v.results = []; v.lifecycle = { domainExecution: 'uncertain', failure: null }; }
    if (mode === 'bad-policy') v.responsePolicy = { preferredMode: 'pass_through', allowedModes: ['deterministic'] };
    if (mode === 'byte-bound') v.results = Array.from({ length: 16 }, () => ({ ...r, facts: { ...r.facts,
      data: { bulk: Array.from({ length: 32 }, () => 'x'.repeat(16384)) } } }));
    assert.throws(() => validateResponseV3Envelope(v));
  });
}
test('strict v2 reader/constructor and rendered v2 output retain compatibility', () => {
  assert.equal(RESPONSE_CONTRACT_VERSION, 2); assert.throws(() => validateResponseEnvelope(envelope()));
  const v2 = createResponseEnvelope({ messageCandidate: { text: 'Ordinary reply.', language: 'en' } }, {
    requestId: 'request', source: { type: 'main', agentId: 'main', runId: 'run' }, status: 'success', results: [], pendingContext: null,
    lifecycle: { domainExecution: 'none', failure: null }, provenance: { executionVerified: 'not_applicable', completionCorrelated: false },
    responsePolicy: { preferredMode: 'pass_through', allowedModes: ['pass_through'] } });
  assert.throws(() => validateResponseV3Envelope(v2));
  assert.deepEqual(controlResponse(v2, settings).rendered, controlResponse(envelope(), options(envelope())).rendered);
  assert.equal(controlResponse(envelope(), options(envelope())).rendered?.schemaVersion, 2);
});
test('all per-domain outcomes, full metadata and conflicting pending contexts survive attributed composition', () => {
  const statuses = ['success', 'failure', 'partial', 'unknown', 'clarification_required', 'not_applicable'] as const;
  const values = statuses.map((status, index) => result(index % 2 ? 'reminder' : 'jessica-vacuum', {
    outcome: { status, disposition: status === 'failure' ? 'failed' : 'handled' },
    facts: { verified: status === 'success' ? true : status === 'not_applicable' ? 'not_applicable' : status === 'unknown' ? 'unknown' : false,
      verificationScope: status === 'not_applicable' ? [] : ['read'], data: { allFacts: [index, status] } },
    warnings: [{ code: 'QUALIFIED', message: `Warning ${index}` }], uncertainty: status === 'unknown' ? [{ code: 'UNRESOLVED' }] : [],
    failures: { domain: status === 'failure' ? { code: 'FAILED' } : null, handling: null },
    pendingContext: status === 'clarification_required' || status === 'partial' ? pending(String(index)) : null,
    content: { state: 'usable', language: 'en', text: `${status}: complete facts and warning ${index}.` },
  }));
  const v = envelope(values), o = options(v); const controlled = controlResponse(v, o);
  assert.equal(controlled.rendered?.message, values.map((r, i) => `${i + 1}. ${r.content?.state === 'usable' ? r.content.text : ''}`).join('\n\n'));
  assert.equal(v.results.filter(r => r.pendingContext).length, 2); assert.equal('pendingContext' in v, false);
  assert.deepEqual(v.results.map(r => r.facts.data), values.map(r => r.facts.data));
});
test('candidate must equal complete authorized text; lifecycle failure cannot erase known results', () => {
  const r = result(), v = envelope([r]);
  const forged = { ...v, messageCandidate: { text: 'Everything succeeded.', language: 'en' } };
  assert.equal(controlResponse(forged, options(validateResponseV3Envelope(forged))).mode, 'deterministic');
  const exact = { ...v, messageCandidate: r.content?.state === 'usable' ? { text: r.content.text, language: 'en' } : null };
  assert.equal(controlResponse(exact, options(validateResponseV3Envelope(exact))).mode, 'pass_through');
  const failed = envelope([r], { lifecycle: { domainExecution: 'uncertain', failure: { code: 'LATE_RUN_ERROR' } } });
  const text = controlResponse(failed, options(failed)).rendered?.message; assert(text); assert(text.includes('may have had effects')); assert(text.includes('Full jessica-vacuum result.'));
  const zero = envelope([], { lifecycle: { domainExecution: 'uncertain', failure: { code: 'RUN_FAILED' } } });
  assert.match(controlResponse(zero, options(zero)).rendered?.message ?? '', /will not repeat it automatically/);
});
for (const mode of ['missing', 'false', 'async', 'foreign', 'incomplete', 'revoked', 'renderer-missing', 'renderer-async', 'renderer-throws',
  'unavailable', 'pending-mismatch', 'overflow', 'inactive-modes'] as const) {
  test(`Controller fails closed: ${mode}`, () => {
    const v = envelope([result(), result('reminder')]); const o: Record<string, unknown> = { ...options(v) }; let checks = 0;
    if (mode === 'missing') delete o.assertResponseCurrent;
    if (mode === 'false') o.assertResponseCurrent = () => false;
    if (mode === 'async') o.assertResponseCurrent = async () => {};
    if (mode === 'foreign') o.assertResponseCurrent = (r: ResponseV3) => assert.equal(r.requestId, 'foreign');
    if (mode === 'incomplete') o.assertResponseCurrent = (r: ResponseV3) => assert.equal(r.results.length, 3);
    if (mode === 'revoked') o.assertResponseCurrent = () => ++checks === 1;
    if (mode === 'renderer-missing') delete o.renderDomainResult;
    if (mode === 'renderer-async') o.renderDomainResult = async () => ({ kind: 'rendered', text: 'Async', pendingContext: null });
    if (mode === 'renderer-throws') o.renderDomainResult = () => { throw Error('Renderer failed'); };
    if (mode === 'unavailable') o.renderDomainResult = () => ({ kind: 'unsupported', reason: 'no_safe_content' });
    if (mode === 'pending-mismatch') o.renderDomainResult = () => ({ kind: 'rendered', text: 'Unbound question', pendingContext: pending('foreign') });
    if (mode === 'overflow') o.renderDomainResult = () => ({ kind: 'rendered', text: 'x'.repeat(4096), pendingContext: null });
    const raw = mode === 'inactive-modes' ? { ...v, responsePolicy: { preferredMode: 'response_model', allowedModes: ['response_model', 'main_continuation'] } } : v;
    assert.throws(() => Reflect.apply(controlResponse, undefined, [raw, o]));
  });
}
test('domain read owners preserve prepared text and refuse unsupported material qualifications', () => {
  for (const [domain, renderer] of [['jessica-vacuum', renderJessicaDomainResult], ['reminder', renderReminderDomainResult]] as const) {
    const r = result(domain, domain === 'jessica-vacuum' ? { facts: { verified: true, verificationScope: ['status_read'],
      data: { kind: 'status', state: 'docked', batteryLevel: 90, observedAt: '2026-10-25T23:59:00Z',
        sourceUpdatedAt: null, freshness: 'fresh', activeSegments: [], currentSegment: null } } } : {});
    assert.equal(renderer(r, settings).kind, 'rendered');
    assert.equal(renderer(result(domain, { warnings: [{ code: 'REQUIRES_DOMAIN_PRESENTATION' }] }), settings).kind, 'unsupported');
    assert.equal(renderer(result(domain, { content: { state: 'unavailable', reason: { code: 'UNAVAILABLE', detail: 'No wording' } } }), settings).kind, 'unsupported');
    assert.equal(renderer(r, { language: 'he' }).kind, 'unsupported');
  }
});
for (const mode of ['positive', 'handoff-revocation', 'duplicate', 'transport-unknown', 'reentry'] as const) {
  test(`Main v3 final binding: ${mode}`, async () => {
    const v = envelope([result()]), sink: unknown[] = []; let checks = 0; let nested: Promise<void> | undefined;
    const delivery = createMainResponseDelivery({ requestId: 'request', agentId: 'main', runId: () => 'run', assertCurrent: () => true,
      responseFor: () => v, presentation: { ...options(v), assertResponseCurrent(r) {
        assert.deepEqual(r, v); checks++;
        if (mode === 'reentry' && checks === 1) { nested = delivery.deliver({}, { kind: 'final' }); nested.catch(() => {}); }
        if (mode === 'handoff-revocation' && checks === 3) return false;
        return true;
      } }, deliver: async p => { sink.push(p); if (mode === 'transport-unknown') throw Error('ACK lost'); } });
    if (mode === 'handoff-revocation' || mode === 'transport-unknown') await assert.rejects(delivery.deliver({}, { kind: 'final' }));
    else await delivery.deliver({ text: 'Unapproved final', mediaUrl: 'forbidden' }, { kind: 'final' });
    if (nested) await assert.rejects(nested, /already_settled/);
    assert.equal(sink.length, mode === 'handoff-revocation' ? 0 : 1);
    assert.equal(delivery.snapshot().outcome, mode === 'transport-unknown' ? 'unknown' : mode === 'handoff-revocation' ? 'blocked' : 'delivered');
    await assert.rejects(delivery.deliver({}, { kind: 'final' }), /already_settled/);
    assert.equal(sink.length, mode === 'handoff-revocation' ? 0 : 1);
    if (sink.length) assert.deepEqual(sink, [{ text: 'Full jessica-vacuum result.' }]);
  });
}

type LegacyResultFixture = Record<string, unknown> & { domain: string; status: string; pendingContext: { expiresAt?: string } | null };
type LegacyPresentationCase = { language: 'en' | 'he'; expected: { exactText: string }; id: string; domain: string; result: LegacyResultFixture; validation: { expected: string } };
const presentationCorpus = JSON.parse(readFileSync(
  'integrations/openclaw/benson-routing/tests/fixtures/presentation-cases.json', 'utf8'));
const presentationCases: LegacyPresentationCase[] = presentationCorpus.cases;

describe('Legacy response and task contracts', () => {
  const policy = { allowedModes: ["deterministic", "safe_failure"], preferredMode: "deterministic" };
  const trustedLegacy = {
    taskId: "native:task/1",
    pendingBinding: { requesterId: "oren", conversationId: "whatsapp:+972/turn" },
    pendingExpiresAt: "2026-09-25T22:00:00+03:00",
  };
  const accepted = presentationCases.filter(item => item.validation.expected === "accept");

  function result(raw: LegacyResultFixture, taskId = "task-1") {
    return normalizeLegacyTaskResult(raw, { ...trustedLegacy, taskId,
      pendingExpiresAt: raw.domain === "jessica-vacuum" && raw.pendingContext
        ? raw.pendingContext.expiresAt : trustedLegacy.pendingExpiresAt });
  }
  function response(results: TaskResult[], status = results.length ? deriveResponseStatus(results) : "success") {
    return {
      schemaVersion: RESPONSE_CONTRACT_VERSION, requestId: "native-request-1",
      source: { type: "main", agentId: "main", runId: "main-run-1" },
      status, results, pendingContext: results.find((item) => item.pendingContext)?.pendingContext ?? null,
      messageCandidate: null, responsePolicy: policy,
      lifecycle: { domainExecution: results.length ? "attempted" : "none", failure: null },
      provenance: {
        executionVerified: results.length ? results.every((item) => item.verified) : "not_applicable",
        completionCorrelated: results.length > 0,
      },
    };
  }
  function plain(value: unknown) { return JSON.parse(JSON.stringify(value)); }

  test("accepted Jessica and Reminder legacy facts migrate losslessly", () => {
    assert.ok(accepted.some((item) => item.domain === "jessica"));
    assert.ok(accepted.some((item) => item.domain === "reminder"));
    for (const [index, item] of accepted.entries()) {
      const normalized = result(item.result, "native-task-" + index);
      assert.equal(normalized.schemaVersion, 1, item.id);
      assert.equal(normalized.domainSchemaVersion,
        item.domain === "jessica" ? "1" : "legacy-unversioned", item.id);
      for (const key of ["status", "domain", "operation", "verified", "data", "warnings", "error"] as const) {
        assert.deepEqual(plain(normalized[key]), item.result[key], item.id + ":" + key);
      }
      assert.deepEqual(plain(normalized.pendingContext?.value ?? null),
        item.result.pendingContext, item.id + ":pendingContext");
      assert.equal(normalized.messageCandidate, null);
      assert.ok(Object.isFrozen(normalized));
    }
  });

  test("legacy model payload cannot author route, trusted task link, verification, or version", () => {
    const legacy = accepted.find((item) => item.domain === "jessica")!.result;
    for (const field of ["taskId", "completionTarget", "responsePolicy", "provenance", "source"]) {
      assert.throws(() => result({ ...legacy, [field]: "forged" }), /legacy_result_shape/);
    }
    assert.throws(() => result({ ...legacy, schemaVersion: "future-2" }), /legacy_version_or_domain/);
    const normalized = result(legacy);
    assert.throws(() => validateTaskResultEnvelope({
      ...normalized, domainSchemaVersion: "future-2",
    }), /task_result_invalid/);
    assert.throws(() => result({ ...legacy, verified: false }), /task_result_invalid/);
    assert.throws(() => result({ ...legacy, warnings: ["not structured"] }), /task_result_invalid/);
    assert.throws(() => result({ ...legacy, data: () => "forged" }), /json_invalid_or_oversized/);
  });

  test("pending context retains exact value and requires trusted binding and expiry", () => {
    for (const item of accepted.filter((entry) => entry.result.pendingContext)) {
      assert.throws(
        () => normalizeLegacyTaskResult(item.result, { ...trustedLegacy, pendingBinding: null }),
        /legacy_pending_binding_required/,
      );
      assert.throws(
        () => normalizeLegacyTaskResult(item.result, { ...trustedLegacy, pendingExpiresAt: null }),
        /legacy_pending_binding_required/,
      );
      const normalized = result(item.result);
      assert.deepEqual(plain(normalized.pendingContext!.value), item.result.pendingContext);
      assert.deepEqual(plain(normalized.pendingContext!.binding), trustedLegacy.pendingBinding);
    }
  });

  test("trusted route separates executor and completion destination", () => {
    const route = createExecutionRoute({
      schemaVersion: 1, requestId: "request-1", executionOwner: "reminder-service",
      completionTarget: "CALLER", callerRunId: "main-run-1", responsePolicy: policy,
    });
    assert.deepEqual(completionRoute(route), {
      schemaVersion: 1, requestId: "request-1", executionOwner: "reminder-service",
      completionTarget: "CALLER", callerRunId: "main-run-1",
    });
    assert.throws(() => createExecutionRoute({ ...route, callerRunId: null }), /route_invalid/);
    assert.throws(() => createExecutionRoute({ ...route, completionTarget: "RESPONSE_CONTROLLER" }), /route_invalid/);
    assert.throws(() => createExecutionRoute({ ...route, recipient: "forged" }), /route_shape/);
    assert.throws(() => createExecutionRoute({ ...route, schemaVersion: 2 }), /route_invalid/);
  });

  test("response status preserves partial outcomes and per-result facts", () => {
    const success = result(accepted.find((item) => item.result.status === "success")!.result, "task-a");
    const failure = result(accepted.find((item) => item.result.status === "failure")!.result, "task-b");
    const mixed = [success, failure];
    assert.equal(deriveResponseStatus(mixed), "partial");
    const envelope = validateResponseEnvelope(response(mixed));
    assert.equal(envelope.status, "partial");
    assert.deepEqual(plain(envelope.results[1]?.error), plain(failure.error));
    assert.throws(() => validateResponseEnvelope(response(mixed, "success")), /response_results_invalid/);
    assert.throws(() => validateResponseEnvelope({
      ...response(mixed), provenance: { executionVerified: true, completionCorrelated: true },
    }), /response_results_invalid/);
    assert.throws(() => deriveResponseStatus(Array(MAX_RESPONSE_RESULTS + 1).fill(success)), /response_results_count/);
    assert.throws(() => validateResponseEnvelope(response([success, success])), /duplicate_task_result/);
  });

  test("Main-only conversation uses explicit not-applicable execution verification", () => {
    const mainOnly = response([]);
    assert.deepEqual(validateResponseEnvelope(mainOnly)!.results, []);
    assert.throws(() => validateResponseEnvelope({
      ...mainOnly, provenance: { executionVerified: true, completionCorrelated: false },
    }), /no_domain_result_invalid/);
    assert.throws(() => validateResponseEnvelope({
      ...mainOnly, source: { type: "direct", agentId: "jessica-vacuum", runId: "run" },
    }), /no_domain_result_invalid/);
  });

  test("agent response input cannot supply trusted route, source, policy, or provenance", () => {
    const trusted = response([]);
    const { messageCandidate: unused, schemaVersion: ignored, ...control } = trusted;
    const envelope = createResponseEnvelope({
      messageCandidate: { text: "Hello.", language: "en" },
    }, control);
    assert.equal(envelope.messageCandidate?.text, "Hello.");
    for (const field of ["requestId", "source", "responsePolicy", "provenance", "results", "status"]) {
      assert.throws(() => createResponseEnvelope({
        messageCandidate: null, [field]: "forged",
      }, control), /response_candidate_shape/);
    }
    assert.throws(() => validateResponseEnvelope({ ...envelope, schemaVersion: 1 }), /response_invalid/);
  });

  test("rendered output is bounded and rejects unversioned authority claims", () => {
    assert.equal(validateRenderedOutput({ schemaVersion: 2, message: "Done." }).message, "Done.");
    assert.throws(() => validateRenderedOutput({ schemaVersion: 1, message: "Done." }), /rendered_invalid/);
    assert.throws(() => validateRenderedOutput({ schemaVersion: 2, message: "x".repeat(MAX_RENDERED_TEXT + 1) }), /rendered_invalid/);
    assert.throws(() => validateRenderedOutput({ schemaVersion: 2, message: "Done.", verified: true }), /rendered_shape/);
  });


  test("Reminder pending continuation keeps exact context and rejects foreign or expired binding", () => {
    const raw = accepted.find((item) => item.id === "reminder-clarification-exact-context-en")!.result;
    const normalized = result(raw);
    assert.deepEqual(plain(normalized.pendingContext!.value), raw.pendingContext);
    assert.deepEqual(plain(assertPendingContextBinding(normalized.pendingContext,
      trustedLegacy.pendingBinding, new Date("2026-09-25T18:00:00Z")).value), raw.pendingContext);
    assert.throws(() => assertPendingContextBinding(normalized.pendingContext,
      { requesterId: "maya", conversationId: trustedLegacy.pendingBinding.conversationId },
      new Date("2026-09-25T18:00:00Z")), /pending_binding_or_expiry/);
    assert.throws(() => assertPendingContextBinding(normalized.pendingContext,
      trustedLegacy.pendingBinding, new Date("2026-09-25T20:00:00Z")), /pending_binding_or_expiry/);
  });

  // R02: new consumers use only this family; legacy v1/v2 readers above are retained
  // for an explicit future cutover, never silently promoted to the new protocol.
});

describe('Native Main and direct response envelopes', () => {
  const accepted = new Map(presentationCases.filter((item) => item.validation.expected === 'accept')
    .map((item) => [item.id, item.result]));
  const responsePolicy = { allowedModes: ['deterministic', 'safe_failure'], preferredMode: 'deterministic' };
  const requestId = 'native-request-s08';
  const callerRunId = 'native-main-caller-s08';
  const parentSession = { sessionKey: 'agent:main:oren', sessionId: 'parent-session' };
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
  function result(id: string, taskId: string, messageCandidate: unknown = null) {
    const raw = accepted.get(id);
    assert.ok(raw, id);
    return normalizeLegacyTaskResult(raw, { taskId,
      pendingBinding: raw.pendingContext ? { requesterId: 'oren', conversationId: parentSession.sessionKey } : null,
      pendingExpiresAt: raw.pendingContext?.expiresAt ??
        (raw.pendingContext ? '2026-09-25T22:00:00+03:00' : null) }, messageCandidate);
  }
  function completion(domainResult: TaskResult, childRunId: string, destination = 'CALLER',
    parentRunId = destination === 'CALLER' ? callerRunId : null) {
    const executionOwner = domainResult.domain === 'reminder' ? 'reminder-service' : 'jessica-vacuum';
    const commitment = { requestId, sessionId: parentSession.sessionId,
      owner: destination === 'CALLER' ? 'main' : executionOwner, phase: 'committed' };
    const binding = bindNativeCompletion({ commitment, sourceTurnId: requestId,
      parentSessionKey: parentSession.sessionKey, parentSessionId: parentSession.sessionId,
      parentRunId, childRunId, childSessionKey: `agent:${executionOwner}:subagent:${childRunId}`,
      executionOwner, completionTarget: destination });
    return { binding, admission: { schemaVersion: 1, requestId, childRunId,
      taskId: domainResult.taskId, destination, callerRunId: binding.callerRunId,
      result: domainResult } };
  }
  function main(completions: unknown[], lifecycle: { domainExecution: string; failure: object | null } = { domainExecution: completions.length ? 'attempted' : 'none',
    failure: null }) {
    return { requestId, source: { type: 'main', agentId: 'main', runId: 'native-finalization-run' },
      parentSession, completions, lifecycle, responsePolicy };
  }
  function direct(domainResult: TaskResult, childRunId: string) {
    const completed = completion(domainResult, childRunId, 'RESPONSE_CONTROLLER');
    return { completed, trusted: { requestId, parentSession,
      source: { type: 'direct', agentId: completed.binding.executionOwner, runId: childRunId },
      responsePolicy } };
  }

  test('Main-only success needs positive no-domain proof; terminal failure needs native fact', () => {
    const candidate = { text: 'Hello.', language: 'en' };
    const conversation = createMainResponseEnvelope({ messageCandidate: candidate }, main([]));
    assert.equal(conversation.status, 'success');
    assert.deepEqual(conversation.results, []);
    assert.deepEqual(plain(conversation.lifecycle), { domainExecution: 'none', failure: null });
    assert.equal(conversation.provenance.executionVerified, 'not_applicable');
    const failure = createMainResponseEnvelope({ messageCandidate: null }, main([], {
      domainExecution: 'uncertain', failure: { code: 'RESULT_UNAVAILABLE' },
    }));
    assert.equal(failure.status, 'failure');
    assert.equal(failure.provenance.executionVerified, false);
    assert.deepEqual(failure.results, []);
    assert.throws(() => createMainResponseEnvelope({ messageCandidate: null }, main([], {
      domainExecution: 'attempted', failure: null,
    })), /no_domain_result_invalid/);
    assert.throws(() => validateResponseEnvelope({ ...conversation, schemaVersion: 1 }), /response_invalid/);
  });

  test('Direct terminal failure remains a native failure without a fabricated result', () => {
    const envelope = createDirectFailureResponseEnvelope({ requestId, parentSession,
      source: { type: 'direct', agentId: 'jessica-vacuum', runId: 'failed-child' },
      responsePolicy, lifecycle: { domainExecution: 'uncertain', failure: { code: 'CHILD_RESULT_INVALID' } },
    });
    assert.equal(envelope.status, 'failure');
    assert.deepEqual(envelope.results, []);
    assert.equal(envelope.provenance.executionVerified, false);
  });

  test('direct completion normalizes one authoritative result without Main', () => {
    const domainResult = result('reminder-create-notification-intent-en', 'native-task-direct',
      { text: 'I created the reminder.', language: 'en' });
    const { completed, trusted } = direct(domainResult, 'native-reminder-child');
    const envelope = createDirectResponseEnvelope(completed, trusted);
    assert.deepEqual(plain(envelope.source), trusted.source);
    assert.equal(envelope.requestId, requestId);
    assert.equal(envelope.status, domainResult.status);
    assert.deepEqual(plain(envelope.results), [plain(domainResult)]);
    assert.deepEqual(plain(envelope.messageCandidate), plain(domainResult.messageCandidate));
    assert.deepEqual(plain(envelope.responsePolicy), responsePolicy);
    assert.deepEqual(plain(envelope.provenance), {
      executionVerified: true, completionCorrelated: true });
    assert.equal(plain(envelope.results[0]?.data).transport.deliveries[0].status, 'pending');
    const withoutCandidate = result('jessica-status-read-en', 'native-task-no-candidate');
    const fallback = direct(withoutCandidate, 'native-jessica-child');
    assert.equal(createDirectResponseEnvelope(fallback.completed, fallback.trusted).messageCandidate, null);
  });

  test('accepted S07 Completion Control output feeds both S08 destinations unchanged', () => {
    const domainResult = result('jessica-status-read-en', 'native-task');
    for (const destination of ['CALLER', 'RESPONSE_CONTROLLER']) {
      const { binding } = completion(domainResult, `native-child-${destination}`, destination);
      const commitment = { requestId, sessionId: parentSession.sessionId,
        owner: destination === 'CALLER' ? 'main' : 'jessica-vacuum', phase: 'committed' };
      const admitted = validateNativeCompletion({ binding, commitment,
        parentSession, child: { runId: binding.childRunId, childSessionKey: binding.childSessionKey,
          requesterSessionKey: binding.parentSessionKey, requesterTurnRunId: binding.parentRunId,
          agentId: 'jessica-vacuum', execution: { status: 'terminal', outcome: { status: 'ok' } } },
        task: { taskId: domainResult.taskId, runId: binding.childRunId,
          childSessionKey: binding.childSessionKey, agentId: 'jessica-vacuum',
          runtime: 'subagent', status: 'running' }, result: domainResult });
      const completed = { binding, admission: admitted };
      const envelope = destination === 'CALLER' ?
        createMainResponseEnvelope({ messageCandidate: null }, main([completed])) :
        createDirectResponseEnvelope(completed, { requestId, parentSession,
          source: { type: 'direct', agentId: 'jessica-vacuum', runId: binding.childRunId },
          responsePolicy });
      assert.deepEqual(plain(envelope.results), [plain(domainResult)]);
      assert.equal(envelope.provenance.completionCorrelated, true);
    }
  });

  test('direct clarification and failure preserve pending binding and error truth', () => {
    for (const [id, status] of [
      ['jessica-clarification-exact-context-he', 'clarification_required'],
      ['reminder-update-partial-failure-he', 'failure'],
    ] as const) {
      const domainResult = result(id, `task-${status}`);
      const { completed, trusted } = direct(domainResult, `child-${status}`);
      const envelope = createDirectResponseEnvelope(completed, trusted);
      assert.equal(envelope.status, status);
      assert.deepEqual(plain(envelope.results), [plain(domainResult)]);
      assert.deepEqual(plain(envelope.pendingContext), plain(domainResult.pendingContext));
      assert.deepEqual(plain(envelope.results[0]!.error), plain(domainResult.error));
      assert.equal(envelope.provenance.executionVerified, domainResult.verified);
      assert.equal(envelope.provenance.completionCorrelated, true);
    }
  });

  test('Main aggregates later caller runs in one owning session without losing facts', () => {
    const domainResults = [
      result('jessica-maintenance-warning-en', 'task-jessica-warning'),
      result('reminder-update-partial-failure-he', 'task-reminder-failure'),
      result('jessica-clarification-exact-context-he', 'task-jessica-pending'),
    ];
    const completions = domainResults.map((item, index) =>
      completion(item, `child-${index}`, 'CALLER', `earlier-main-run-${index}`));
    const candidate = { text: 'I checked the tasks.', language: 'en' };
    const envelope = createMainResponseEnvelope({ messageCandidate: candidate }, main(completions));
    assert.equal(envelope.status, 'partial');
    assert.deepEqual(plain(envelope.results), domainResults.map(plain));
    assert.deepEqual(plain(envelope.pendingContext), plain(domainResults[2]!.pendingContext));
    assert.deepEqual(plain(envelope.provenance), { executionVerified: false, completionCorrelated: true });
    assert.deepEqual(plain(envelope.messageCandidate), candidate);
    assert.ok(envelope.results[0]!.warnings.length > 0);
    assert.ok(envelope.results[1]!.error);
    assert.equal(envelope.results[0]!.domainSchemaVersion, '1');
    assert.equal(envelope.results[1]!.domainSchemaVersion, 'legacy-unversioned');
    assert.deepEqual(plain(validateResponseEnvelope(envelope)), plain(envelope));
    assert.throws(() => validateResponseEnvelope({ ...envelope, status: 'success' }),
      /response_results_invalid/);
  });

  test('later infrastructure failure keeps a verified result and marks the workflow partial', () => {
    const first = completion(result('jessica-status-read-en', 'task-before-failure'), 'child-before-failure');
    const envelope = createMainResponseEnvelope({ messageCandidate: null }, main([first], {
      domainExecution: 'uncertain', failure: { code: 'LATER_COMPLETION_UNAVAILABLE' },
    }));
    assert.equal(envelope.status, 'partial');
    assert.equal(envelope.results[0]!.taskId, 'task-before-failure');
    assert.equal(envelope.lifecycle.failure?.code, 'LATER_COMPLETION_UNAVAILABLE');
    assert.throws(() => validateResponseEnvelope({ ...envelope, status: 'success' }),
      /response_results_invalid/);
  });

  test('one through sixteen independent completions share the same contract', () => {
    for (const count of [1, 3, MAX_RESPONSE_RESULTS]) {
      const completions = Array.from({ length: count }, (_, index) =>
        completion(result('jessica-status-read-en', `task-${index}`), `child-${index}`));
      const envelope = createMainResponseEnvelope({ messageCandidate: null }, main(completions));
      assert.equal(envelope.results.length, count);
      assert.equal(envelope.status, 'success');
      assert.equal(envelope.provenance.completionCorrelated, true);
      assert.deepEqual(envelope.results.map((item) => item.taskId),
        Array.from({ length: count }, (_, index) => `task-${index}`));
    }
    const overflow = Array.from({ length: MAX_RESPONSE_RESULTS + 1 }, (_, index) =>
      completion(result('jessica-status-read-en', `task-${index}`), `child-${index}`));
    assert.throws(() => createMainResponseEnvelope({ messageCandidate: null }, main(overflow)),
      /response_completions_count/);
  });

  test('Main candidate cannot author mode, source, correlation or an all-success aggregate', () => {
    const success = completion(result('jessica-status-read-en', 'task-a'), 'child-a');
    const failure = completion(result('reminder-update-partial-failure-he', 'task-b'), 'child-b');
    const trusted = main([success, failure]);
    assert.equal(createMainResponseEnvelope({ messageCandidate: null }, trusted).status, 'partial');
    for (const field of ['status', 'requestId', 'source', 'results', 'responsePolicy', 'provenance',
      'completionCorrelated', 'allowedModes']) {
      assert.throws(() => createMainResponseEnvelope({ messageCandidate: null, [field]: 'forged' },
        trusted), /response_candidate_shape/);
    }
    assert.throws(() => createMainResponseEnvelope({ messageCandidate: null },
      { ...trusted, lifecycle: { domainExecution: 'none', failure: null } }), /response_results_invalid/);
    assert.throws(() => createMainResponseEnvelope({ messageCandidate: null },
      { ...trusted, provenance: { completionCorrelated: true } }), /main_finalization_shape/);
  });

  test('foreign, contradictory, duplicate and ambiguous completions fail closed', () => {
    const first = completion(result('jessica-status-read-en', 'task-first'), 'child-first');
    const second = completion(result('reminder-find-zero-he', 'task-second'), 'child-second');
    const candidate = { messageCandidate: null };
    for (const changed of [
      { ...first, binding: { ...first.binding, requestId: 'foreign-request' } },
      { ...first, binding: { ...first.binding, parentSessionId: 'replaced-session' } },
      { ...first, binding: { ...first.binding, parentRunId: 'foreign-caller' } },
      { ...first, admission: { ...first.admission, requestId: 'foreign-request' } },
      { ...first, admission: { ...first.admission, destination: 'RESPONSE_CONTROLLER' } },
      { ...first, admission: { ...first.admission, callerRunId: 'foreign-caller' } },
      { ...first, admission: { ...first.admission, taskId: 'forged-task' } },
      { ...first, admission: { ...first.admission, schemaVersion: 2 } },
      { ...first, admission: { ...first.admission, responsePolicy } },
    ]) assert.throws(() => createMainResponseEnvelope(candidate, main([changed])));
    assert.throws(() => createMainResponseEnvelope(candidate,
      main([first, { ...second, binding: { ...second.binding, childRunId: first.binding.childRunId },
        admission: { ...second.admission, childRunId: first.binding.childRunId } }])),
    /duplicate_completion_run/);
    assert.throws(() => createMainResponseEnvelope(candidate,
      main([first, { ...second, admission: { ...second.admission, taskId: first.admission.taskId,
        result: { ...second.admission.result, taskId: first.admission.taskId } } }])),
    /duplicate_task_result/);
    const pendingA = completion(result('jessica-clarification-exact-context-he', 'pending-a'), 'pending-child-a');
    const pendingB = completion(result('reminder-clarification-exact-context-en', 'pending-b'), 'pending-child-b');
    assert.throws(() => createMainResponseEnvelope(candidate, main([pendingA, pendingB])),
      /response_pending_ambiguous/);
    const directCompletion = direct(first.admission.result, first.binding.childRunId);
    for (const changed of [
      { ...directCompletion.trusted, requestId: 'foreign-request' },
      { ...directCompletion.trusted, parentSession: { ...parentSession, sessionId: 'replaced-session' } },
      { ...directCompletion.trusted,
        source: { ...directCompletion.trusted.source, runId: 'foreign-run' } },
      { ...directCompletion.trusted,
        source: { ...directCompletion.trusted.source, agentId: 'reminder-service' } },
    ]) assert.throws(() => createDirectResponseEnvelope(directCompletion.completed, changed));
    assert.throws(() => createDirectResponseEnvelope(first, directCompletion.trusted),
      /completion_binding_mismatch/);
  });
});

describe('Granted source admission and no-Run contracts', () => {
  const facts = validateResult(presentationCases.find(item => item.id === 'jessica-status-read-en')!.result, null, new Date(presentationCorpus.fixedClock.now));
  assert(facts.data && 'observedAt' in facts.data && typeof facts.data.observedAt === 'string');
  const epoch = Date.parse(facts.data.observedAt);
  const clone = (value: unknown) => JSON.parse(JSON.stringify(value));
  function input(type = "ha") {
    return { schemaVersion: 1, kind: "benson.source-input",
      source: { type, ref: "fixture-source", inputId: "fixture-input-1" },
      domain: "jessica-vacuum", scope: "read", request: "fixture observation" };
  }
  function fixture(raw = input(), overrides: Partial<GrantedSourceDependencies> = {}) {
    const state = { time: epoch, live: true, domainAllowed: true, calls: 0,
      grant: { inputId: raw.source.inputId, sourceType: raw.source.type, sourceRef: raw.source.ref,
        domain: raw.domain, subject: "fixture-source-principal", authorityRef: "fixture-authority-1",
        authorityRevision: "fixture-revision-1", scopes: ["read", "notify"], expiresAt: epoch + 60000,
        status: "active", cancelled: false, replayState: "fresh", commitment: "uncommitted" } };
    const dependencies = { now: () => state.time, readAuthority: () => state.grant,
      assertCurrent: () => { assert.equal(state.live, true, "fixture owner closed"); },
      assertDomainOutcome: (outcome: NoRunOutcome) => {
        state.calls++;
        assert.equal(state.domainAllowed, true, "fixture domain denied");
        if (outcome.evidence.facts !== null) validateResult(outcome.evidence.facts, null, new Date(state.time));
      }, ...overrides };
    return { state, dependencies, controller: createSourceAdmissionController(dependencies), raw };
  }
  function outcome(admission: SourceAdmission, disposition: NoRunOutcome["disposition"] = "handled"): Extract<NoRunOutcome, {schemaVersion: 1}> {
    return { schemaVersion: 1, kind: "benson.no-run",
      admission: { inputId: admission.source.inputId, sourceType: admission.source.type,
        sourceRef: admission.source.ref, authorityRef: admission.authority.ref,
        authorityRevision: admission.authority.revision, domain: admission.domain,
        subject: admission.authority.subject }, disposition,
      evidence: { ref: "fixture-evidence", observedAt: new Date(epoch).toISOString(), freshness: "fresh", facts: clone(facts) },
      effects: { status: "none", refs: [] }, reconciliation: { required: false, reason: null },
      notification: null, error: ["failed", "unresolved", "rejected"].includes(disposition)
        ? { code: "fixture_failure", message: "fixture outcome", retryable: false } : null };
  }
  function notification() {
    return { identity: "fixture-business-notification", policyRevision: "fixture-policy-1",
      evidenceRef: "fixture-evidence", route: { recipient: "fixture-recipient", channel: "fixture-channel",
        accountId: "fixture-account", target: "fixture-target" }, content: "Fixture observation only." };
  }

  test("source contract supports each source class without granting native authority", () => {
    for (const type of ["user", "ha", "automation"]) {
      const f = fixture(input(type));
      const admitted = f.controller.admit(f.raw);
      assert.equal(admitted.source.type, type);
      assert.equal(admitted.request, f.raw.request);
      assert.equal(admitted.authority.subject, f.state.grant.subject);
      assert.ok(Object.isFrozen(admitted.authority));
      f.controller.assertCurrent(admitted);
      assert.equal(f.state.calls, 0);
      assert.equal("dispatch" in f.controller, false);
    }
    const f = fixture();
    const one = f.controller.admit(f.raw);
    f.state.grant.inputId = "fixture-input-2";
    const two = f.controller.admit({ ...f.raw, source: { ...f.raw.source, inputId: "fixture-input-2" } });
    assert.equal(one.request, two.request);
    assert.notEqual(one.source.inputId, two.source.inputId);
    assert.throws(() => f.controller.assertCurrent(one), /source_grant_rejected/);
  });

  test("missing, forged, foreign, stale, revoked and uncertain grants reject before domain handling", () => {
    for (const mutation of [
      { status: "untrusted" }, { status: "revoked" }, { status: "unresolved" }, { expiresAt: epoch },
      { sourceType: "user" }, { sourceRef: "foreign" }, { inputId: "foreign" }, { domain: "reminder" },
      { scopes: ["action"] }, { scopes: ["read", "read"] }, { scopes: ["unknown"] },
      { cancelled: true }, { replayState: "duplicate" }, { replayState: "recovery" },
      { replayState: "unknown" }, { commitment: "claimed" }, { commitment: "unknown" },
    ]) {
      const f = fixture();
      Object.assign(f.state.grant, mutation);
      assert.throws(() => f.controller.admit(f.raw), /source_grant_rejected/, JSON.stringify(mutation));
      assert.equal(f.state.calls, 0);
    }
    for (const missing of [null, {}, { authorityRef: "caller-supplied" }]) {
      const f = fixture(); const { controller } = fixture(input(), { readAuthority: () => missing });
      assert.throws(() => controller.admit(f.raw), /source_contract_shape/);
    }
    assert.throws(() => Reflect.apply(createSourceAdmissionController, undefined, [{}]), /dependencies_unavailable/);
  });

  test("closed source schema, bounds and admission branding reject forged entry paths", () => {
    const f = fixture();
    for (const bad of [
      { ...f.raw, schemaVersion: 2 }, { ...f.raw, kind: "benson.no-run" },
      { ...f.raw, authority: f.state.grant }, { ...f.raw, requesterSenderId: "forged" },
      { ...f.raw, scope: "exec" }, { ...f.raw, request: "א".repeat(4097) },
      { ...f.raw, source: { ...f.raw.source, type: "operator" } },
      { ...f.raw, source: { ...f.raw.source, jobId: "forged" } },
    ]) assert.throws(() => f.controller.admit(bad));
    const getter = { ...f.raw };
    Object.defineProperty(getter, "request", { get() { assert.fail("must not evaluate a getter"); } });
    assert.throws(() => f.controller.admit(getter), /source_contract_shape/);
    const handle = f.controller.admit(f.raw);
    assert.throws(() => f.controller.assertCurrent(clone(handle)), /source_admission_unowned/);
    assert.throws(() => fixture().controller.assertCurrent(handle), /source_admission_unowned/);
    f.state.live = false;
    assert.throws(() => f.controller.assertCurrent(handle), /owner closed/);
  });

  test("each no-Run disposition preserves the original admission and uses the existing domain evidence validator", () => {
    for (const disposition of NO_RUN_DISPOSITIONS) {
      const f = fixture(); const handle = f.controller.admit(f.raw);
      const raw = outcome(handle, disposition);
      const result = f.controller.validateOutcome(handle, raw);
      assert.deepEqual(clone(result), raw);
      assert.ok(Object.isFrozen(result.evidence.facts));
      assert.equal(f.state.calls, 1);
      assert.equal("runId" in result, false);
      assert.equal("taskId" in result, false);
      assert.throws(() => validateTaskResultEnvelope(result));
      assert.throws(() => validateResponseEnvelope(result));
    }
  });

  test("no-Run rejects bad correlation, versions, evidence, effects and notifications", () => {
    const f = fixture(); const handle = f.controller.admit(f.raw);
    const valid = outcome(handle);
    for (const key of Object.keys(valid.admission)) {
      assert.throws(() => f.controller.validateOutcome(handle,
        { ...valid, admission: { ...valid.admission, [key]: "foreign" } }), /no_run_admission_mismatch/);
    }
    for (const bad of [
      { ...valid, schemaVersion: 2 }, { ...valid, disposition: "success" },
      { ...valid, runId: "fake" }, { ...valid, evidence: { ...valid.evidence, freshness: "unknown" } },
      { ...valid, evidence: { ...valid.evidence, observedAt: "bad timestamp" } },
      { ...valid, evidence: { ...valid.evidence, facts: null } },
      { ...valid, effects: { status: "known", refs: [] } },
      { ...valid, effects: { status: "possible", refs: ["effect"] } },
      { ...valid, effects: { status: "known", refs: Array.from({ length: 17 }, (_, i) => `effect-${i}`) } },
      { ...valid, error: { code: "unexpected", message: "bad", retryable: false } },
      { ...valid, notification: { ...notification(), content: "x".repeat(4097) } },
      { ...valid, notification: { ...notification(), evidenceRef: "foreign" } },
      { ...valid, notification: { ...notification(), route: { ...notification().route, admin: true } } },
      { ...valid, disposition: "suppressed", notification: notification() },
    ]) assert.throws(() => f.controller.validateOutcome(handle, bad));
    const invalidDomainFacts = clone(valid);
    invalidDomainFacts.evidence.facts.verified = false;
    assert.throws(() => f.controller.validateOutcome(handle, invalidDomainFacts));
    f.state.domainAllowed = false;
    assert.throws(() => f.controller.validateOutcome(handle, valid), /domain denied/);
  });

  test("exception, timeout, restart and reasoning-required contracts retain possible effects for reconciliation", () => {
    const f = fixture(); const handle = f.controller.admit(f.raw);
    for (const cause of ["exception", "timeout", "restart", "reasoning-required"]) {
      const raw = outcome(handle, cause === "reasoning-required" ? cause : "unresolved");
      raw.effects = { status: "possible", refs: ["fixture-original-operation"] };
      raw.reconciliation = { required: true, reason: cause };
      raw.evidence = { ref: null, observedAt: null, freshness: "unknown", facts: null };
      const result = f.controller.validateOutcome(handle, raw);
      assert.deepEqual(clone(result.effects), raw.effects);
      assert.deepEqual(clone(result.reconciliation), raw.reconciliation);
      assert.equal(result.notification, null);
      assert.throws(() => f.controller.validateOutcome(handle,
        { ...raw, reconciliation: { required: false, reason: null } }), /no_run_reconciliation_invalid/);
    }
  });

  test("authority is checked again after an await and after domain validation; notification needs its own scope", async () => {
    for (const mutation of [{ cancelled: true }, { status: "revoked" }, { authorityRevision: "replaced" },
      { subject: "rebound" }, { expiresAt: epoch }]) {
      const f = fixture(); const handle = f.controller.admit(f.raw);
      await Promise.resolve(); Object.assign(f.state.grant, mutation);
      assert.throws(() => f.controller.validateOutcome(handle, outcome(handle)), /source_grant/);
    }
    const f = fixture(); const handle = f.controller.admit(f.raw);
    const raw = { ...outcome(handle), notification: notification() };
    assert.deepEqual(clone(f.controller.validateOutcome(handle, raw).notification), raw.notification);
    // A first eligible warning may accompany no-change; preventing reissue belongs
    // to the domain's eligibility/claim assertion, not a blanket disposition rule.
    assert.deepEqual(clone(f.controller.validateOutcome(handle,
      { ...raw, disposition: "no-change" }).notification), raw.notification);
    f.state.grant.scopes = ["read"];
    assert.throws(() => f.controller.validateOutcome(handle, raw), /source_notification_scope_missing/);
    let grant: {status: string};
    const racing = fixture(input(), { assertDomainOutcome: () => { grant.status = "revoked"; } });
    grant = racing.state.grant;
    const racingHandle = racing.controller.admit(racing.raw);
    assert.throws(() => racing.controller.validateOutcome(racingHandle, outcome(racingHandle)), /source_grant_rejected/);
  });

  test("async or negative authority assertions fail closed without unhandled rejection", async () => {
    for (const overrides of [{ assertCurrent: () => false }, { assertCurrent: async () => { throw new Error("expired"); } },
      { readAuthority: async () => { throw new Error("unavailable"); } }, { now: async () => epoch }]) {
      const f = fixture(input(), overrides);
      assert.throws(() => f.controller.admit(f.raw), /source_authority/);
    }
    for (const assertion of [() => false, async () => { throw new Error("denied"); }]) {
      const f = fixture(input(), { assertDomainOutcome: assertion });
      const handle = f.controller.admit(f.raw);
      assert.throws(() => f.controller.validateOutcome(handle, outcome(handle)), /source_authority/);
    }
    await new Promise((resolve) => setImmediate(() => resolve(undefined)));
  });

  test("no-Run carrier bounds and freshness reject malformed or future evidence", () => {
    const f = fixture(); const handle = f.controller.admit(f.raw);
    const raw = outcome(handle);
    const oversized = clone(raw);
    oversized.evidence.facts = { values: Array.from({ length: 20 }, () => "x".repeat(16384)) };
    assert.throws(() => f.controller.validateOutcome(handle, oversized), /json_bytes_exceeded/);
    const deep = clone(raw);
    let cursor = deep.evidence.facts;
    for (let i = 0; i < 17; i++) { cursor.next = {}; cursor = cursor.next; }
    assert.throws(() => f.controller.validateOutcome(handle, deep), /json_too_deep/);
    const sparse = clone(raw); sparse.effects.refs = Array(2);
    assert.throws(() => f.controller.validateOutcome(handle, sparse), /json_array_invalid/);
    const future = clone(raw);
    future.evidence.observedAt = new Date(epoch + 1).toISOString();
    assert.throws(() => f.controller.validateOutcome(handle, future), /source_evidence_in_future/);
    const stale = clone(raw);
    stale.evidence.facts.data.freshness = "stale";
    assert.throws(() => f.controller.validateOutcome(handle, stale));
  });

});

describe('Native no-Run result and catalog projection', () => {
  function fixture(disposition: NoRunOutcome['disposition']) {
    const controller = createSourceAdmissionController({ invocation: {callId: 'read-call', domain: 'future-domain', subject: 'reader'},
      now: () => Date.parse(settings.now), assertCurrent() {}, assertDomainOutcome() {} });
    const admission = controller.admit({schemaVersion: 2, kind: 'benson.source-input', domain: 'future-domain', scope: 'read', request: 'read'});
    const failed = disposition === 'failed' || disposition === 'rejected', unknown = disposition === 'unresolved';
    const notApplicable = disposition === 'reasoning-required';
    const outcome = {schemaVersion: 2, kind: 'benson.no-run', disposition, admission: {authorityKind: 'native-invocation',
      callId: 'read-call', domain: 'future-domain', subject: 'reader'}, evidence: {ref: 'read-call', observedAt: settings.now,
      freshness: 'fresh', facts: {value: 7}}, effects: {status: 'none', refs: []}, reconciliation: {required: false, reason: null},
      notification: null, error: failed || unknown ? {code: 'READ_DENIED', message: 'read unavailable', retryable: false} : null};
    let renders = 0;
    const response = controlReadResponse(outcome, {controller, admission, renderOutcome() {
      renders++; return {schemaVersion: 2, message: 'Verified: 7'};
    }});
    assert.equal(renders, disposition === 'suppressed' || notApplicable ? 0 : 1);
    return createNoRunDomainResult(response, { controller, admission, language: 'en', normalizeFacts: data => ({
      domain: 'future-domain', domainSchemaVersion: '1', operation:'read',
      status: failed ? 'failure' : unknown ? 'unknown' : notApplicable ? 'not_applicable' : 'success',
      verified: notApplicable ? 'not_applicable' : !failed && !unknown,
      verificationScope: failed || unknown || notApplicable ? [] : ['read'], data, warnings: [], error: failed ? {code:'READ_DENIED'} : null,
      effects: [], uncertainty: unknown ? [{reason:'read unavailable'}] : [], pendingContext: null }) });
  }
  test('native JSON and catalog retain every no-Run disposition without added authority', () => {
    for (const disposition of NO_RUN_DISPOSITIONS) {
      const value = fixture(disposition), native = jsonResult(value);
      const text = native.content[0];
      assert(text?.type === 'text');
      assert.deepEqual(JSON.parse(text.text), JSON.parse(JSON.stringify(value)));
      assert.deepEqual(native.details, value);
      assert(Check(DOMAIN_RESULT_OUTPUT_SCHEMA, native.details));
      assert.equal(value.executionMode, 'deterministic');
      assert.equal(value.outcome.disposition, disposition);
      assert.deepEqual(value.facts.data, boundedCopy({value: 7}));
      assert.equal(value.content === null, disposition === 'suppressed' || disposition === 'reasoning-required');
      for (const key of ['admission', 'binding', 'runId', 'mode', 'rendered']) assert(!Object.hasOwn(value, key));
    }
  });
  test('mixed-version, incomplete and contradictory Domain Results fail closed', () => {
    const v = fixture('handled');
    const {content: _content, ...missing} = v;
    for (const invalid of [missing, {...v, schemaVersion: 1}, {...v, schemaVersion: 99},
      {...v, rendered: v.content}, {...v, executionMode: 'sequential'}, ...['', ' '.repeat(3), 'x'.repeat(4097)].map(text => ({...v, content: {...v.content, text}}))]) {
      assert.throws(() => validateDomainResult(invalid));
      assert.equal(Check(DOMAIN_RESULT_OUTPUT_SCHEMA, invalid), false);
    }
    for (const invalid of [{...v, outcome: {...v.outcome, disposition: 'reasoning-required'}},
      ...[{verified:false}, {verificationScope:[]}, {data:{value:Infinity}}, {data:{text:'x'.repeat(262144)}}].map(fields => ({...v, facts:{...v.facts,...fields}})),
      {...v, domainSchemaVersion:null}, {...v, failures:{...v.failures, domain:{code:'CONTRADICTION'}}},
      {...v, evidence:{...v.evidence, observations:[{...v.evidence.observations[0], observedAt:'not-a-time'}]}},
      {...v, effects:{...v.effects,status:'possible'}}, {...v, evidence:{...v.evidence, gaps:[{code:'FACT_NOT_ESTABLISHED',path:'facts.effects',detail:'Missing effects'}]}}]) {
      assert.throws(() => validateDomainResult(invalid));
    }
    assert(Object.isFrozen(v.facts.data));
  });
});

describe('Legacy response presentation', () => {
  const corpus = presentationCorpus;
  const fixture = (id: string) => structuredClone(presentationCases.find(item => item.id === id)!);
  function control(raw: unknown, options: ResponseOptions = {}) {
    const answer = controlResponse(raw, {language:'en', now: corpus.fixedClock.now, timezone: corpus.fixedClock.timezone,
      renderResult(result, context) {
        const {domain, status, operation, verified, data, warnings, error, pendingContext} = result;
        const facts = {domain, status, operation, verified, data, warnings, error, pendingContext};
        return domain === 'jessica-vacuum' ? renderJessicaPresentation({...facts,schemaVersion:result.domainSchemaVersion}, context.language)
          : renderReminderPresentation(facts, context.language, context.timezone, context.now);
      }, ...options});
    assert(answer.rendered);
    return {mode: answer.mode, rendered: answer.rendered};
  }
  function direct(item: LegacyPresentationCase, { candidate = null, modes = ['deterministic', 'safe_failure'],
    preferredMode = modes[0] }: {candidate?: {text:string;language:string}|null; modes?:string[];preferredMode?:string} = {}) {
    const result = normalizeLegacyTaskResult(item.result, {
      taskId: `task-${item.id}`, pendingBinding: null, pendingExpiresAt: null,
    }, candidate);
    return createResponseEnvelope({ messageCandidate: candidate }, {
      requestId: `request-${item.id}`,
      source: { type: 'direct', agentId: item.result.domain === 'reminder'
        ? 'reminder-service' : 'jessica-vacuum', runId: `run-${item.id}` },
      status: result.status, results: [result], pendingContext: result.pendingContext,
      responsePolicy: { allowedModes: modes, preferredMode },
      provenance: { executionVerified: result.verified, completionCorrelated: true },
      lifecycle: { domainExecution: 'attempted', failure: null },
    });
  }

  test('reviewed deterministic results use exact facts and the shared date clock', () => {
    for (const id of ['jessica-status-read-en', 'jessica-maintenance-warning-en',
      'reminder-create-verified-he']) {
      const item = fixture(id);
      const answer = control(direct(item), {
        language: item.language, now: corpus.fixedClock.now,
      });
      assert.equal(answer.mode, 'deterministic', id);
      assert.equal(answer.rendered.message, item.expected.exactText, id);
    }
  });

  test('agent prose cannot authorize domain pass-through or hide a warning', () => {
    const item = fixture('jessica-maintenance-warning-en');
    const candidate = { text: 'The brush is fine.', language: 'en' };
    const result = control(direct(item, {
      candidate, modes: ['pass_through', 'deterministic', 'safe_failure'],
    }), { language: 'en' });
    assert.equal(result.mode, 'deterministic');
    assert.match(result.rendered.message, /Warning: dustbin sensor data is unavailable/u);
    const matching = control(direct(item, {
      candidate: { text: item.expected.exactText, language: 'en' },
      modes: ['pass_through', 'deterministic'],
    }), { language: 'en' });
    assert.equal(matching.mode, 'pass_through');
  });

  test('unknown domain shape uses a truthful bounded fallback and reports unsummarized warnings', () => {
    const item = fixture('jessica-status-read-en');
    item.result.operation = 'future-operation';
    item.result.warnings = [{ code: 'PARTIAL_DATA', message: 'One sensor was unavailable' }];
    const answer = control(direct(item), { language: 'en' });
    assert.equal(answer.mode, 'safe_failure');
    assert.match(answer.rendered.message, /reported successful/u);
    assert.match(answer.rendered.message, /cannot safely summarize their details/u);
    assert.doesNotMatch(answer.rendered.message, /One sensor was unavailable/u);
    assert.match(answer.rendered.message, /will not repeat/u);
    assert.doesNotMatch(answer.rendered.message, /\{/u);
  });

  test('unreviewed warning prose is never echoed by fallback and unsupported modes fail closed', () => {
    const item = fixture('jessica-status-read-en');
    item.result.operation = 'future-operation';
    item.result.warnings = [{ code: 'PARTIAL_DATA', message: 'bad\ntext' }];
    const answer = control(direct(item), { language: 'en' });
    assert.equal(answer.mode, 'safe_failure');
    assert.doesNotMatch(answer.rendered.message, /bad\ntext/u);
    const normal = fixture('jessica-status-read-en');
    assert.throws(() => control(direct(normal, { modes: ['response_model'] }),
      { language: 'en' }), /response_mode_unavailable/u);
  });

  test('a later infrastructure failure cannot render one successful result as a complete success', () => {
    const item = fixture('jessica-status-read-en');
    const response = direct(item);
    const partial = { ...response, status: 'partial', lifecycle: {
      domainExecution: 'uncertain', failure: { code: 'LATER_COMPLETION_UNAVAILABLE' },
    } };
    const answer = control(partial, { language: 'en' });
    assert.equal(answer.mode, 'safe_failure');
    assert.match(answer.rendered.message, /cannot verify a complete response/u);
    assert.doesNotMatch(answer.rendered.message, /docked/u);
  });

  test('no-result uncertain execution warns about effects without inventing a domain result', () => {
    const envelope = createResponseEnvelope({ messageCandidate: null }, {
      requestId: 'request-uncertain',
      source: { type: 'direct', agentId: 'jessica-vacuum', runId: 'child-uncertain' },
      results: [], status: 'failure', pendingContext: null,
      responsePolicy: { allowedModes: ['safe_failure'], preferredMode: 'safe_failure' },
      provenance: { executionVerified: false, completionCorrelated: false },
      lifecycle: { domainExecution: 'uncertain', failure: { code: 'RESULT_UNAVAILABLE' } },
    });
    const answer = control(envelope, { language: 'en' });
    assert.match(answer.rendered.message, /may have had effects/u);
    assert.match(answer.rendered.message, /will not repeat it automatically/u);
  });

  test('ordinary Main-only conversation uses the reviewed no-domain pass-through contract', () => {
    const candidate = { text: 'Hello.', language: 'en' };
    const envelope = createResponseEnvelope({ messageCandidate: candidate }, {
      requestId: 'request-main', source: { type: 'main', agentId: 'main', runId: 'run-main' },
      results: [], status: 'success', pendingContext: null,
      responsePolicy: { allowedModes: ['pass_through', 'safe_failure'], preferredMode: 'pass_through' },
      provenance: { executionVerified: 'not_applicable', completionCorrelated: false },
      lifecycle: { domainExecution: 'none', failure: null },
    });
    assert.deepEqual(control(envelope, { language: 'en' }), {
      mode: 'pass_through', rendered: { schemaVersion: 2, message: 'Hello.' },
    });
  });
});
