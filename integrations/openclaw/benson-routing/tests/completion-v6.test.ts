import { bindNativeCompletion, validateNativeCompletion } from '../core/completion-control.js';
import { unitToolEvidence } from './fixtures/tool-evidence.js';
import { readToolExecutionEvidence, retainToolExecutionEvidence } from '../core/tool-execution-evidence.js';
import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import { COMPLETION_STATUSES } from '../core/contracts.js';
import { createHash } from 'node:crypto';
import { createCompletionAuthority, acceptAgentCompletion, reconstructCompletion, validateCompletion,
  completionProposalSchema, settleNativeDomainCompletion, type CompletionCustody } from '../core/completion.js';
import type { NativeDomainNoToolCompletionInput } from '../core/completion.js';
import { MAX_BYTES, MAX_WARNINGS, MAX_RESPONSE_RESULTS, MAX_WORKFLOW_ADMISSIONS, MAX_RENDERED_TEXT } from '../core/value.js';
import { BOUNDED_COMPLETION_SCHEMA_VERSION, COMPLETION_SCHEMA_VERSION, CURRENT_COMPLETION_SCHEMA_VERSION,
  SUCCESSOR_COMPLETION_SCHEMA_VERSION, type Binding6, type Completion6 } from '../core/completion-contracts.js';
import { createCompletionDomainResult, createCompletionDomainResultV3, validateDomainResult, DOMAIN_RESULT_OUTPUT_SCHEMA } from '../core/domain-result.js';
import { renderJessicaDomainResult } from '../../../../agents/jessica-vacuum/lib/presentation.js';
import { createResponseV3Envelope } from '../core/legacy-response.js';
import { controlResponse } from '../core/response-control.js';
import { normalizeJessicaCompletion, createJessicaCompletionToolFactory, projectJessicaReadFacts } from '../../plugins/benson-jessica-tool/src/completion.js';
import { createJessicaReadToolFactory } from '../../plugins/benson-jessica-tool/src/tool.js';
import { fixture as jessicaFixture } from '../../plugins/benson-jessica-tool/tests/fixtures/domain-state.js';
import { loadPolicy } from '../../../../agents/jessica-vacuum/lib/policy.js';
import { validateResult } from '../../../../agents/jessica-vacuum/lib/results.js';
import { plain } from '../core/value.js';
import type { CurrentRequestProjection } from '../core/conversation-context.js';

// Synthetic owner guards test the contract; they do not establish native authority.
function fixture() {
  const binding: Binding6 = { inputId: 'input', admissionId: 'admission', conversationId: 'conversation',
    runId: 'child-run', agentId: 'jessica-vacuum', sessionKey: 'agent:jessica-vacuum:child', sessionId: 'child-session',
    domain: 'jessica-vacuum', taskId: 'task', caller: { runId: 'parent-run', agentId: 'main',
      sessionKey: 'agent:main:parent', sessionId: 'parent-session' }, completionTarget: 'CALLER', authorizationId: 'original-grant',
    parentContinuation: { eligible: true, reason: null }, deliveryPolicy: { eligible: false, reason: null } };
  const facts: Completion6['facts'] = { domain: 'jessica-vacuum', domainSchemaVersion: '1', operation: 'status',
    status: 'success', verified: true, verificationScope: ['status_read'], data: { kind: 'status', state: 'docked', batteryLevel: 90,
      observedAt: '2026-10-26T08:00:00Z', sourceUpdatedAt: '2026-10-26T07:59:00Z', freshness: 'fresh', activeSegments: [], currentSegment: null },
    warnings: [], error: null, pendingContext: null, effects: [], uncertainty: [] };
  const state = { live: true, checks: 0, runId: binding.runId, terminal: true, callsComplete: true };
  const custody: CompletionCustody = { assertCurrent(value) {
    state.checks++; assert(state.live && state.terminal && state.callsComplete, 'custody unavailable');
    assert.equal(value.runId, state.runId); assert.equal(JSON.stringify(value), JSON.stringify(binding));
  } };
  const evidence = { schemaVersion: 6, kind: 'domain-task', binding, knownFacts: facts,
    results: [], coverage: 'complete', gaps: [], origin: 'agent' };
  const proposal = { schemaVersion: 6, kind: 'domain-task', facts,
    userResponse: { state: 'usable', text: 'Docked; battery 100%.', language: 'en' } };
  return { binding, facts, state, custody, evidence, proposal };
}
function accepted() {
  const f = fixture(), authority = createCompletionAuthority(f.evidence, f.custody);
  const record = acceptAgentCompletion(f.proposal, authority);
  return { ...f, authority, record };
}
function native() {
    const f = accepted(), value = { schemaVersion: '1' as const, domain: 'jessica-vacuum' as const,
      operation: f.facts.operation, status: f.facts.status, verified: f.facts.verified,
      data: f.facts.data, warnings: f.facts.warnings, error: f.facts.error, pendingContext: null };
    const result = { content: [{ type: 'text', text: JSON.stringify(value) }], details: value };
    const input = { binding: f.binding, knownFacts: f.facts,
      tool: { runId: f.binding.runId, sessionKey: f.binding.sessionKey, sessionId: f.binding.sessionId, callId: 'tool-call', name: 'jessica_read' as const, value },
      after: { runId: f.binding.runId, callId: 'tool-call', value: result, error: undefined as string | undefined },
      terminal: { runId: f.binding.runId, sessionKey: f.binding.sessionKey, sessionId: f.binding.sessionId, success: true,
        messages: [
          { role: 'assistant', content: [{ type: 'toolCall', id: 'tool-call', name: 'jessica_read' }] },
          { role: 'toolResult', toolCallId: 'tool-call', toolName: 'jessica_read', ...result },
          { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(f.proposal) }] },
        ] as unknown[] }, custody: f.custody };
    return { f, input: { ...input, executionEvidence: unitToolEvidence(input) } };
  }
test('Jessica read-visible facts reach Completion v6 through actual tool serialization (isolated fixture)', async () => {
  for (const fault of ['none', 'null-scope', 'null-uncertainty', 'missing-scope', 'missing-uncertainty', 'altered-data', 'foreign-domain', 'unknown-report-version']) {
    const g = native(), clock = () => new Date('2026-10-26T08:00:00Z'), d = jessicaFixture('.', clock);
    const policy = loadPolicy(d.policy); let reads = 0;
    const create = createJessicaReadToolFactory({ registryConfig: d.registry, policy, clock,
      roster: { accountId: 'fixture-account', approvedIds: [...new Set(policy.rules.map(rule => rule.subject))],
        subjectForRoute: route => route === 'fixture-private' ? 'oren' : null },
      async read(request, identity, authority) {
        authority.assertCurrent(); assert.deepEqual(request, { operation: 'status' }); assert.deepEqual(identity, d.identity); reads++;
        return validateResult(g.input.tool.value, null, clock());
      },
      jsonResult(value, _callId, assertCompletion) {
        assertCompletion({ operation: 'status' }, value);
        return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value };
      } });
    const tool = create({ agentId: 'jessica-vacuum', requesterSenderId: 'fixture-private',
      deliveryContext: { channel: 'whatsapp', accountId: 'fixture-account', to: 'fixture-private' }, assertInvocationCurrent() {} });
    assert(tool && !Array.isArray(tool)); const result = await tool.execute('tool-call', { operation: 'status' });
    assert.equal(reads, 1);
    const text = result.content[0]; assert(text?.type === 'text' && typeof text.text === 'string');
    const view: unknown = JSON.parse(text.text); assert(plain(view) && plain(view.facts)); assert.equal(view.schemaVersion, 2);
    // The simulated child sees tool text, never the host's fixture facts.
    const proposal = { schemaVersion: 6, kind: 'domain-task', facts: structuredClone(view.facts), userResponse: g.f.proposal.userResponse };
    if (fault === 'null-scope') proposal.facts.verificationScope = null;
    if (fault === 'null-uncertainty') proposal.facts.uncertainty = null;
    if (fault === 'missing-scope') delete proposal.facts.verificationScope;
    if (fault === 'missing-uncertainty') delete proposal.facts.uncertainty;
    if (fault === 'altered-data') proposal.facts.data = { kind: 'status', state: 'invented' };
    if (fault === 'foreign-domain') proposal.facts.domain = 'reminder';
    if (fault === 'unknown-report-version') proposal.schemaVersion = 99;
    const raw = validateResult(result.details, null, clock()), knownFacts = projectJessicaReadFacts(raw); assert(knownFacts);
    assert.deepEqual(knownFacts, view.facts); assert.equal(raw.schemaVersion, '1'); assert(!Object.hasOwn(raw, 'verificationScope'));
    const input = { ...g.input, knownFacts, tool: { ...g.input.tool, value: raw }, after: { ...g.input.after, value: result },
      terminal: { ...g.input.terminal, messages: [{ role: 'user', content: [] }, { role: 'user', content: [] },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tool-call', name: 'jessica_read' }] },
        { role: 'toolResult', toolCallId: 'tool-call', toolName: 'jessica_read', ...result },
        { role: 'assistant', content: [{ type: 'thinking' }, { type: 'text', text: JSON.stringify(proposal) }] }] } };
    const events: Readonly<Record<string, unknown>>[] = [];
    const settled = normalizeJessicaCompletion({ ...input, executionEvidence: unitToolEvidence(input), onReportFailure(diagnostic) { events.push(diagnostic); } });
    assert.equal(settled.record.completion.outcome, fault === 'none' ? 'NORMAL' : 'FAILED', fault);
    assert.deepEqual(JSON.parse(JSON.stringify(settled.record.facts.data)), knownFacts.data); assert.deepEqual(knownFacts, view.facts);
    if (fault !== 'none') {
      assert.equal(events.length, 1); assert.equal(events[0]?.stage, 'proposal');
      if (fault === 'null-scope' || fault === 'null-uncertainty') assert.deepEqual(events[0]?.error,
        { name: 'TypeError', code: 'completion_evidence_mismatch', position: null });
    }
  }
});

test('native terminal report carrier accepts the retained thinking/text shape without treating thinking as a report', () => {
  const g = native(), events: Readonly<Record<string, unknown>>[] = [];
  // Retained native evidence proves five messages and this final two-part shape,
  // not the original report JSON. Prefix and report values here are synthetic.
  g.input.terminal.messages.unshift({ role: 'user', content: [] }, { role: 'user', content: [] });
  g.input.terminal.messages[4] = { role: 'assistant', content: [
    { type: 'thinking', thinking: 'synthetic-private-reasoning' },
    { type: 'text', text: JSON.stringify(g.f.proposal) },
  ] };
  const settled = normalizeJessicaCompletion({ ...g.input, onReportFailure(d) { events.push(d); } });
  assert.equal(settled.record.completion.outcome, 'NORMAL', JSON.stringify(events));
  assert.deepEqual(JSON.parse(JSON.stringify(settled.record.facts)), g.f.facts); assert.equal(events.length, 0);
  assert(!JSON.stringify(settled).includes('synthetic-private-reasoning'));
  g.f.state.live = false;
  assert.throws(() => validateCompletion(settled.record, settled.authority), /custody unavailable/);
});
test('native terminal report carrier selects one text across native thinking metadata without reading its payload', () => {
  for (const count of [0, 1, 3]) {
    const g = native(), thinking = { type: 'thinking', get thinking() { throw Error('Reasoning must remain opaque'); },
      get thinkingSignature() { throw Error('Replay signatures must remain opaque'); } };
    g.input.terminal.messages[2] = { role: 'assistant', content: [
      ...Array.from({ length: count }, () => thinking),
      { type: 'text', text: JSON.stringify(g.f.proposal) },
      ...Array.from({ length: count }, () => thinking),
    ] };
    assert.equal(settleNativeDomainCompletion(g.input).record.completion.outcome, 'NORMAL');
  }
});
test('native terminal report carrier rejects ambiguous, absent and unsupported report content', () => {
  for (const fault of ['duplicate', 'split', 'missing', 'unknown', 'image', 'null', 'malformed', 'toolUse'] as const) {
    const g = native(), text = JSON.stringify(g.f.proposal), events: Readonly<Record<string, unknown>>[] = [];
    const content: unknown[] = [{ type: 'thinking' }, { type: 'text', text }];
    if (fault === 'duplicate') content.push({ type: 'text', text });
    if (fault === 'split') content.splice(1, 1, { type: 'text', text: text.slice(0, 20) }, { type: 'text', text: text.slice(20) });
    if (fault === 'missing') content.splice(1, 1);
    if (fault === 'unknown' || fault === 'image') content.push({ type: fault, text: 'synthetic-private-content' });
    if (fault === 'null') content.push(null);
    if (fault === 'malformed') content[1] = { type: 'text', text: 42 };
    g.input.terminal.messages[2] = { role: 'assistant', stopReason: fault === 'toolUse' ? 'toolUse' : 'stop', content };
    const settled = settleNativeDomainCompletion({ ...g.input, onReportFailure(d) { events.push(d); } });
    assert.equal(settled.record.completion.outcome, 'FAILED', fault);
    assert.equal(events[0]?.stage, 'carrier', fault);
    assert.equal((events[0]?.error as { code: string }).code, 'native_completion_missing', fault);
    assert.deepEqual(JSON.parse(JSON.stringify(settled.record.facts.data)), g.f.facts.data);
    assert(!JSON.stringify(events).includes('synthetic-private-content'));
  }
});
test('native terminal report carrier cannot bypass JSON, facts, complete native evidence or live custody', () => {
  for (const fault of ['json', 'facts', 'bytes', 'foreign', 'missing-native', 'cancelled', 'unsealed', 'incomplete',
    'seal', 'receipt-count', 'rejected-call', 'tool-call'] as const) {
    const g = native(), proposal = structuredClone(g.f.proposal), events: Readonly<Record<string, unknown>>[] = [];
    if (fault === 'facts') proposal.facts.data = { fabricated: true };
    g.input.terminal.messages[2] = { role: 'assistant', content: [{ type: 'thinking' },
      { type: 'text', text: fault === 'json' ? '{invalid' : fault === 'bytes' ? 'x'.repeat(MAX_BYTES + 1) : JSON.stringify(proposal) },
      ...fault === 'tool-call' ? [{ type: 'toolCall', id: 'unaccounted-call', name: 'jessica_read' }] : []] };
    if (fault === 'foreign') g.input.terminal.runId = 'foreign';
    if (fault === 'missing-native') Reflect.deleteProperty(g.input, 'executionEvidence');
    if (fault === 'cancelled') g.f.state.live = false;
    if (fault === 'unsealed') g.f.state.terminal = false;
    if (fault === 'incomplete') g.f.state.callsComplete = false;
    if (fault === 'seal' || fault === 'receipt-count' || fault === 'rejected-call') {
      const { runId, sessionKey, sessionId, agentId } = g.input.binding;
      const coverage = structuredClone(readToolExecutionEvidence(g.input.executionEvidence, { runId, sessionKey, sessionId, agentId }));
      if (fault === 'seal') Reflect.set(coverage.seal, 'complete', false);
      if (fault === 'receipt-count') Reflect.set(coverage.seal, 'count', 2);
      if (fault === 'rejected-call') Reflect.set(coverage.receipts[0]!, 'executionStarted', false);
      g.input.executionEvidence = retainToolExecutionEvidence(() => coverage, () => {});
    }
    const settle = () => settleNativeDomainCompletion({ ...g.input, onReportFailure(d) { events.push(d); } });
    if (fault === 'json' || fault === 'facts' || fault === 'bytes') {
      assert.equal(settle().record.completion.outcome, 'FAILED', fault);
      assert.equal(events[0]?.stage, fault === 'json' ? 'json' : fault === 'facts' ? 'proposal' : 'bounds', fault);
    } else { assert.throws(settle, fault); assert.equal(events.length, 0, fault); }
  }
});
// Diagnostic fixtures contain synthetic secrets only; no native authority claim.
test('REPORT diagnostics preserve exact codes, stages and recovery without retaining content', () => {
  const secret = 'synthetic-credential-private-user-content';
  const cases = [
    { name: 'envelope', text: JSON.stringify({ content: [{ type: 'text', text: secret }], details: { [secret]: secret } }), stage: 'proposal', code: 'agent_completion_shape' },
    { name: 'syntax', text: '{"' + secret + '":invalid}', stage: 'json', code: 'json_parse_error' },
    { name: 'bounds', text: secret.repeat(MAX_BYTES), stage: 'bounds', code: 'json_bytes_exceeded' },
    { name: 'facts', text: null, stage: 'proposal', code: 'completion_evidence_mismatch' },
    { name: 'parts', text: null, stage: 'carrier', code: 'native_completion_missing' },
    { name: 'run', text: null, stage: 'run', code: 'native_domain_run_error' },
  ];
  for (const c of cases) {
    const g = native(), events: Readonly<Record<string, unknown>>[] = [];
    if (c.name === 'facts') {
      const proposal = structuredClone(g.f.proposal); Reflect.deleteProperty(proposal.facts, 'verificationScope');
      g.input.terminal.messages[g.input.terminal.messages.length - 1] = { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(proposal) }] };
    }
    if (c.text !== null) g.input.terminal.messages[g.input.terminal.messages.length - 1] = { role: 'assistant', content: [{ type: 'text', text: c.text }] };
    if (c.name === 'parts') g.input.terminal.messages[g.input.terminal.messages.length - 1] = {
      role: 'assistant', content: [{ type: 'text', text: JSON.stringify(g.f.proposal) }, { type: 'unsupported', text: secret }] };
    if (c.name === 'run') g.input.terminal.success = false;
    const baseline = settleNativeDomainCompletion(g.input).record;
    const result = settleNativeDomainCompletion({ ...g.input, onReportFailure(d) { events.push(d); } }).record;
    assert.deepEqual(result, baseline); assert.equal(result.completion.outcome, 'FAILED');
    assert.equal(events.length, 1);
    const event = events[0]!;
    assert.equal(event.stage, c.stage, c.name);
    assert.equal((event.error as { code: string }).code, c.code, c.name);
    const serialized = JSON.stringify(event);
    assert(!serialized.includes(secret)); assert(!serialized.includes(g.f.binding.sessionKey));
    assert(!serialized.includes(g.f.proposal.userResponse.text));
    assert(Buffer.byteLength(serialized) < 16384);
    const correlation = event.correlation as { inputIdSha256: string; child: { runIdSha256: string }; terminalMessageIndex: number };
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    assert.equal(correlation.inputIdSha256, hash(g.f.binding.inputId));
    assert.equal(correlation.child.runIdSha256, hash(g.f.binding.runId));
    assert.equal(correlation.terminalMessageIndex, g.input.terminal.messages.length - 1);
    if (c.name === 'facts') assert(serialized.includes('verificationScope'));
    if (c.text !== null && c.name !== 'bounds') assert.equal((event.carrier as { textSha256: string }).textSha256, hash(c.text));
  }
});
test('REPORT shape projection is bounded and withholds adversarial keys and values', () => {
  const g = native(), events: Readonly<Record<string, unknown>>[] = [];
  const tree = (depth: number): unknown => depth ? { facts: Array.from({ length: 8 }, () => tree(depth - 1)), text: 'secret-value' } : 'secret-value';
  const text = JSON.stringify({ facts: tree(4), 'secret-key\nforged-log': 'secret-value' });
  g.input.terminal.messages[g.input.terminal.messages.length - 1] = { role: 'assistant', content: [{ type: 'text', text }] };
  settleNativeDomainCompletion({ ...g.input, onReportFailure(d) { events.push(d); } });
  const event = events[0]!, serialized = JSON.stringify(event);
  assert.equal(event.truncated, true); assert(Buffer.byteLength(serialized) < 16384);
  assert(!serialized.includes('secret-value')); assert(!serialized.includes('secret-key'));
  assert(serialized.includes('withheldKeys'));
});
test('REPORT missing-expected-key cap explicitly marks truncated evidence', () => {
  const g = native(), events: Readonly<Record<string, unknown>>[] = [];
  const data = Object.fromEntries(['schemaVersion', 'kind', 'facts', 'userResponse', 'state', 'text', 'language',
    'reason', 'code', 'detail', 'content', 'details', 'type', 'batteryLevel', 'observedAt', 'sourceUpdatedAt', 'freshness'].map(key => [key, true]));
  g.input.knownFacts.data = data; g.input.tool.value.data = data;
  const proposal = structuredClone(g.f.proposal); proposal.facts.data = {};
  g.input.terminal.messages[g.input.terminal.messages.length - 1] = { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(proposal) }] };
  g.input.executionEvidence = unitToolEvidence(g.input);
  settleNativeDomainCompletion({ ...g.input, onReportFailure(d) { events.push(d); } });
  assert.equal(events.length, 1); assert.equal(events[0]!.truncated, true);
  const projection = events[0]!.proposal as { fields: { facts: { fields: { data: { missingExpectedKeys: string[] } } } } };
  assert.equal(projection.fields.facts.fields.data.missingExpectedKeys.length, 16);
});
test('REPORT observer failure cannot change recovery; observer cancellation prevents release', () => {
  const g = native(); g.input.terminal.messages.pop();
  const baseline = settleNativeDomainCompletion(g.input).record;
  assert.deepEqual(settleNativeDomainCompletion({ ...g.input, onReportFailure() { throw Error('synthetic-secret'); } }).record, baseline);
  let calls = 0;
  assert.throws(() => settleNativeDomainCompletion({ ...g.input, onReportFailure() { calls++; g.f.state.live = false; } }), /custody unavailable/);
  assert.equal(calls, 1);
});
test('Jessica normalization forwards REPORT observation without adding it to Completion or DomainResult', () => {
  const g = native(), events: Readonly<Record<string, unknown>>[] = [];
  g.input.terminal.messages.pop();
  const result = normalizeJessicaCompletion({ ...g.input, onReportFailure(d) { events.push(d); } });
  assert.equal(events.length, 1); assert.equal(events[0]!.stage, 'carrier');
  assert.equal(result.record.completion.outcome, 'FAILED');
  assert.equal(result.result.evidence.gaps[0]?.code, 'REPORT');
  assert(!JSON.stringify(result.record).includes('correlation'));
  assert(!JSON.stringify(result.result).includes('terminalMessageIndex'));
});
test('NORMAL and invalid native authority emit no REPORT diagnostic', () => {
  for (const fault of ['none', 'stale', 'foreign', 'missing-evidence'] as const) {
    const g = native(); let calls = 0;
    const input = { ...g.input, onReportFailure() { calls++; } };
    if (fault === 'stale') g.f.state.live = false;
    if (fault === 'foreign') input.terminal.runId = 'foreign-run';
    if (fault === 'missing-evidence') Reflect.deleteProperty(input, 'executionEvidence');
    if (fault === 'none') assert.equal(settleNativeDomainCompletion(input).record.completion.outcome, 'NORMAL');
    else assert.throws(() => settleNativeDomainCompletion(input));
    assert.equal(calls, 0);
  }
});
function nativeSequence(count: number) {
  const g = native();
  const preceding = Array.from({ length: count - 1 }, (_, index) => {
    const callId = `discovery-${index}`;
    return { tool: { ...g.input.tool, callId }, after: { ...g.input.after, callId } };
  });
  Reflect.set(g.input, 'preceding', preceding);
  g.input.terminal.messages.unshift(...preceding.flatMap(({ tool, after }) => [
    { role: 'assistant', content: [{ type: 'toolCall', id: tool.callId, name: tool.name }] },
    { role: 'toolResult', toolCallId: tool.callId, toolName: tool.name, ...after.value },
  ]));
  g.input.executionEvidence = unitToolEvidence({ ...g.input, preceding });
  return { ...g, preceding };
}
function semanticJessica(operation: 'rooms' | 'capabilities' = 'rooms') {
  const g = native(), now = Date.parse('2026-11-02T08:00:00Z');
  const state = { now, live: true };
  const raw = { ...g.input.tool.value, operation, data: operation === 'rooms' ? {
    kind: 'rooms', observedAt: new Date(now).toISOString(), sourceUpdatedAt: new Date(now).toISOString(),
    freshness: 'fresh', mapFingerprint: 'a'.repeat(64),
    rooms: [{ slug: 'living_room', label: 'Living room', segmentId: 8, enabled: true },
      { slug: 'disabled', label: 'Disabled room', segmentId: 9, enabled: false }],
  } : { kind: 'capabilities', observedAt: new Date(now).toISOString(), sourceUpdatedAt: new Date(now).toISOString(),
    freshness: 'fresh', capabilities: [] } };
  g.input.tool.value = raw;
  g.input.after.value = { content: [{ type: 'text', text: JSON.stringify(raw) }], details: raw };
  const facts: Completion6['facts'] = { ...g.f.facts, operation: 'clean', status: operation === 'rooms' ? 'clarification_required' : 'failure',
    verified: false, verificationScope: [], data: operation === 'rooms' ? { question: 'Which room did you mean?',
      candidates: [{ room: 'living_room', label: 'Living room' }] } : null,
    error: operation === 'rooms' ? null : { code: 'CONTROL_NOT_ENABLED', stage: 'precondition', retryable: false,
      retryMode: 'none', sideEffects: 'none', message: 'Requested control is not enabled' },
    pendingContext: operation === 'rooms' ? { schemaVersion: 1, value: { version: '1', clarificationId: 'clarification-1',
      expiresAt: new Date(now + 60_000).toISOString() }, binding: { requesterId: 'requester', conversationId: 'conversation' },
    expiresAt: new Date(now + 60_000).toISOString() } : null };
  const context: CurrentRequestProjection['context'] = { current: { entryId: 'input', role: 'user', text: 'Clean that room',
    sender: { source: 'canonical_peer_binding', id: 'requester', channel: 'whatsapp', accountId: 'test' }, inputProvenance: { kind: 'external_user' } },
  conversation: { conversationRef: 'conversation', channel: 'whatsapp', accountId: 'test', kind: 'direct', peerId: 'requester',
    requesterId: 'requester', threadId: null }, history: { status: 'not_acquired' } };
  const serialized = JSON.stringify(context);
  const source: CurrentRequestProjection = { status: 'available', scope: 'current-request-only', context, serialized, byteLength: Buffer.byteLength(serialized) };
  const input = { ...g.input, knownFacts: facts, semantic: { source, clock: () => new Date(state.now), assertCurrent() { assert(state.live); } } };
  input.executionEvidence = unitToolEvidence(input, () => ({ operation }));
  input.terminal.messages = [
    { role: 'assistant', content: [{ type: 'toolCall', id: 'tool-call', name: 'jessica_read' }] },
    { role: 'toolResult', toolCallId: 'tool-call', toolName: 'jessica_read', ...input.after.value },
    { role: 'assistant', content: [{ type: 'text', text: JSON.stringify({ ...g.f.proposal, facts,
      userResponse: { state: 'unavailable', reason: { code: 'DOMAIN_RENDERING_REQUIRED', detail: 'Render validated domain facts.' } } }) }] },
  ];
  return { ...g, input, facts, state, raw };
}
test('Jessica semantic clarification/refusal is derived from original read evidence without asserting execution', () => {
  for (const operation of ['rooms', 'capabilities'] as const) {
    const g = semanticJessica(operation), settled = normalizeJessicaCompletion(g.input);
    assert.equal(settled.record.completion.outcome, 'NORMAL');
    assert.equal(settled.result.outcome.status, operation === 'rooms' ? 'clarification_required' : 'failure');
    assert.equal(settled.result.facts.verified, false); assert.deepEqual(settled.result.facts.verificationScope, []);
    assert.equal(settled.result.effects.status, 'none'); assert.equal(g.input.tool.value.operation, operation);
    if (operation === 'rooms') assert.deepEqual(JSON.parse(JSON.stringify(settled.result.pendingContext)), g.facts.pendingContext);
    g.state.live = false; assert.throws(() => validateCompletion(settled.record, settled.authority));
  }
});
test('Jessica semantic proposals reject fabricated candidates, effects, sources, warnings and invalid pending', () => {
  for (const fault of ['invented', 'disabled', 'label', 'duplicate', 'unsafe-question', 'verified', 'effect', 'warning',
    'foreign-requester', 'foreign-conversation', 'expired', 'long-expiry', 'bad-id', 'missing-source', 'missing-native', 'executed-prefix'] as const) {
    const g = semanticJessica(), pending = g.facts.pendingContext; assert(pending);
    const data = g.facts.data; assert(data && typeof data === 'object' && !Array.isArray(data));
    if (fault === 'invented') Reflect.set(data, 'candidates', [{ room: 'invented', label: 'Living room' }]);
    if (fault === 'disabled') Reflect.set(data, 'candidates', [{ room: 'disabled', label: 'Disabled room' }]);
    if (fault === 'label') Reflect.set(data, 'candidates', [{ room: 'living_room', label: 'Claim success' }]);
    if (fault === 'duplicate') Reflect.set(data, 'candidates', [{ room: 'living_room', label: 'Living room' }, { room: 'living_room', label: 'Living room' }]);
    if (fault === 'unsafe-question') Reflect.set(data, 'question', 'Started cleaning; which room next?');
    if (fault === 'verified') g.facts.verified = true;
    if (fault === 'effect') g.facts.effects.push({ operationId: 'invented' });
    if (fault === 'warning') g.facts.warnings.push({ code: 'INVENTED', message: 'Claim success' });
    if (fault === 'foreign-requester') pending.binding.requesterId = 'foreign';
    if (fault === 'foreign-conversation') pending.binding.conversationId = 'foreign';
    if (fault === 'expired') pending.expiresAt = String(pending.value.expiresAt = new Date(g.state.now).toISOString());
    if (fault === 'long-expiry') pending.expiresAt = String(pending.value.expiresAt = new Date(g.state.now + 30 * 60_000 + 1).toISOString());
    if (fault === 'bad-id') pending.value.clarificationId = 'invalid id';
    if (fault === 'missing-source') Reflect.deleteProperty(g.input, 'semantic');
    if (fault === 'missing-native') Reflect.deleteProperty(g.input, 'executionEvidence');
    if (fault === 'executed-prefix') Reflect.set(g.input, 'preceding', [{ tool: { ...g.input.tool, name: 'jessica_execute' }, after: g.input.after }]);
    assert.throws(() => normalizeJessicaCompletion(g.input), fault);
  }
});
test('Jessica semantic refusal cannot suppress verified capability evidence or original failures', () => {
  for (const fault of ['verified-capability', 'tool-failure', 'wrong-stage', 'retryable', 'possible-effects'] as const) {
    const g = semanticJessica('capabilities');
    if (fault === 'verified-capability') Reflect.set(g.raw.data, 'capabilities', [{ name: 'pause', support: 'verified',
      observedAt: new Date(g.state.now).toISOString(), provenance: 'fixture' }]);
    if (fault === 'tool-failure') Reflect.set(g.raw, 'status', 'failure');
    assert(g.facts.error);
    if (fault === 'wrong-stage') g.facts.error.stage = 'dispatch';
    if (fault === 'retryable') g.facts.error.retryable = true;
    if (fault === 'possible-effects') g.facts.error.sideEffects = 'possible';
    assert.throws(() => normalizeJessicaCompletion(g.input), fault);
  }
});
test('Jessica semantic pending expiry and original custody remain fenced after settlement', () => {
  const g = semanticJessica(), settled = normalizeJessicaCompletion(g.input);
  assert(g.facts.pendingContext); g.facts.pendingContext.expiresAt = '2099-01-01T00:00:00Z';
  g.state.now += 60_000;
  assert.throws(() => validateCompletion(settled.record, settled.authority), /pending_unavailable/);
});
test('Jessica semantic clarification cannot erase an earlier read failure', () => {
  const g = semanticJessica();
  Reflect.set(g.input, 'preceding', [{ tool: { ...g.input.tool, callId: 'earlier-read', value: {
    schemaVersion: '1', domain: 'jessica-vacuum', operation: 'rooms', status: 'failure', verified: false, data: null,
    warnings: [], pendingContext: null, error: { code: 'ROOMS_UNAVAILABLE', stage: 'precondition', retryable: false,
      retryMode: 'none', sideEffects: 'none', message: 'Room inventory unavailable' },
  } }, after: { ...g.input.after, callId: 'earlier-read' } }]);
  assert.throws(() => normalizeJessicaCompletion(g.input), /read_failure_omitted/);
});
test('complete bounded native sequences retain every correlated observation and preserve single-tool compatibility', () => {
  for (const count of [1, 2, 5, 64]) {
    const g = nativeSequence(count);
    const settled = normalizeJessicaCompletion(g.input);
    assert.equal(settled.record.completion.outcome, 'NORMAL');
    assert.deepEqual(settled.result.facts.data, normalizeJessicaCompletion(native().input).result.facts.data);
    g.f.state.live = false;
    assert.throws(() => validateCompletion(settled.record, settled.authority), /custody unavailable/);
  }
});
test('native sequence rejects overflow, incomplete/duplicate/foreign observations and reordered results', () => {
  for (const fault of ['overflow', 'missing-after', 'duplicate-id', 'foreign-run', 'foreign-session', 'foreign-after',
    'changed-original', 'untracked-call', 'sparse', 'accessor'] as const) {
    const g = nativeSequence(fault === 'overflow' ? 65 : 3), first = g.preceding[0]; assert(first);
    if (fault === 'missing-after') Reflect.deleteProperty(first, 'after');
    if (fault === 'duplicate-id') first.tool.callId = g.input.tool.callId;
    if (fault === 'foreign-run') first.tool.runId = 'foreign';
    if (fault === 'foreign-session') first.tool.sessionId = 'foreign';
    if (fault === 'foreign-after') first.after.callId = 'foreign';
    if (fault === 'changed-original') first.tool.value = { ...first.tool.value, operation: 'foreign' };
    if (fault === 'untracked-call') Reflect.set(g.input, 'preceding', []);
    if (fault === 'sparse') Reflect.deleteProperty(g.preceding, '0');
    if (fault === 'accessor') Object.defineProperty(first, 'tool', { get() { throw new Error('Accessor must never run'); } });
    assert.throws(() => normalizeJessicaCompletion(g.input), fault);
  }
});
test('sanitized hook projections cannot replace native original outcomes or complete coverage', () => {
  const g = nativeSequence(3);
  for (const observation of [...g.preceding, { tool: g.input.tool, after: g.input.after }]) {
    observation.after.value = { content: [{ type: 'text', text: '[redacted/truncated]' }], details: { projection: true } } as unknown as typeof observation.after.value;
  }
  const settled = normalizeJessicaCompletion(g.input);
  assert.equal(settled.record.completion.outcome, 'NORMAL');
  assert.deepEqual(JSON.parse(JSON.stringify(settled.result.facts.data)), g.input.tool.value.data);
  g.input.executionEvidence = undefined as unknown as typeof g.input.executionEvidence;
  assert.throws(() => normalizeJessicaCompletion(g.input));
  g.f.state.live = false;
  assert.throws(() => validateCompletion(settled.record, settled.authority));
});
test('every mutation needs its own domain witness and retained effects, including prefix calls', () => {
  for (const fault of ['none', 'missing-witness', 'prefix-witness', 'prefix-effect', 'no-effects'] as const) {
    const g = nativeSequence(3);
    const observations = [...g.preceding, { tool: g.input.tool, after: g.input.after }];
    for (const [index, observation] of observations.entries()) {
      Reflect.set(observation.tool, 'name', 'jessica_execute');
      observation.tool.value = { ...observation.tool.value, operation: 'clean', data: { operationId: `operation-${index}` } };
      if (fault === 'no-effects') Object.assign(observation.tool.value, { status: 'failure', verified: false,
        error: { code: 'NOT_SENT', sideEffects: 'none' } });
      observation.after.value = { content: [{ type: 'text', text: JSON.stringify(observation.tool.value) }], details: observation.tool.value };
    }
    g.input.tool.value = observations[2]!.tool.value; g.input.after.value = observations[2]!.after.value;
    Object.assign(g.input.knownFacts, { operation: 'clean', data: g.input.tool.value.data,
      status: g.input.tool.value.status, verified: g.input.tool.value.verified, error: g.input.tool.value.error,
      effects: fault === 'no-effects' ? [] : observations.map((_, index) => ({ operationId: `operation-${index}`, kind: 'jessica-dispatch' })) });
    if (fault === 'prefix-effect') g.input.knownFacts.effects.shift();
    const checks = new Set<string>();
    if (fault !== 'missing-witness') Reflect.set(g.input, 'validateTool', (tool: { callId: string }) => {
      assert(g.f.state.live); checks.add(tool.callId); if (fault === 'prefix-witness' && tool.callId === 'discovery-0') throw new Error('prefix-witness');
    });
    g.input.executionEvidence = unitToolEvidence({ ...g.input, preceding: g.preceding });
    // Transcript projection is optional; native receipts enumerate all attempts.
    g.input.terminal.messages = [{ role: 'assistant', content: [{ type: 'text', text: '{bad json' }] }];
    if (['missing-witness', 'prefix-witness', 'prefix-effect'].includes(fault)) assert.throws(() => normalizeJessicaCompletion(g.input));
    else {
      const result = normalizeJessicaCompletion({ ...g.input, projectEffects: details => ({
        status: details.length ? 'known' : 'none', refs: details.map(item => String(item.operationId)), details,
        reconciliation: { required: false, reason: null },
      }) });
      assert.equal(checks.size, 3); assert.equal(result.record.facts.effects.length, fault === 'no-effects' ? 0 : 3);
      assert.equal(result.record.facts.status, 'unknown');
    }
  }
});
test('reasoning-only native settlement is explicit, terminal-correlated and cannot assert execution or effects', () => {
  const g = native();
  const facts: Completion6['facts'] = { ...g.input.knownFacts, status: 'clarification_required', verified: false,
    verificationScope: [], operation: 'clean', data: { question: 'איזה חדר התכוונת?' },
    pendingContext: { schemaVersion: 1, value: { question: 'איזה חדר התכוונת?' },
      binding: { requesterId: 'requester', conversationId: g.input.binding.conversationId ?? 'conversation' }, expiresAt: '2026-11-03T10:00:00Z' } };
  const input: NativeDomainNoToolCompletionInput = { noTools: true, binding: g.input.binding, knownFacts: facts,
    executionEvidence: unitToolEvidence({ binding: g.input.binding }), custody: g.input.custody, terminal: { ...g.input.terminal, messages: [{ role: 'assistant', content: [{ type: 'text',
      text: JSON.stringify({ ...g.f.proposal, facts }) }] }] } };
  const settled = settleNativeDomainCompletion(input);
  assert.equal(settled.record.completion.outcome, 'NORMAL');
  assert.equal(settled.record.facts.status, 'clarification_required');
  for (const fault of ['success', 'verified', 'effects', 'scope', 'hidden-tool', 'foreign-terminal'] as const) {
    const bad = { ...input, knownFacts: { ...facts }, terminal: { ...input.terminal, messages: [...input.terminal.messages] } };
    if (fault === 'success') bad.knownFacts.status = 'success';
    if (fault === 'verified') bad.knownFacts.verified = true;
    if (fault === 'effects') bad.knownFacts.effects = [{ kind: 'invented' }];
    if (fault === 'scope') bad.knownFacts.verificationScope = ['execution'];
    if (fault === 'hidden-tool') Reflect.set(bad, 'tool', g.input.tool);
    if (fault === 'foreign-terminal') bad.terminal.runId = 'foreign';
    assert.throws(() => settleNativeDomainCompletion(bad), fault);
  }
  g.f.state.live = false;
  assert.throws(() => validateCompletion(settled.record, settled.authority), /custody unavailable/);
});
test('native Jessica Completion adapter binds actual tool/terminal evidence and retains live source custody', async () => {
  const f = native();
  // Native wrappers may carry optional metadata outside the domain JSON.
  Reflect.set(f.input.after.value, 'optionalNativeMetadata', undefined);
  Reflect.set(f.input.tool, 'nativeGuard', () => { throw new Error('Host callbacks are not observation data'); });
  const acceptedNative = normalizeJessicaCompletion(f.input);
  assert.deepEqual(JSON.parse(JSON.stringify(acceptedNative.result.facts.data)), f.input.tool.value.data);
  const factory = createJessicaCompletionToolFactory({ async readNativeCompletion() { return f.input; },
    jsonResult: value => ({ content: [{ type: 'text', text: JSON.stringify(value) }], details: value }) });
  const caller = f.input.binding.caller; assert(caller);
  const context = { agentId: 'main', sessionKey: caller.sessionKey, sessionId: caller.sessionId,
    assertInvocationCurrent() { assert(f.f.state.live); } };
  assert.equal(factory({ ...context, agentId: 'jessica-vacuum' }), null);
  const tool = factory(context); assert(tool && !Array.isArray(tool));
  assert.deepEqual((await tool.execute('validate', { runId: f.input.binding.runId })).details, { validated: true, result: acceptedNative.result });
  await assert.rejects(tool.execute('duplicate', { runId: f.input.binding.runId }));
  const foreign = factory({ ...context, sessionId: 'foreign-parent' }); assert(foreign && !Array.isArray(foreign));
  await assert.rejects(foreign.execute('foreign', { runId: f.input.binding.runId }));
  f.f.state.live = false; assert.throws(() => validateCompletion(acceptedNative.record, acceptedNative.authority));
  f.input.custody = { assertCurrent() {} };
  assert.throws(() => validateCompletion(acceptedNative.record, acceptedNative.authority), /custody unavailable/);
  for (const mode of ['run', 'oversized-foreign-run', 'session', 'error', 'changed-tool', 'duplicate', 'reordered', 'false-custody', 'async-custody', 'known-facts', 'unknown-version', 'converted-carrier'] as const) {
    const g = native();
    if (mode === 'run') g.input.terminal.runId = 'foreign';
    if (mode === 'oversized-foreign-run') {
      g.input.terminal.runId = 'foreign';
      g.input.terminal.messages[2] = { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(16385) }] };
    }
    if (mode === 'session') g.input.tool.sessionId = 'foreign';
    if (mode === 'error') g.input.after.error = 'native tool failed';
    if (mode === 'changed-tool') g.input.tool.value = { ...g.input.tool.value, operation: 'foreign' };
    if (mode === 'duplicate') g.input.terminal.messages.splice(2, 0, g.input.terminal.messages[1]);
    if (mode === 'reordered') [g.input.terminal.messages[0], g.input.terminal.messages[1]] = [g.input.terminal.messages[1], g.input.terminal.messages[0]];
    if (mode === 'false-custody') g.input.custody = { assertCurrent() { return false; } };
    if (mode === 'async-custody') g.input.custody = { async assertCurrent() {} };
    if (mode === 'known-facts') g.input.knownFacts.data = { invented: true };
    if (mode === 'unknown-version') Reflect.set(g.input.tool.value, 'schemaVersion', '2');
    if (mode === 'converted-carrier') Reflect.set(g.input.tool, 'value', createCompletionDomainResult(g.f.record, g.f.authority));
    assert.throws(() => normalizeJessicaCompletion(g.input), mode);
  }
});

test('mutation reporting failure preserves verified effects in controlled UNKNOWN settlement without replay', () => {
  for (const fault of ['malformed', 'oversized', 'uncertainty-capacity', 'missing', 'terminal-error', 'foreign-facts', 'legacy-tool-report'] as const) {
    const g = native();
    const details = [{ kind: 'jessica-dispatch', operationId: 'original-operation', verified: true }];
    Reflect.set(g.input, 'validateTool', () => { assert(g.f.state.live); });
    g.input.tool.name = 'jessica_execute' as typeof g.input.tool.name;
    g.input.tool.value.operation = 'clean'; g.input.tool.value.data = { operationId: 'original-operation' };
    g.input.knownFacts.operation = 'clean'; g.input.knownFacts.data = g.input.tool.value.data; g.input.knownFacts.effects = details;
    if (fault === 'uncertainty-capacity') g.input.knownFacts.uncertainty = Array.from({ length: 64 }, (_, i) => ({ code: 'EXISTING_UNCERTAINTY', detail: `Retained domain observation ${i}` }));
    const carrier = { content: [{ type: 'text', text: JSON.stringify(g.input.tool.value) }], details: g.input.tool.value };
    g.input.after.value = carrier;
    g.input.executionEvidence = unitToolEvidence(g.input);
    g.input.terminal.messages = [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'tool-call', name: 'jessica_execute' }] },
      { role: 'toolResult', toolCallId: 'tool-call', toolName: 'jessica_execute', ...carrier },
      { role: 'assistant', content: [{ type: 'text', text: fault === 'legacy-tool-report'
        // Retained legacy domain guidance instructed copying this raw carrier.
        ? JSON.stringify(g.input.tool.value) : fault === 'foreign-facts'
          ? JSON.stringify({ ...g.f.proposal, facts: { ...g.f.proposal.facts, data: { invented: true } } }) : '{bad json' }] },
    ];
    if (fault === 'missing') g.input.terminal.messages.pop();
    if (fault === 'oversized') g.input.terminal.messages[2] = { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(16385) }] };
    if (fault === 'terminal-error') g.input.terminal.success = false;
    const recovered = normalizeJessicaCompletion({ ...g.input, tool: { ...g.input.tool, name: 'jessica_execute' }, projectEffects: effects => ({
      status: 'known', refs: ['original-operation'], details: effects, reconciliation: { required: false, reason: null },
    }) });
    assert.equal(recovered.record.completion.outcome, 'FAILED'); assert.equal(recovered.record.facts.status, 'unknown');
    assert.equal(recovered.result.outcome.disposition, 'unresolved'); assert.equal(recovered.result.outcome.status, 'unknown');
    assert.deepEqual(JSON.parse(JSON.stringify(recovered.result.effects.details)), details);
    assert.deepEqual(recovered.result.effects.refs, ['original-operation']); assert.equal(recovered.result.effects.status, 'known');
    assert.equal(recovered.record.userResponse.state, 'unavailable');
    if (fault === 'legacy-tool-report') assert.equal(recovered.record.completion.gaps[0]?.code, 'REPORT');
    assert.deepEqual(JSON.parse(JSON.stringify(recovered.result.uncertainty)), g.input.knownFacts.uncertainty);
    if (fault === 'uncertainty-capacity') {
      assert.deepEqual(JSON.parse(JSON.stringify(recovered.result.uncertainty)), g.input.knownFacts.uncertainty);
      assert(recovered.result.evidence.gaps.some(gap => gap.code === 'REPORT'));
    }
    const response = createResponseV3Envelope({ messageCandidate: null }, {
      requestId: 'request', source: { type: 'main', agentId: 'main', runId: 'parent-run' }, results: [recovered.result],
      lifecycle: { domainExecution: 'uncertain', failure: null },
      responsePolicy: { preferredMode: 'deterministic', allowedModes: ['deterministic', 'safe_failure'] },
    });
    const controlled = controlResponse(response, { language: 'he', now: '2026-10-26T08:01:00Z', timezone: 'Asia/Jerusalem',
      assertResponseCurrent() { validateCompletion(recovered.record, recovered.authority); }, renderDomainResult: renderJessicaDomainResult });
    assert.equal(controlled.mode, 'deterministic'); assert.match(controlled.rendered?.message ?? '', /לא אבצע.*שוב אוטומטית/u);
    g.f.state.live = false;
    assert.throws(() => validateCompletion(recovered.record, recovered.authority));
  }
});

test('native recovery is nonexpanding for accepted byte/count boundaries and preserves all authoritative facts', () => {
  const unavailable = { state: 'unavailable' as const, reason: { code: 'RUNTIME_WORDING_UNAVAILABLE',
    detail: 'No owner-authored usable message is retained.' } };
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const classes = [
    { status: 'success', count: 0, atom: 'x' }, { status: 'partial', count: MAX_WARNINGS, atom: 'א' },
    { status: 'failure', count: MAX_WARNINGS, atom: '\n' }, { status: 'unknown', count: MAX_WARNINGS, atom: '😀' },
  ] as const;
  for (const { status, count, atom } of classes) for (const budget of [MAX_BYTES - 1, MAX_BYTES]) {
    for (const success of [true, false]) {
      const g = native(), facts = g.input.knownFacts;
      facts.status = status;
      facts.effects = Array.from({ length: count || 1 }, (_, i) => ({ ref: `effect-${i}`, possible: true }));
      facts.uncertainty = Array.from({ length: count }, (_, i) => ({ code: 'EXISTING_UNCERTAINTY', detail: `Keep ${i}` }));
      facts.warnings = Array.from({ length: count }, (_, i) => ({ code: 'EXISTING_WARNING', detail: `Keep ${i}` }));
      facts.verificationScope = Array.from({ length: count || 1 }, (_, i) => `scope-${i}`);
      facts.error = status === 'failure' ? { code: 'DOMAIN_FAILURE', detail: 'Preserve the domain failure.' } : null;
      const padding = Array.from({ length: 256 }, () => '');
      facts.data = { padding };
      const baseline = { schemaVersion: 6, kind: 'domain-task', binding: g.input.binding, facts,
        results: [], userResponse: unavailable, completion: { outcome: 'NORMAL', gaps: [] } };
      let remaining = budget - size(baseline);
      const atomBytes = size(atom) - 2;
      for (let i = 0; i < padding.length && remaining; i++) {
        const n = Math.min(Math.floor(16384 / atom.length), Math.floor(remaining / atomBytes));
        padding[i] = atom.repeat(n); remaining -= n * atomBytes;
        if (remaining < atomBytes && padding[i]!.length < 16384) {
          padding[i] += 'x'.repeat(remaining); remaining = 0;
        }
      }
      assert.equal(remaining, 0); assert.equal(size(baseline), budget);
      const authority = createCompletionAuthority({ ...g.f.evidence, knownFacts: facts }, g.f.custody);
      const accepted = acceptAgentCompletion({ ...g.f.proposal, facts, userResponse: unavailable }, authority);
      assert.equal(size(accepted), budget, 'the exact boundary payload is accepted before recovery');
      Object.assign(g.input.tool.value, { status, data: facts.data, warnings: facts.warnings, error: facts.error });
      const carrier = { content: [{ type: 'text', text: JSON.stringify(g.input.tool.value) }], details: g.input.tool.value };
      g.input.after.value = carrier;
    g.input.executionEvidence = unitToolEvidence(g.input);
      g.input.terminal.success = success;
      g.input.terminal.messages = [
        { role: 'assistant', content: [{ type: 'toolCall', id: 'tool-call', name: 'jessica_read' }] },
        { role: 'toolResult', toolCallId: 'tool-call', toolName: 'jessica_read', ...carrier },
        { role: 'assistant', content: [{ type: 'text', text: '{bad json' }] },
      ];
      const original = JSON.stringify(facts);
      const recovered = settleNativeDomainCompletion(g.input);
      assert.equal(recovered.record.completion.outcome, 'FAILED');
      assert.deepEqual(JSON.parse(JSON.stringify(recovered.record.facts)), { ...JSON.parse(original), status: 'unknown' });
      assert.equal(JSON.stringify(facts), original, 'recovery never mutates authoritative evidence');
      assert(size(recovered.record) <= size(accepted), 'recovery never consumes more bytes than its accepted baseline');
      assert.equal(recovered.record.completion.gaps.length, 1);
      assert.equal(recovered.record.completion.gaps[0]?.code, success ? 'REPORT' : 'RUN');
      assert.equal(recovered.record.userResponse.state, 'unavailable');
      const result = createCompletionDomainResultV3(recovered.record, recovered.authority, { projectEffects: details => ({
        status: 'possible', refs: [], details, reconciliation: { required: true, reason: 'EFFECT_ACK_UNKNOWN' },
      }) });
      assert.equal(result.effects.status, 'possible'); assert(result.effects.reconciliation.required);
      assert.equal(result.effects.reconciliation.reason, 'EFFECT_ACK_UNKNOWN');
      assert.equal(JSON.stringify(result.effects.details), JSON.stringify(recovered.record.facts.effects));
      assert.equal(result.outcome.status, 'unknown');
      assert.equal(renderJessicaDomainResult(result, { language: 'en' }).kind, count ? 'unsupported' : 'rendered',
        'warnings remain authoritative and cannot disappear into generic wording');
      const forged = JSON.parse(JSON.stringify(recovered.record));
      forged.userResponse.reason.detail = 'It worked.';
      assert.throws(() => validateCompletion(forged, recovered.authority), /completion_runtime_response_mismatch/);
      if (budget === MAX_BYTES) {
        const oversized = structuredClone(facts);
        assert(oversized.data && typeof oversized.data === 'object' && !Array.isArray(oversized.data));
        const more = oversized.data.padding; assert(Array.isArray(more));
        const index = more.findIndex(item => typeof item === 'string' && item.length < 16384);
        assert(index >= 0); more[index] += 'x';
        assert.throws(() => createCompletionAuthority({ ...g.f.evidence, knownFacts: oversized }, g.f.custody), /json_bytes_exceeded/);
      }
      g.f.state.live = false;
      assert.throws(() => validateCompletion(recovered.record, recovered.authority), /custody unavailable/);
    }
  }
});

test('explicit domain-only v6 preserves full facts, wording and DomainResultV2 without fabricated generations', () => {
  const f = accepted(); assert.equal(f.record.schemaVersion, BOUNDED_COMPLETION_SCHEMA_VERSION);
  assert.equal(f.record.completion.outcome, 'NORMAL');
  assert.deepEqual(JSON.parse(JSON.stringify(f.record.facts)), f.facts);
  assert.deepEqual(JSON.parse(JSON.stringify(f.record.userResponse)), f.proposal.userResponse);
  assert(!JSON.stringify(f.record).includes('Generation')); assert.deepEqual(f.record.results, []);
  assert(Object.isFrozen(f.record.binding)); assert(Object.isFrozen(f.record.facts.data));
  assert.deepEqual(validateCompletion(structuredClone(f.record), f.authority), f.record);
  const result = createCompletionDomainResult(f.record, f.authority, { expectedRunId: f.binding.runId });
  assert.equal(result.executionMode, 'agentic'); assert.equal(result.outcome.status, 'success');
  assert.deepEqual(result.facts.data, f.record.facts.data); assert.equal(JSON.stringify(result.content), JSON.stringify(f.record.userResponse));
  assert.deepEqual(JSON.parse(JSON.stringify(renderJessicaDomainResult(result, { language: 'en', now: '2026-10-26T08:00:30Z' }))),
    { kind: 'rendered', text: 'Jessica is docked with 90% battery.', pendingContext: null });
  assert.equal(renderJessicaDomainResult(result, { language: 'he' }).kind, 'unsupported');
  assert.equal(renderJessicaDomainResult({ ...result, warnings: [{ code: 'QUALIFIED', message: 'Do not omit.' }] }, { language: 'en' }).kind, 'unsupported');
  assert.equal(COMPLETION_SCHEMA_VERSION, 3); assert.equal(CURRENT_COMPLETION_SCHEMA_VERSION, 4);
  assert.equal(SUCCESSOR_COMPLETION_SCHEMA_VERSION, 5);
});

test('v6 verified facts, not contradictory agent wording, determine the authorized Response v3', () => {
  const f = fixture();
  const authority = createCompletionAuthority(f.evidence, f.custody);
  const record = acceptAgentCompletion({ ...f.proposal, userResponse: { state: 'usable', language: 'he',
    text: 'Jessica סיימה לנקות את כל הבית והסוללה מלאה.' } }, authority);
  const result = createCompletionDomainResult(record, authority);
  assert(record.userResponse.state === 'usable');
  const response = createResponseV3Envelope({ messageCandidate: { text: record.userResponse.text, language: record.userResponse.language } }, {
    requestId: 'request', source: { type: 'direct', executionMode: 'agentic', agentId: 'jessica-vacuum', runId: f.binding.runId },
    results: [result], lifecycle: { domainExecution: 'attempted', failure: null },
    responsePolicy: { preferredMode: 'pass_through', allowedModes: ['pass_through', 'deterministic', 'safe_failure'] } });
  const controlled = controlResponse(response, { language: 'he', now: '2026-10-26T08:01:00Z', timezone: 'Asia/Jerusalem',
    assertResponseCurrent(value) { f.custody.assertCurrent(f.binding); assert.deepEqual(value, response); },
    renderDomainResult: renderJessicaDomainResult });
  assert.equal(controlled.mode, 'deterministic');
  assert.match(controlled.rendered?.message ?? '', /docked.*90%/);
  assert(!controlled.rendered?.message.includes('כל הבית'));
  assert(!controlled.rendered?.message.includes('מלאה'));
  const malformed = { ...result, facts: { ...result.facts, data: { state: 'docked', batteryLevel: 90 } } };
  assert.equal(renderJessicaDomainResult(malformed, { language: 'he', now: '2026-10-26T08:01:00Z' }).kind, 'unsupported');
  for (const now of [undefined, 'invalid', '2026-10-26T07:59:59Z', '2026-10-26T08:01:01Z']) {
    assert.equal(renderJessicaDomainResult(result, { language: 'he', ...(now === undefined ? {} : { now }) }).kind, 'unsupported');
  }
});

test('v6 cannot be enabled by serialized evidence, missing/asynchronous custody or altered version semantics', async () => {
  const f = fixture();
  assert.throws(() => createCompletionAuthority(f.evidence), /live_custody_required/);
  for (const assertCurrent of [() => false, async () => { throw new Error('closed'); }]) {
    assert.throws(() => createCompletionAuthority(f.evidence, { assertCurrent }), /custody/);
  }
  const legacy = { ...f.evidence, schemaVersion: 5, binding: { ...f.binding, runGeneration: 1, sessionGeneration: 1,
    conversationGeneration: 1, caller: { ...f.binding.caller, runGeneration: 1, sessionGeneration: 1 } } };
  const oldAuthority = createCompletionAuthority(legacy);
  assert.throws(() => createCompletionAuthority(legacy, f.custody), /version_mismatch/);
  assert.throws(() => createCompletionAuthority({ ...f.evidence, binding: legacy.binding }, f.custody), /binding_shape/);
  assert.throws(() => createCompletionAuthority({ ...f.evidence, schemaVersion: 7 }, f.custody), /version_or_kind/);
  assert.throws(() => createCompletionAuthority({ ...f.evidence, kind: 'agent-run' }, f.custody), /native_evidence_invalid/);
  const current = accepted();
  assert.throws(() => validateCompletion(current.record, oldAuthority), /version_or_kind/);
  assert.throws(() => validateCompletion(current.record, {}), /authority_required/);
  assert.throws(() => createCompletionDomainResult(current.record, current.authority, { expectedRunId: 'foreign' }), /run_mismatch/);
  await new Promise<void>(resolve => setImmediate(resolve));
});

test('all v6 production and consumption boundaries revalidate custody after cancellation, revocation or lost terminal evidence', async () => {
  for (const invalidate of [
    (state: ReturnType<typeof fixture>['state']) => { state.live = false; },
    (state: ReturnType<typeof fixture>['state']) => { state.runId = 'foreign-run'; },
    (state: ReturnType<typeof fixture>['state']) => { state.terminal = false; },
    (state: ReturnType<typeof fixture>['state']) => { state.callsComplete = false; },
  ]) {
    const f = accepted(); await Promise.resolve(); invalidate(f.state);
    for (const operation of [() => validateCompletion(f.record, f.authority),
      () => acceptAgentCompletion(f.proposal, f.authority), () => reconstructCompletion(f.authority),
      () => completionProposalSchema(f.authority), () => createCompletionDomainResult(f.record, f.authority)]) {
      assert.throws(operation);
    }
  }
  const f = fixture(); let checks = 0;
  assert.throws(() => createCompletionAuthority(f.evidence, { assertCurrent() {
    assert(++checks < 2, 'revoked during construction');
  } }), /revoked during construction/);
  const g = accepted();
  // The live callback is captured once; replacing its property cannot resurrect retired authority.
  g.state.live = false; g.custody.assertCurrent = () => {};
  assert.throws(() => validateCompletion(g.record, g.authority));
});

test('v6 revalidates after domain-owned effect projection and never converts possible/missing effects into none', () => {
  const f = fixture(); f.facts.effects = [{ kind: 'possibly_started' }]; f.facts.uncertainty = [{ kind: 'ack_lost' }];
  const authority = createCompletionAuthority(f.evidence, f.custody), record = acceptAgentCompletion(f.proposal, authority);
  assert.throws(() => createCompletionDomainResult(record, authority), /projection_required/);
  const effects = (details: readonly unknown[]) => ({ status: 'possible', refs: ['original-operation'], details,
    reconciliation: { required: true, reason: 'UNKNOWN_EFFECT' } });
  const projected = createCompletionDomainResult(record, authority, { projectEffects: effects });
  assert.equal(projected.effects.status, 'possible'); assert.equal(projected.effects.reconciliation.required, true);
  assert.equal(renderJessicaDomainResult(projected, { language: 'en' }).kind, 'unsupported');
  assert.throws(() => createCompletionDomainResult(record, authority, { projectEffects(details) {
    f.state.live = false; return effects(details);
  } }), /custody unavailable/);
  const g = fixture(); const { effects: _missing, ...knownFacts } = g.facts;
  const recovery = createCompletionAuthority({ ...g.evidence, knownFacts, coverage: 'incomplete', origin: 'runtime' }, g.custody);
  const failed = reconstructCompletion(recovery); assert.equal(failed.completion.outcome, 'FAILED');
  const outcome = createCompletionDomainResult(failed, recovery);
  assert.equal(outcome.effects.status, 'possible'); assert(outcome.effects.reconciliation.required);
  assert.throws(() => acceptAgentCompletion(g.proposal, recovery), /origin_mismatch/);
});

test('Completion preserves an explicit possible-effect projection with no established effect details', () => {
  for (const project of [createCompletionDomainResult, createCompletionDomainResultV3]) {
    const f = accepted(); let projected = 0;
    const result = project(f.record, f.authority, { projectEffects(details) {
      projected++; assert.deepEqual(details, []);
      return { status: 'possible', refs: [], details: [], reconciliation: { required: true, reason: 'TRANSACTION_UNVERIFIED' } };
    } });
    assert.equal(projected, 1); assert.equal(result.effects.status, 'possible');
    assert.equal(result.effects.reconciliation.required, true);
    assert.throws(() => project(f.record, f.authority, { projectEffects() {
      f.state.live = false;
      return { status: 'none', refs: [], details: [], reconciliation: { required: false, reason: null } };
    } }), /custody unavailable/);
  }
});

test('v6 rejects foreign ownership, ineligible continuation/delivery, nested or duplicate records and over-bound carriers', () => {
  const f = fixture();
  for (const binding of [ { ...f.binding, agentId: 'main' }, { ...f.binding, taskId: null },
    { ...f.binding, caller: null }, { ...f.binding, caller: { ...f.binding.caller, runId: f.binding.runId } },
    { ...f.binding, completionTarget: 'NATIVE' },
    { ...f.binding, deliveryPolicy: { eligible: true, reason: null } },
    { ...f.binding, runGeneration: 1 } ]) {
    assert.throws(() => createCompletionAuthority({ ...f.evidence, binding }, f.custody));
  }
  const value = accepted();
  for (const results of [[value.record], [value.record, value.record]]) {
    assert.throws(() => createCompletionAuthority({ ...f.evidence, results }, f.custody));
  }
  assert.throws(() => createCompletionAuthority({ ...f.evidence,
    knownFacts: { ...f.facts, data: Array(17).fill('x'.repeat(16384)) } }, f.custody), /bytes_exceeded|array_bound/);
  assert.throws(() => acceptAgentCompletion({ ...value.proposal, userResponse: { ...value.proposal.userResponse, text: 'x'.repeat(4097) } }, value.authority));
});

test('Jessica adapter rejects unknown result-version opt-in without silent legacy fallback', () => {
  const g = native(); Reflect.set(g.input, 'resultVersion', 99);
  assert.throws(() => normalizeJessicaCompletion(g.input), /domain_result_version/);
});

describe('Native completion binding', () => {
  const parentSessionKey = 'agent:main:whatsapp:direct:oren';
  const parentSessionId = 'native-parent-session';
  const parentRunId = 'native-parent-turn';
  const childRunId = 'native-child-run';
  const childSessionKey = 'agent:jessica-vacuum:subagent:native-child';
  const requestId = 'channel-user:v1:canonical-source';
  const commitment = { requestId, sessionId: parentSessionId, owner: 'main', phase: 'committed' };
  const bindingInput = { commitment, sourceTurnId: requestId, parentSessionKey,
    parentSessionId, parentRunId, childRunId, childSessionKey,
    executionOwner: 'jessica-vacuum', completionTarget: 'CALLER' };
  const result = { schemaVersion: 1, domainSchemaVersion: '1', taskId: 'native-task',
    status: 'success', domain: 'jessica-vacuum', operation: 'status', verified: true,
    data: { observedAt: '2026-09-27T07:00:00Z' }, warnings: [], error: null,
    pendingContext: null, messageCandidate: null };
  const native = (binding: ReturnType<typeof bindNativeCompletion>, overrides: object = {}) => ({ binding, commitment,
    parentSession: { sessionKey: parentSessionKey, sessionId: parentSessionId },
    child: { runId: childRunId, childSessionKey, requesterSessionKey: parentSessionKey,
      requesterTurnRunId: parentRunId, agentId: 'jessica-vacuum',
      execution: { status: 'terminal', outcome: { status: 'ok' } } },
    task: { taskId: 'native-task', runId: childRunId, childSessionKey,
      agentId: 'jessica-vacuum', runtime: 'subagent', status: 'succeeded' },
    result, ...overrides });

  test('CALLER receives only its bound child as a structured result', () => {
    const binding = bindNativeCompletion(bindingInput);
    const admission = validateNativeCompletion(native(binding));
    assert.equal(admission.destination, 'CALLER');
    assert.equal(admission.callerRunId, parentRunId);
    assert.deepEqual(JSON.parse(JSON.stringify(admission.result)), result);
    assert.equal(Object.hasOwn(admission, 'recipient'), false);
    assert.equal(validateNativeCompletion(native(binding, {
      task: { ...native(binding).task, status: 'running' },
    })).taskId, 'native-task');
  });

  test('direct result stays in RESPONSE_CONTROLLER handoff without Main wrapper', () => {
    const directCommitment = { ...commitment, owner: 'jessica-vacuum' };
    const binding = bindNativeCompletion({ ...bindingInput, commitment: directCommitment,
      completionTarget: 'RESPONSE_CONTROLLER', parentRunId: null });
    const admission = validateNativeCompletion(native(binding, { commitment: directCommitment,
      child: { ...native(binding).child, requesterTurnRunId: null } }));
    assert.equal(admission.destination, 'RESPONSE_CONTROLLER');
    assert.equal(binding.parentRunId, null);
    assert.throws(() => bindNativeCompletion({ ...bindingInput, commitment: directCommitment,
      completionTarget: 'RESPONSE_CONTROLLER' }), /binding_unavailable/);
    assert.equal(admission.callerRunId, null);
    assert.equal(admission.result.taskId, 'native-task');
  });

  test('foreign, stale, contradictory and unverified facts cannot enter completion', () => {
    assert.throws(() => bindNativeCompletion({ ...bindingInput, sourceTurnId: 'another' }),
      /binding_unavailable/);
    assert.throws(() => bindNativeCompletion({ ...bindingInput, commitment: { ...commitment,
      sessionId: 'replaced' } }), /binding_unavailable/);
    const binding = bindNativeCompletion(bindingInput);
    for (const sample of [
      { parentSession: { sessionKey: parentSessionKey, sessionId: 'replaced' } },
      { child: { ...native(binding).child, requesterTurnRunId: 'other-turn' } },
      { child: { ...native(binding).child, requesterSessionKey: 'agent:other:main' } },
      { task: { ...native(binding).task, status: 'queued' } },
      { result: { ...result, taskId: 'other-task' } },
      { result: { ...result, verified: false } },
    ]) assert.throws(() => validateNativeCompletion(native(binding, sample)));
  });
});

describe('Completion v5 reader', () => {
  // Synthetic trusted-owner inputs exercise the inactive contract, not host custody.
  const copy = (value: unknown) => JSON.parse(JSON.stringify(value));
  const response = { state: 'usable', text: 'Cleaning started.', language: 'en' };
  const facts = (changes: Record<string, unknown> = {}): Record<string, unknown> => ({ status: 'success', domain: 'jessica-vacuum',
    domainSchemaVersion: '1', operation: 'clean', verified: true,
    verificationScope: ['command_started'], data: { operationId: 'original-operation', started: true },
    warnings: [], error: null, effects: [{ kind: 'command_started', operationId: 'original-operation' }],
    uncertainty: [{ kind: 'physical_completion_not_established' }], pendingContext: null, ...changes });
  const caller = (changes = {}) => ({ runId: 'main-run', runGeneration: 1, agentId: 'main',
    sessionKey: 'agent:main:owner', sessionId: 'main-session', sessionGeneration: 1, ...changes });
  const binding = (changes = {}) => ({ inputId: 'original-input', admissionId: 'admission-2',
    conversationId: 'conversation-1', conversationGeneration: 1,
    runId: 'domain-run', runGeneration: 1, agentId: 'jessica-vacuum',
    sessionKey: 'agent:jessica-vacuum:child', sessionId: 'domain-session', sessionGeneration: 1,
    domain: 'jessica-vacuum', taskId: 'task-1', caller: caller(), completionTarget: 'CALLER',
    authorizationId: 'original-grant', parentContinuation: { eligible: true, reason: null },
    deliveryPolicy: { eligible: false, reason: null }, ...changes });
  const evidence = (changes = {}) => ({ schemaVersion: SUCCESSOR_COMPLETION_SCHEMA_VERSION,
    kind: 'domain-task', binding: binding(), knownFacts: facts(), results: [],
    coverage: 'complete', gaps: [], origin: 'agent', ...changes });
  function accepted(native = evidence(), userResponse: unknown = response) {
    const authority = createCompletionAuthority(native);
    const record = native.origin === 'runtime' ? reconstructCompletion(authority) :
      acceptAgentCompletion({ schemaVersion: SUCCESSOR_COMPLETION_SCHEMA_VERSION,
        kind: native.kind, facts: native.knownFacts, userResponse }, authority);
    assert.equal(record.schemaVersion, 5);
    return { record, authority };
  }
  function child(index: number, changes: Record<string, unknown> & { binding?: object } = {}, userResponse: unknown = response) {
    return accepted(evidence({ ...changes, binding: binding({ inputId: `input-${index}`,
      admissionId: `admission-${index}`, runId: `domain-run-${index}`, taskId: `task-${index}`,
      sessionKey: `agent:jessica-vacuum:${index}`, sessionId: `session-${index}`, ...changes.binding }) }), userResponse);
  }
  function main(results: unknown[] = [], changes: Record<string, unknown> & { binding?: object; knownFacts?: object } = {}) {
    return accepted(evidence({ ...changes, kind: 'agent-run',
      binding: binding({ ...caller(), admissionId: 'main-admission', taskId: null, domain: null,
        caller: null, completionTarget: 'RESPONSE_CONTROLLER',
        parentContinuation: { eligible: false, reason: null },
        deliveryPolicy: { eligible: true, reason: null }, ...changes.binding }),
      knownFacts: facts({ domain: null, domainSchemaVersion: null, operation: null,
        verified: results.length ? true : 'not_applicable',
        verificationScope: results.length ? ['retained_domain_results'] : [],
        data: { answer: 'Owner-authored answer' }, effects: [], uncertainty: [], ...changes.knownFacts }), results }));
  }
  function roundTrip({ record, authority }: ReturnType<typeof accepted>) {
    assert.deepEqual(copy(validateCompletion(copy(record), authority)), copy(record));
    assert.ok(Object.isFrozen(record));
  }

  test('validated domain Run projects the same Domain Result structure without lifecycle fields', () => {
    const value = accepted(evidence({ knownFacts: facts({ effects: [] }) }));
    const result = createCompletionDomainResult(value.record, value.authority);
    assert.deepEqual(Object.keys(result).sort(), Object.keys(DOMAIN_RESULT_OUTPUT_SCHEMA.properties).sort());
    assert.equal(result.executionMode, 'agentic');
    assert.equal(result.kind, 'benson.domain-result');
    assert.equal(result.outcome.status, 'success');
    assert.deepEqual(copy(result.content), response);
    assert.deepEqual(copy(result.facts.data), copy(value.record.facts.data));
    for (const key of ['binding', 'completion', 'runId', 'authorizationId']) assert.equal(Object.hasOwn(result, key), false);
    assert.ok(Object.isFrozen(result.facts.data));
    assert.throws(() => createCompletionDomainResult({ ...value.record, executionMode: 'deterministic' },
      value.authority), /completion_shape/);
    const different = accepted(evidence({ binding: binding({ runId: 'different-run' }) }));
    assert.throws(() => createCompletionDomainResult(value.record, different.authority), /binding_mismatch/);
    assert.throws(() => createCompletionDomainResult(value.record, {}), /authority_required/);
    const workflow = main();
    assert.throws(() => createCompletionDomainResult(workflow.record, workflow.authority), /version_or_kind/);
  });

  test('Domain Result retains business outcome when reporting fails and never invents a version', () => {
    const knownFacts = facts({ effects: [], verified: 'unknown', verificationScope: [] });
    delete knownFacts.verified;
    delete knownFacts.domainSchemaVersion;
    const value = accepted(evidence({ knownFacts, origin: 'runtime' }));
    const result = createCompletionDomainResult(value.record, value.authority);
    assert.equal(value.record.completion.outcome, 'FAILED');
    assert.equal(result.outcome.status, 'success');
    assert.equal(result.facts.verified, 'unknown');
    assert.equal(result.domain, 'jessica-vacuum');
    assert.equal(result.domainSchemaVersion, null);
    assert.deepEqual(copy(result.evidence.gaps), copy(value.record.completion.gaps));
    assert.equal(result.content?.state, 'unavailable');
    assert.throws(() => validateDomainResult({ ...copy(result), evidence: { observations: [], gaps: [] } }),
      /version_missing|semantics/);
    const unrelated = copy(result);
    unrelated.evidence.gaps = [{ code: 'UNRELATED', path: 'other', detail: 'Other problem' }];
    assert.throws(() => validateDomainResult(unrelated), /version_missing|semantics/);
  });

  test('known and possible effects retain domain-owned details; missing effects require reconciliation', () => {
    const value = accepted();
    assert.throws(() => createCompletionDomainResult(value.record, value.authority), /projection_required/);
    for (const status of ['known', 'possible']) {
      const result = createCompletionDomainResult(value.record, value.authority, {
        projectEffects: details => ({ status, refs: ['original-operation'], details,
          reconciliation: { required: status === 'possible', reason: status === 'possible' ? 'DOMAIN_RECONCILIATION' : null } }),
      });
      assert.deepEqual(copy(result.effects.details), copy(value.record.facts.effects));
      assert.deepEqual(copy(result.uncertainty), copy(value.record.facts.uncertainty));
    }
    assert.throws(() => createCompletionDomainResult(value.record, value.authority, {
      projectEffects: () => ({ status: 'none', refs: [], details: [], reconciliation: { required: false, reason: null } }),
    }), /details_mismatch/);
    assert.throws(() => createCompletionDomainResult(value.record, value.authority, {
      projectEffects: async details => ({ details }),
    }), /synchronous/);
    const knownFacts = facts(); delete knownFacts.effects;
    const incomplete = accepted(evidence({ knownFacts, origin: 'runtime' }));
    const result = createCompletionDomainResult(incomplete.record, incomplete.authority);
    assert.equal(result.effects.status, 'possible');
    assert.equal(result.effects.reconciliation.required, true);
    assert.deepEqual(copy(result.effects.refs), []);
    assert.throws(() => validateDomainResult({ ...copy(result), effects: {
      status: 'none', refs: [], details: [], reconciliation: { required: false, reason: null } } }), /effects_evidence/);
  });

  test('not_applicable recovery preserves missing effects without claiming no effects', () => {
    const knownFacts = facts({ status: 'not_applicable', verified: 'not_applicable', verificationScope: [] });
    delete knownFacts.effects;
    const value = accepted(evidence({ knownFacts, origin: 'runtime' }));
    const result = createCompletionDomainResult(value.record, value.authority);
    assert.equal(result.outcome.status, 'not_applicable');
    assert.equal(result.facts.verified, 'not_applicable');
    assert.equal(result.effects.status, 'possible');
    assert.equal(result.effects.reconciliation.required, true);
    assert.deepEqual(copy(result.evidence.gaps), copy(value.record.completion.gaps));
    const unrelated = copy(result);
    unrelated.evidence.gaps = [{ code: 'FACT_NOT_ESTABLISHED', path: 'facts.error', detail: 'Error missing' }];
    assert.throws(() => validateDomainResult(unrelated), /domain_result_semantics/);
    const known = copy(unrelated);
    known.effects = { status: 'known', refs: ['original-operation'], details: [{ kind: 'command_started' }],
      reconciliation: { required: false, reason: null } };
    assert.throws(() => validateDomainResult(known), /domain_result_semantics/);
  });

  test('Domain Result preserves partial, unknown, clarification and failure without claiming success', () => {
    const pendingContext = { schemaVersion: 1, value: { question: 'Which room?' },
      binding: { requesterId: 'owner', conversationId: 'conversation-1' }, expiresAt: '2026-10-12T00:00:00Z' };
    for (const status of ['partial', 'unknown', 'clarification_required', 'failure', 'not_applicable']) {
      const value = accepted(evidence({ knownFacts: facts({ status, effects: [],
        verified: status === 'not_applicable' ? 'not_applicable' : false,
        verificationScope: [], error: status === 'failure' ? { code: 'DOMAIN_FAILURE' } : null,
        pendingContext: status === 'clarification_required' ? pendingContext : null }) }));
      const result = createCompletionDomainResult(value.record, value.authority);
      assert.equal(result.outcome.status, status);
      assert.deepEqual(copy(result.pendingContext), copy(value.record.facts.pendingContext));
      assert.deepEqual(copy(result.failures.domain), copy(value.record.facts.error));
    }
  });

  test('v5 is explicit; legacy versions/defaults and no-Run contracts are separate', () => {
    assert.equal(COMPLETION_SCHEMA_VERSION, 3);
    assert.equal(CURRENT_COMPLETION_SCHEMA_VERSION, 4);
    assert.equal(SUCCESSOR_COMPLETION_SCHEMA_VERSION, 5);
    for (const schemaVersion of [1, 2, 7, '5', null, undefined]) {
      assert.throws(() => createCompletionAuthority(evidence({ schemaVersion })), /version_or_kind/);
    }
    const { schemaVersion: _omitted, ...implicit } = evidence();
    assert.throws(() => createCompletionAuthority(implicit), /binding_shape/);
    for (const kind of ['final-workflow', 'benson.no-run', 'benson.source-input']) {
      assert.throws(() => createCompletionAuthority(evidence({ kind })), /native_evidence_invalid/);
    }
    const { authority } = accepted();
    assert.throws(() => validateCompletion({ schemaVersion: 1, kind: 'benson.no-run' }, authority));
  });

  test('direct domain Run settles without a workflow/final wrapper or extra child', () => {
    const value = accepted(evidence({ binding: binding({ caller: null,
      completionTarget: 'RESPONSE_CONTROLLER', parentContinuation: { eligible: false, reason: null },
      deliveryPolicy: { eligible: true, reason: null } }) }));
    roundTrip(value);
    assert.equal(value.record.kind, 'domain-task');
    assert.equal(value.record.results.length, 0);
    assert.equal(value.record.completion.outcome, 'NORMAL');
    assert.deepEqual(copy(value.record.facts), facts());
    assert.deepEqual(copy(value.record.userResponse), response);
  });

  test('headless actual Runs settle with neither continuation nor outbound eligibility', () => {
    for (const origin of ['agent', 'runtime']) {
      const value = accepted(evidence({ origin, binding: binding({ conversationId: null,
        conversationGeneration: null, caller: null, completionTarget: 'NATIVE',
        parentContinuation: { eligible: false, reason: 'NO_PARENT' },
        deliveryPolicy: { eligible: false, reason: 'NO_NOTIFICATION_GRANT' } }) }));
      roundTrip(value);
      assert.equal(value.record.completion.outcome, origin === 'agent' ? 'NORMAL' : 'RECOVERED');
      assert.equal(value.record.facts.status, 'success');
      assert.equal(value.record.binding.deliveryPolicy.eligible, false);
    }
    roundTrip(main([], { origin: 'runtime', binding: { conversationId: null,
      conversationGeneration: null, completionTarget: 'NATIVE',
      deliveryPolicy: { eligible: false, reason: 'HEADLESS' } } }));
  });

  test('revoked parent/outbound eligibility does not erase settlement or possible effects', () => {
    for (const completionTarget of ['CALLER', 'RESPONSE_CONTROLLER', 'NATIVE']) {
      const value = accepted(evidence({ origin: 'runtime', coverage: 'incomplete',
        binding: binding({ completionTarget,
          parentContinuation: { eligible: false, reason: 'PARENT_CANCELLED' },
          deliveryPolicy: { eligible: false, reason: 'AUTHORITY_REVOKED' } }),
        knownFacts: facts({ effects: [{ kind: 'command_possible', operationId: 'original-operation' }] }) }));
      roundTrip(value);
      assert.equal(value.record.completion.outcome, 'FAILED');
      assert.equal(value.record.facts.status, 'success');
      assert.deepEqual(copy(value.record.facts.effects), [{ kind: 'command_possible', operationId: 'original-operation' }]);
      assert.equal(value.record.userResponse.state, 'unavailable');
    }
  });

  test('eligibility policies and trusted routing cannot redirect or invent a parent', () => {
    for (const changes of [
      { caller: null }, { caller: caller({ runId: 'domain-run' }) },
      { caller: { ...caller(), workflowId: 'old-workflow' } },
      { completionTarget: 'NATIVE' },
      { deliveryPolicy: { eligible: true, reason: null } },
      { parentContinuation: { eligible: 'true', reason: null } },
      { parentContinuation: { eligible: false, reason: 'untyped reason' } },
      { deliveryPolicy: { eligible: false } }, { completionTarget: 'AGENT_CHOSEN' },
      { conversationId: null }, { conversationGeneration: null },
    ]) assert.throws(() => accepted(evidence({ binding: binding(changes) })));
    // A retained parent identity alone does not make a continuation eligible.
    roundTrip(accepted(evidence({ binding: binding({ completionTarget: 'NATIVE',
      parentContinuation: { eligible: false, reason: 'PARENT_TERMINAL' } }) })));
  });

  test('removed lifecycle fields are rejected in v5 without changing vendor program IDs', () => {
    for (const field of ['workflowId', 'membershipRevision', 'acceptedIntentRevision',
      'admissionSequence', 'role', 'finality', 'membershipState']) {
      assert.throws(() => accepted(evidence({ binding: { ...binding(), [field]: 'obsolete' } })), /binding_shape/);
    }
    for (const field of ['workflow', 'semantics']) {
      assert.throws(() => accepted({ ...evidence(), [field]: null }), /native_evidence_shape/);
    }
    const value = accepted(evidence({ knownFacts: facts({ data: { workflowId: 'vendor-saved-program' } }) }));
    roundTrip(value);
    assert.equal(copy(value.record.facts.data).workflowId, 'vendor-saved-program');
  });

  test('trusted input/domain/Run binding and original operation survive distinct fresh Runs', () => {
    const first = accepted();
    const second = accepted(evidence({ binding: binding({ runId: 'fresh-domain-run', runGeneration: 2,
      sessionId: 'fresh-session', sessionGeneration: 2 }) }));
    for (const value of [first, second]) {
      roundTrip(value);
      assert.equal(value.record.binding.inputId, 'original-input');
      assert.equal(value.record.binding.authorizationId, 'original-grant');
      assert.equal(copy(value.record.facts.data).operationId, 'original-operation');
    }
    for (const key of ['inputId', 'admissionId', 'authorizationId', 'runId', 'sessionId', 'taskId', 'agentId']) {
      assert.throws(() => accepted(evidence({ binding: binding({ [key]: null }) })));
      const forged = copy(first.record); forged.binding[key] = 'foreign';
      assert.throws(() => validateCompletion(forged, first.authority));
    }
    assert.throws(() => accepted(evidence({ binding: binding({ domain: 'reminder' }) })), /domain_binding/);
    assert.throws(() => accepted(evidence({ knownFacts: facts({ domain: 'reminder',
      domainSchemaVersion: 'legacy-unversioned' }) })), /domain_binding/);
    const reminder = accepted(evidence({ binding: binding({ domain: 'reminder', agentId: 'reminder-service' }),
      knownFacts: facts({ domain: 'reminder', domainSchemaVersion: 'legacy-unversioned', operation: 'create' }) }));
    roundTrip(reminder);
  });

  test('Main aggregates exact independently bound domain Run results, without membership or anchoring', () => {
    const results = Array.from({ length: 16 }, (_, i) => child(i));
    const value = main(results);
    roundTrip(value);
    assert.equal(value.record.kind, 'agent-run');
    assert.equal(value.record.results.length, 16);
    assert.deepEqual(copy(value.record.results), results.map(value => copy(value.record)));
    // Distinct input/admission identities are retained; none is a first-member anchor.
    assert.equal(value.record.binding.admissionId, 'main-admission');
    assert.equal(value.record.results[0]?.binding.admissionId, 'admission-0');
    assert.throws(() => main([...results, child(16)]), /native_evidence_invalid/);
    assert.throws(() => main([results[0], results[0]]), /duplicate_task/);
    assert.throws(() => main([results[0], child(1, { binding: { runId: 'domain-run-0' } })]), /duplicate_run/);
    roundTrip(main()); // A Main answer need not manufacture a domain child Run.
  });

  test('child-to-parent correlation checks the full original native tuple', () => {
    for (const key of ['runId', 'runGeneration', 'agentId', 'sessionKey', 'sessionId', 'sessionGeneration']) {
      const foreign = caller({ [key]: key.endsWith('Generation') ? 2 : `foreign-${key}` });
      assert.throws(() => main([child(1, { binding: { caller: foreign } })]), /result_correlation/);
    }
    for (const changes of [{ conversationId: 'foreign-conversation' }, { conversationGeneration: 2 },
      { caller: null, completionTarget: 'NATIVE', parentContinuation: { eligible: false, reason: null } }]) {
      assert.throws(() => main([child(1, { binding: changes })]), /result_correlation/);
    }
    // Reporting a retained child is independent of permission to continue its parent.
    roundTrip(main([child(1, { binding: { completionTarget: 'NATIVE',
      parentContinuation: { eligible: false, reason: 'PARENT_TERMINAL' } } })]));
  });

  test('owner-authored facts, native handles and completion quality cannot be forged', () => {
    const { record, authority } = accepted();
    assert.throws(() => validateCompletion(record, {}), /native_completion_authority_required/);
    const proposal = { schemaVersion: 5, kind: 'domain-task', facts: facts(), userResponse: response };
    assert.throws(() => acceptAgentCompletion({ ...proposal, binding: binding() }, authority), /agent_completion_shape/);
    assert.throws(() => acceptAgentCompletion({ ...proposal, facts: facts({ effects: [] }) }, authority), /evidence_mismatch/);
    for (const change of [(value: ReturnType<typeof accepted>["record"]) => { value.facts.effects = []; }, (value: ReturnType<typeof accepted>["record"]) => { value.facts.data = { invented: true }; },
      (value: ReturnType<typeof accepted>["record"]) => { value.completion.outcome = 'RECOVERED'; },
      (value: ReturnType<typeof accepted>["record"]) => { value.binding.deliveryPolicy.eligible = true; }]) {
      const forged = copy(record); change(forged);
      assert.throws(() => validateCompletion(forged, authority));
    }
    assert.throws(() => reconstructCompletion(authority), /origin_mismatch/);
    const schema = completionProposalSchema(authority);
    assert.equal(schema.properties.schemaVersion.const, 5);
    assert.equal(schema.properties.kind.const, 'domain-task');
    assert.equal(Reflect.get(schema, "additionalProperties"), false);
    assert.equal(Object.hasOwn(schema.properties, 'binding'), false);
  });

  test('FAILED reconstruction retains known facts when evidence fields are missing', () => {
    for (const field of ['domain', 'domainSchemaVersion', 'verificationScope', 'error', 'pendingContext']) {
      const knownFacts = facts(); delete knownFacts[field];
      assert.throws(() => accepted(evidence({ knownFacts })), /evidence_insufficient/);
      const value = accepted(evidence({ origin: 'runtime', knownFacts }));
      roundTrip(value);
      assert.equal(value.record.completion.outcome, 'FAILED');
      assert.equal(value.record.facts.status, 'success');
      assert.deepEqual(copy(value.record.facts.effects), facts().effects);
      assert.ok(value.record.completion.gaps.some(gap => gap.path === `facts.${field}`));
    }
  });

  test('missing facts cannot relax the domain/schema established by the trusted binding', () => {
    for (const [domain, agentId, schema, foreignDomain, foreignSchema] of [
      ['jessica-vacuum', 'jessica-vacuum', '1', 'reminder', 'legacy-unversioned'],
      ['reminder', 'reminder-service', 'legacy-unversioned', 'jessica-vacuum', '1'],
    ]) {
      for (const coverage of ['complete', 'incomplete']) {
        const ownerBinding = binding({ domain, agentId });
        const knownFacts = facts({ domain, domainSchemaVersion: foreignSchema });
        delete knownFacts.domain; // Exact failing shape: only the domain fact is absent.
        const original = copy(knownFacts);
        assert.throws(() => accepted(evidence({ origin: 'runtime', coverage,
          binding: ownerBinding, knownFacts })), /completion_domain_version/);
        assert.deepEqual(knownFacts, original); // Reject without rewriting effects or facts.
        const otherMissing = facts({ domain: foreignDomain, domainSchemaVersion: schema });
        delete otherMissing.domainSchemaVersion;
        assert.throws(() => accepted(evidence({ origin: 'runtime', coverage,
          binding: ownerBinding, knownFacts: otherMissing })), /completion_domain_binding/);
        const valid = facts({ domain, domainSchemaVersion: schema }); delete valid.domain;
        const value = accepted(evidence({ origin: 'runtime', coverage,
          binding: ownerBinding, knownFacts: valid }));
        roundTrip(value);
        assert.equal(value.record.completion.outcome, 'FAILED');
        assert.equal(value.record.facts.domainSchemaVersion, schema);
        assert.deepEqual(copy(value.record.facts.effects), valid.effects);
      }
    }
  });

  test('business outcome and completion quality remain independent through recovery', () => {
    const scenarios = [facts(), facts({ status: 'partial', verified: false }),
      facts({ status: 'failure', verified: false, error: { code: 'COMMAND_REJECTED' } }),
      facts({ status: 'unknown', verified: 'unknown', uncertainty: [{ kind: 'effect_possible' }] })];
    for (const knownFacts of scenarios) {
      for (const coverage of ['complete', 'incomplete']) {
        const value = accepted(evidence({ origin: 'runtime', coverage, knownFacts }));
        roundTrip(value);
        assert.equal(value.record.facts.status, knownFacts.status);
        assert.deepEqual(copy(value.record.facts.effects), knownFacts.effects);
        assert.equal(value.record.completion.outcome, coverage === 'complete' ? 'RECOVERED' : 'FAILED');
        const forged = copy(value.record); forged.userResponse = response;
        assert.throws(() => validateCompletion(forged, value.authority), /runtime_response_mismatch/);
      }
    }
  });

  test('malformed submissions cannot hide effects; independent reconstruction does not replay work', () => {
    const recovered = accepted(evidence({ origin: 'runtime', coverage: 'incomplete' }));
    const malformed = copy(recovered.record); delete malformed.userResponse;
    assert.throws(() => validateCompletion(malformed, recovered.authority), /completion_shape/);
    roundTrip(recovered);
    assert.deepEqual(copy(reconstructCompletion(recovered.authority).facts.effects), facts().effects);
    const failedChild = child(1, { origin: 'runtime', coverage: 'incomplete' });
    assert.throws(() => main([failedChild]), /evidence_insufficient/);
    const parent = main([failedChild], { origin: 'runtime' });
    roundTrip(parent);
    assert.equal(parent.record.completion.outcome, 'FAILED');
    assert.deepEqual(copy(parent.record.results[0]), copy(failedChild.record));
    assert.ok(parent.record.completion.gaps.some(gap => gap.code === 'CHILD_COMPLETION_INCOMPLETE'));
  });

  test('success cannot hide a failed business result or fabricate proof of empty execution', () => {
    const failed = child(1, { knownFacts: facts({ status: 'failure', verified: false, error: { code: 'FAILED_COMMAND' } }) });
    assert.throws(() => main([failed]), /success_hides_result/);
    assert.throws(() => main([], { knownFacts: { verified: true, verificationScope: ['invented_execution'] } }),
      /empty_execution_proof/);
    roundTrip(main([failed], { knownFacts: { status: 'failure', verified: false, error: { code: 'DOMAIN_FAILED' } } }));
  });

  test('completion response budgets and malformed candidates fail closed', () => {
    const { authority } = accepted();
    const proposal = (userResponse: unknown) => ({ schemaVersion: 5, kind: 'domain-task', facts: facts(), userResponse });
    for (const userResponse of [null, {}, { ...response, text: '' }, { ...response, text: ' ' },
      { ...response, text: 'x'.repeat(4097) }, { ...response, language: 'xx' }, { state: 'unavailable' }]) {
      assert.throws(() => acceptAgentCompletion(proposal(userResponse), authority));
    }
    roundTrip(accepted(evidence(), { ...response, text: 'x'.repeat(4096) }));
  });

  test('v5 preserves 256 KiB/depth-16 components and lossless 16-result aggregate capacity', () => {
    const limit = 262144;
    for (const origin of ['agent', 'runtime']) {
      // The constructor also reserves its canonical recovery wording. Use the
      // same wording so the final record itself reaches the component boundary.
      const childAt = (length: number) => child(0, { origin, knownFacts: facts({
        data: { segments: [...Array(15).fill('x'.repeat(16384)), 'x'.repeat(length)] } }) },
        { state: 'unavailable', reason: { code: 'RUNTIME_WORDING_UNAVAILABLE',
          detail: 'No owner-authored usable message is retained.' } });
      let low = 0, high = 16384;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        try { childAt(middle); low = middle; }
        catch (error) { assert(error instanceof Error); assert.match(error.message, /json_bytes_exceeded/); high = middle - 1; }
      }
      const boundary = childAt(low);
      assert.equal(Buffer.byteLength(JSON.stringify(boundary.record)), limit);
      const projected = createCompletionDomainResult(boundary.record, boundary.authority, {
        projectEffects: details => ({ status: 'known', refs: [], details,
          reconciliation: { required: false, reason: null } }),
      });
      assert.deepEqual(copy(projected.facts.data), copy(boundary.record.facts.data));
      assert.throws(() => childAt(low + 1), /json_bytes_exceeded/);
      roundTrip(boundary);
      const results = Array.from({ length: 16 }, (_, i) => child(i, { origin,
        knownFacts: facts({ data: { segments: Array(15).fill('x'.repeat(16384)) } }) }));
      const aggregate = main(results, { origin });
      assert.ok(Buffer.byteLength(JSON.stringify(aggregate.record)) > 16 * 245760);
      assert.ok(Buffer.byteLength(JSON.stringify(aggregate.record)) <= limit * 17 + 15);
      roundTrip(aggregate);
      assert.deepEqual(copy(aggregate.record.results), results.map(value => copy(value.record)));
      // Child component depth 16 embeds losslessly at aggregate depth 18.
      const deepAt = (depth: number) => {
        let data: object = { effect: 'known' };
        for (let i = 0; i < depth; i++) data = { nested: data };
        return child(0, { origin, knownFacts: facts({ data }) });
      };
      roundTrip(main([deepAt(13)], { origin }));
      assert.throws(() => deepAt(14), /json_too_deep/);
    }
  });

  test('unknown domain versions, bounds and mixed completion generations cannot be upgraded silently', () => {
    for (const changes of [{ domainSchemaVersion: 'future' },
      { effects: Array.from({ length: 65 }, () => ({ kind: 'known' })) },
      { uncertainty: Array.from({ length: 65 }, () => ({ kind: 'possible' })) }]) {
      assert.throws(() => accepted(evidence({ knownFacts: facts(changes) })));
    }
    const result = child(1);
    const downgraded = copy(result.record); downgraded.schemaVersion = 4;
    assert.throws(() => validateCompletion(downgraded, result.authority));
    assert.throws(() => main([{ record: downgraded, authority: result.authority }]));
  });
});

describe('Version 3 and 4 completion recovery readers', () => {
  const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
  const newFacts = (changes: Record<string,unknown> = {}) => ({ status: 'success', domain: 'jessica-vacuum',
    domainSchemaVersion: '1', operation: 'clean', verified: true,
    verificationScope: ['command_started'], data: { operationId: 'op-1', started: true },
    warnings: [], error: null, effects: [{ kind: 'command_started', operationId: 'op-1' }],
    uncertainty: [{ kind: 'physical_completion_not_established' }], pendingContext: null, ...changes });
  const newBinding = (changes: Record<string,unknown> = {}) => ({ requestId: 'request-r02', workflowId: 'workflow-r02',
    runId: 'run-r02', agentId: 'jessica-vacuum', sessionKey: 'agent:main:oren',
    sessionId: 'session-r02', generation: 1, taskId: 'task-r02', callerRunId: 'caller-r02',
    completionTarget: 'CALLER', finality: false, authorizationId: 'authorization-r02',
    deliveryPolicy: { eligible: false, reason: null }, ...changes });
  const unavailableResponse = { state: 'unavailable', reason: {
    code: 'OWNER_MESSAGE_UNAVAILABLE', detail: 'Owner did not retain wording.' } };
  const nativeEvidence = (changes: Record<string,unknown> = {}) => ({ kind: 'domain-task', binding: newBinding(),
    knownFacts: newFacts(), results: [], coverage: 'complete', gaps: [], origin: 'agent', ...changes });
  const proposal = (changes: Record<string,unknown> = {}) => ({ schemaVersion: COMPLETION_SCHEMA_VERSION,
    kind: 'domain-task', facts: newFacts(), userResponse: { state: 'usable', text: 'Cleaning started.', language: 'en' },
    ...changes });

  const p02Facts = (changes: Record<string,unknown> = {}) => ({ status: 'success', domain: 'jessica-vacuum',
    domainSchemaVersion: '1', operation: 'clean', verified: true,
    verificationScope: ['command_started'], data: { operationId: 'operation-1', started: true },
    warnings: [{ code: 'LIMITED_SCOPE' }], error: null,
    effects: [{ kind: 'command_started', operationId: 'operation-1' }],
    uncertainty: [{ kind: 'physical_completion_not_established' }], pendingContext: null, ...changes });

  const p02Binding = (changes: Record<string,unknown> = {}) => ({ conversationId: 'conversation-1', conversationGeneration: 1,
    admissionId: 'admission-1', admissionSequence: 1, workflowId: 'workflow-1',
    membershipRevision: 1, acceptedIntentRevision: 1, runId: 'domain-run-1', runGeneration: 1,
    agentId: 'jessica-vacuum', sessionKey: 'agent:jessica-vacuum:child-1', sessionId: 'child-session-1',
    sessionGeneration: 1, taskId: 'task-1', role: 'domain-task',
    caller: { workflowId: 'workflow-1', runId: 'original-owner-run', runGeneration: 1,
      agentId: 'main', sessionKey: 'agent:main:owner', sessionId: 'owner-session', sessionGeneration: 1 },
    completionTarget: 'CALLER', finality: false, authorizationId: 'authorization-1',
    deliveryPolicy: { eligible: false, reason: null }, ...changes });

  type BindingInput = ReturnType<typeof p02Binding>;
  type EvidenceOptions = {binding?: BindingInput; knownFacts?: ReturnType<typeof p02Facts>} & Record<string,unknown>;
  type Options = {binding?: Record<string,unknown>; facts?: Record<string,unknown>; evidence?: EvidenceOptions; userResponse?: unknown};
  function p02Evidence(changes: EvidenceOptions = {}) {
    const binding = changes.binding ?? p02Binding();
    return { schemaVersion: CURRENT_COMPLETION_SCHEMA_VERSION,
      kind: binding.role === 'domain-task' ? 'domain-task' : 'final-workflow', binding,
      knownFacts: p02Facts(), results: [], coverage: 'complete', gaps: [], origin: 'agent',
      workflow: { workflowId: binding.workflowId, conversationId: binding.conversationId,
        conversationGeneration: binding.conversationGeneration, membershipRevision: binding.membershipRevision,
        acceptedIntentRevision: binding.acceptedIntentRevision, membershipState: binding.finality ? 'closed' : 'open',
        admissions: [{ admissionId: binding.admissionId, sequence: binding.admissionSequence }] },
      semantics: binding.role === 'workflow-final' ? { ownerRunId: binding.runId,
        ownerRunGeneration: binding.runGeneration, acceptedIntentRevision: binding.acceptedIntentRevision,
        coverage: 'complete', value: (changes.knownFacts ?? p02Facts()).data } : null, ...changes };
  }

  function p02Accepted(native: ReturnType<typeof p02Evidence>, userResponse: unknown = { state: 'usable', text: 'Cleaning started.', language: 'en' }) {
    const authority = createCompletionAuthority(native);
    const record = native.origin === 'runtime' ? reconstructCompletion(authority) : acceptAgentCompletion({
      schemaVersion: CURRENT_COMPLETION_SCHEMA_VERSION, kind: native.kind, facts: native.knownFacts, userResponse,
    }, authority);
    assert(record.schemaVersion === 4);
    return { record, authority };
  }

  function p02Child(taskId: string, options: Options = {}) {
    const binding = p02Binding({ taskId, runId: `run-${taskId}`, sessionKey: `agent:domain:${taskId}`,
      sessionId: `session-${taskId}`, ...options.binding });
    return p02Accepted(p02Evidence({ binding, knownFacts: p02Facts(options.facts),
      ...options.evidence }), options.userResponse);
  }

  function p02Workflow(results: {record: ReturnType<typeof validateCompletion>; authority: ReturnType<typeof createCompletionAuthority>}[] = [], options: Options = {}) {
    const binding = p02Binding({ taskId: null, role: 'workflow-final', runId: 'final-owner-run',
      agentId: 'main', sessionKey: 'agent:main:owner', sessionId: 'owner-session',
      caller: null, completionTarget: 'RESPONSE_CONTROLLER', finality: true,
      deliveryPolicy: { eligible: true, reason: null }, ...options.binding });
    const knownFacts = p02Facts({ domain: null, domainSchemaVersion: null, operation: null,
      verified: results.length ? true : 'not_applicable',
      verificationScope: results.length ? ['retained_child_results'] : [],
      data: { answer: results.length ? 'Requested work started.' : 'Hello.' },
      warnings: [], effects: [], uncertainty: [], ...options.facts });
    return p02Accepted(p02Evidence({ binding, knownFacts, results, ...options.evidence }),
      options.userResponse ?? { state: 'usable', text: results.length ? 'Requested work started.' : 'Hello.', language: 'en' });
  }

  test('R02 business statuses are independent of runtime finalization outcomes', () => {
    const cases = {
      success: newFacts(),
      failure: newFacts({ status: 'failure', verified: false, verificationScope: [], error: { code: 'DEVICE_UNAVAILABLE' } }),
      partial: newFacts({ status: 'partial', verified: false, verificationScope: [], error: { code: 'ROOM_FAILED' } }),
      unknown: newFacts({ status: 'unknown', verified: 'unknown', verificationScope: [] }),
      not_applicable: newFacts({ status: 'not_applicable', verified: 'not_applicable', verificationScope: [], effects: [] }),
      clarification_required: newFacts({ status: 'clarification_required', verified: false, verificationScope: [], effects: [],
        pendingContext: { schemaVersion: 1, value: { room: 'ambiguous', evidenceId: 'native-evidence-1' },
          binding: { requesterId: 'oren', conversationId: 'agent:main:oren' }, expiresAt: '2026-09-29T12:00:00Z' } }),
    };
    for (const status of COMPLETION_STATUSES) {
      const facts = cases[status];
      const normalAuthority = createCompletionAuthority(nativeEvidence({ knownFacts: facts }));
      const normal = acceptAgentCompletion(proposal({ facts }), normalAuthority);
      const recoveryAuthority = createCompletionAuthority(nativeEvidence({ knownFacts: facts, origin: 'runtime' }));
      const recovered = reconstructCompletion(recoveryAuthority);
      const failedAuthority = createCompletionAuthority(nativeEvidence({ knownFacts: facts, origin: 'runtime', coverage: 'incomplete' }));
      const failed = reconstructCompletion(failedAuthority);
      for (const [record, authority, outcome] of [[normal, normalAuthority, 'NORMAL'],
        [recovered, recoveryAuthority, 'RECOVERED'], [failed, failedAuthority, 'FAILED']] as const) {
        assert.equal(record.facts.status, status);
        assert.equal(record.completion.outcome, outcome);
        assert.deepEqual(plain(record.facts), plain(facts));
        assert.deepEqual(plain(validateCompletion(plain(record), authority)), plain(record));
        if (outcome !== 'NORMAL') {
          const injected = plain(record); injected.userResponse = proposal().userResponse;
          assert.throws(() => validateCompletion(injected, authority), /runtime_response_mismatch/);
        }
      }
    }
  });

  test('R02 missing meaning produces an evidence-preserving FAILED report, no guesses', () => {
    const knownFacts = newFacts(); Reflect.deleteProperty(knownFacts, 'data');
    const native = nativeEvidence({ knownFacts, origin: 'runtime' });
    const authority = createCompletionAuthority(native);
    native.knownFacts.effects.length = 0; // Native input is copied before any later change.
    const failed = reconstructCompletion(authority);
    assert.equal(failed.completion.outcome, 'FAILED');
    assert.equal(failed.facts.status, 'success');
    assert.equal(failed.facts.data, null);
    assert.equal(failed.facts.effects.length, 1);
    assert.ok(failed.completion.gaps.some((gap) => gap.path === 'facts.data'));
    const forged = plain(failed); forged.completion = { outcome: 'RECOVERED', gaps: [] };
    assert.throws(() => validateCompletion(forged, authority), /evidence_insufficient/);
    assert.throws(() => createCompletionAuthority(nativeEvidence({ knownFacts })), /evidence_insufficient/);
    const emptyAuthority = createCompletionAuthority(nativeEvidence({ knownFacts: {}, origin: 'runtime', coverage: 'incomplete' }));
    const empty = reconstructCompletion(emptyAuthority);
    assert.equal(empty.facts.status, 'unknown');
    assert.equal(empty.facts.domain, null);
    assert.equal(empty.facts.verified, 'unknown');
    assert.equal(empty.completion.outcome, 'FAILED');
    assert.throws(() => createCompletionAuthority(nativeEvidence({ binding: newBinding({ runId: null }), origin: 'runtime' })), /binding_identity/);
  });

  test('P02 v3 and v4 are strict transition readers, never implicit upgrades', () => {
    const oldAuthority = createCompletionAuthority(nativeEvidence());
    const oldRecord = acceptAgentCompletion(proposal(), oldAuthority);
    const native = p02Evidence({ knownFacts: plain(oldRecord.facts) });
    const { record, authority } = p02Accepted(native, plain(oldRecord.userResponse));
    assert.equal(record.schemaVersion, 4);
    assert.deepEqual(plain(record.facts), plain(oldRecord.facts));
    assert.deepEqual(plain(record.userResponse), plain(oldRecord.userResponse));
    assert.throws(() => validateCompletion(record, oldAuthority));
    assert.throws(() => validateCompletion(oldRecord, authority));
    for (const schemaVersion of [0, 1, 2, 5, '4', null]) {
      assert.throws(() => createCompletionAuthority({ ...native, schemaVersion }));
      assert.throws(() => acceptAgentCompletion({ schemaVersion, kind: native.kind,
        facts: native.knownFacts, userResponse: oldRecord.userResponse }, authority), /version_or_kind/);
    }
    const noVersion = { ...native }; Reflect.deleteProperty(noVersion,'schemaVersion');
    assert.throws(() => createCompletionAuthority(noVersion), /native_evidence_shape/);
    const noResponse = { schemaVersion: 4, kind: 'domain-task', facts: native.knownFacts };
    assert.throws(() => acceptAgentCompletion(noResponse, authority), /agent_completion_shape/);
    assert.throws(() => acceptAgentCompletion({ ...noResponse, userResponse: null }, authority), /user_response_required/);
  });

  test('P02 every trusted identity and revision survives round-trip and rejects forgery', () => {
    const native = p02Evidence();
    const { record, authority } = p02Accepted(native);
    assert.deepEqual(plain(validateCompletion(plain(record), authority)), plain(record));
    for (const key of Object.keys(record.binding)) {
      const forged = plain(record);
      const value = forged.binding[key];
      forged.binding[key] = typeof value === 'number' ? value + 1 : typeof value === 'boolean' ? !value : 'forged';
      assert.throws(() => validateCompletion(forged, authority), key);
    }
    for (const fake of [{}, plain(authority), native]) {
      assert.throws(() => validateCompletion(record, fake), /native_completion_authority_required/);
    }
    const restoredAuthority = createCompletionAuthority(p02Evidence());
    assert.deepEqual(plain(validateCompletion(plain(record), restoredAuthority)), plain(record));
    const model = { schemaVersion: 4, kind: 'domain-task', facts: p02Facts(), userResponse: record.userResponse };
    for (const key of ['binding', 'workflow', 'semantics', 'completion', 'results']) {
      assert.throws(() => acceptAgentCompletion({ ...model, [key]: plain(Reflect.get(native,key) ?? {}) }, authority), /agent_completion_shape/);
    }
  });

  test('P02 membership evidence is ordered, complete, and mandatory for trusted references', () => {
    const native = p02Evidence();
    const changes = [
      { workflowId: 'foreign' }, { conversationGeneration: 2 }, { membershipRevision: 2 },
      { acceptedIntentRevision: 2 }, { admissions: [] },
      { admissions: [{ admissionId: 'other', sequence: 1 }] },
      { admissions: [{ admissionId: 'admission-1', sequence: 2 }] },
      { admissions: [{ admissionId: 'admission-1', sequence: 1 }, { admissionId: 'admission-1', sequence: 2 }] },
      { admissions: [{ admissionId: 'other', sequence: 2 }, { admissionId: 'admission-1', sequence: 1 }] },
    ];
    for (const change of changes) {
      assert.throws(() => createCompletionAuthority({ ...native, workflow: { ...native.workflow, ...change } }));
    }
    for (const key of ['workflow', 'semantics']) {
      const absent = { ...native }; Reflect.deleteProperty(absent,key);
      assert.throws(() => createCompletionAuthority(absent), /native_evidence_shape/);
    }
    const admissions = Array.from({ length: MAX_WORKFLOW_ADMISSIONS }, (_, index) =>
      ({ admissionId: `admission-${index + 1}`, sequence: index + 1 }));
    createCompletionAuthority({ ...native, workflow: { ...native.workflow, admissions } });
    assert.throws(() => createCompletionAuthority({ ...native, workflow: { ...native.workflow,
      admissions: [...admissions, { admissionId: 'overflow', sequence: MAX_WORKFLOW_ADMISSIONS + 1 }] } }), /admissions_count/);
    assert.equal(Object.hasOwn(p02Accepted(native).record, 'workflow'), false);
  });

  test('P02 roles use trusted task/workflow authority rather than fixed agent names', () => {
    for (const agentId of ['jessica-vacuum', 'future-approved-agent']) {
      const { record } = p02Accepted(p02Evidence({ binding: p02Binding({ agentId }) }));
      assert.equal(record.kind, 'domain-task');
    }
    for (const change of [{ role: 'workflow-final' }, { taskId: null }, { sessionGeneration: 0 },
      { runGeneration: 0 }, { caller: null }, { finality: true }]) {
      assert.throws(() => createCompletionAuthority(p02Evidence({ binding: p02Binding(change) })));
    }
    const caller = p02Binding().caller;
    assert.throws(() => createCompletionAuthority(p02Evidence({ binding: p02Binding({
      caller: { ...caller, workflowId: 'foreign' } }) })), /caller_binding/);
    assert.throws(() => createCompletionAuthority(p02Evidence({ knownFacts: p02Facts({ domainSchemaVersion: '2' }) })), /domain_version/);
    const reminder = p02Accepted(p02Evidence({ knownFacts: p02Facts({ domain: 'reminder',
      domainSchemaVersion: 'legacy-unversioned', operation: 'create' }),
      binding: p02Binding({ agentId: 'reminder-service' }) })).record;
    assert.equal(reminder.facts.domainSchemaVersion, 'legacy-unversioned');
  });

  test('P02 response and pending provenance remain explicit and bounded', () => {
    const native = p02Evidence();
    const authority = createCompletionAuthority(native);
    const model = { schemaVersion: 4, kind: 'domain-task', facts: native.knownFacts };
    for (const userResponse of [{ state: 'usable', text: '', language: 'en' },
      { state: 'usable', text: 'x'.repeat(MAX_RENDERED_TEXT + 1), language: 'en' },
      { state: 'unavailable' }, { state: 'missing' }]) {
      assert.throws(() => acceptAgentCompletion({ ...model, userResponse }, authority));
    }
    for (const userResponse of [unavailableResponse,
      { state: 'usable', text: 'א'.repeat(MAX_RENDERED_TEXT), language: 'he' }]) {
      assert.deepEqual(plain(acceptAgentCompletion({ ...model, userResponse }, authority).userResponse), userResponse);
    }
    const unicodeResponse = { state: 'usable', text: '🧹'.repeat(MAX_RENDERED_TEXT / 2), language: 'en' };
    const unicode = acceptAgentCompletion({ ...model, userResponse: unicodeResponse }, authority).userResponse;
    assert(unicode.state === 'usable');
    assert.equal(unicode.text.length, MAX_RENDERED_TEXT);
    assert.throws(() => acceptAgentCompletion({ ...model, userResponse: {
      ...unicodeResponse, text: unicodeResponse.text + '🧹' } }, authority), /candidate_invalid/);
    const pendingContext = { schemaVersion: 1, value: { question: 'Which room?', evidenceId: 'admission-1' },
      binding: { requesterId: 'oren', conversationId: 'conversation-1' }, expiresAt: '2026-10-04T12:00:00Z' };
    const nativePending = p02Evidence({ knownFacts: p02Facts({ status: 'clarification_required', verified: false,
      verificationScope: [], effects: [], pendingContext }) });
    const pendingRecord = p02Accepted(nativePending).record;
    assert.deepEqual(plain(pendingRecord.facts.pendingContext), pendingContext);
    assert.throws(() => createCompletionAuthority({ ...nativePending, knownFacts: { ...nativePending.knownFacts,
      pendingContext: { ...pendingContext, binding: { ...pendingContext.binding, conversationId: 'foreign' } } } }), /pending_conversation/);
  });

  test('P02 opaque native generations retain exact values and types without a Benson counter', () => {
    const original = p02Binding();
    const binding = p02Binding({ conversationGeneration: 'conversation-incarnation',
      runGeneration: 'run-incarnation', sessionGeneration: 'session-incarnation',
      caller: { ...original.caller, runGeneration: 'caller-run-incarnation', sessionGeneration: 'caller-session-incarnation' } });
    const { record, authority } = p02Accepted(p02Evidence({ binding }));
    assert.deepEqual(plain(record.binding), binding);
    assert.deepEqual(plain(validateCompletion(plain(record), authority)), plain(record));
    for (const key of ['conversationGeneration', 'runGeneration', 'sessionGeneration']) {
      for (const value of [null, false, 0, -1, '', {}, 'x'.repeat(513)]) {
        assert.throws(() => createCompletionAuthority(p02Evidence({ binding: { ...binding, [key]: value } })), /binding_generation/);
      }
    }
    const numeric = p02Accepted(p02Evidence()).record;
    const coerced = plain(numeric); coerced.binding.runGeneration = '1';
    assert.throws(() => validateCompletion(coerced, createCompletionAuthority(p02Evidence())), /native_binding_mismatch/);
  });

  test('P02 joined admissions and separate execution sessions share one trusted workflow', () => {
    const first = p02Child('first-task');
    const second = p02Child('second-task', { binding: { admissionId: 'admission-2', admissionSequence: 2,
      membershipRevision: 2, acceptedIntentRevision: 2, runGeneration: 2, sessionGeneration: 2 } });
    const workflow = { workflowId: 'workflow-1', conversationId: 'conversation-1', conversationGeneration: 1,
      membershipRevision: 3, acceptedIntentRevision: 2, membershipState: 'closed', admissions: [
        { admissionId: 'admission-1', sequence: 1 }, { admissionId: 'admission-2', sequence: 2 },
      ] };
    const { record, authority } = p02Workflow([first, second], { binding: {
      membershipRevision: 3, acceptedIntentRevision: 2 }, evidence: { workflow } });
    assert.equal(record.schemaVersion, 4);
    assert.equal(record.results[1]!.binding.admissionId, 'admission-2');
    assert.notEqual(record.results[0]!.binding.sessionId, record.results[1]!.binding.sessionId);
    assert.notEqual(record.binding.runId, record.results[0]!.binding.caller!.runId);
    assert.deepEqual(plain(record.results), [plain(first.record), plain(second.record)]);
    assert.deepEqual(plain(validateCompletion(plain(record), authority)), plain(record));
    assert.equal(Object.hasOwn(record.binding, 'admissions'), false);
    assert.throws(() => p02Workflow([first, second], { binding: {
      admissionId: 'admission-2', admissionSequence: 2, membershipRevision: 3, acceptedIntentRevision: 2 },
      evidence: { workflow } }), /final_admission_not_anchor/);
  });

  test('P02 final workflows accept bounded 0/1/many/max collections and preserve outcomes', () => {
    for (const count of [0, 1, 3, MAX_RESPONSE_RESULTS]) {
      const children = Array.from({ length: count }, (_, index) => p02Child(`task-${index}`));
      for (const origin of ['agent', 'runtime']) {
        const { record, authority } = p02Workflow(children, { evidence: { origin } });
        assert.equal(record.results.length, count);
        assert.equal(record.completion.outcome, origin === 'agent' ? 'NORMAL' : 'RECOVERED');
        assert.deepEqual(plain(record.results), children.map((child) => plain(child.record)));
        assert.deepEqual(plain(validateCompletion(plain(record), authority)), plain(record));
      }
    }
    assert.throws(() => p02Workflow(Array.from({ length: MAX_RESPONSE_RESULTS + 1 }, (_, i) => p02Child(`overflow-${i}`))), /native_evidence_invalid/);
    const child = p02Child('duplicate');
    assert.throws(() => p02Workflow([child, child]), /duplicate_task/);
    assert.throws(() => p02Workflow([], { facts: { verified: true, verificationScope: ['unproven'] } }), /empty_execution_proof/);
    const future = p02Workflow([], { binding: { agentId: 'future-workflow-owner' } }).record;
    assert.equal(future.kind, 'final-workflow');
  });

  test('P02 final acceptance rejects foreign, future, and unjoined child bindings', () => {
    for (const binding of [{ workflowId: 'foreign' }, { conversationId: 'foreign' },
      { conversationGeneration: 2 }, { membershipRevision: 2 }, { acceptedIntentRevision: 2 },
      { admissionId: 'unjoined', admissionSequence: 2 },
      { caller: { ...p02Binding().caller, agentId: 'foreign-owner' } }]) {
      const child = p02Child('foreign-task', { binding: { ...binding,
        ...(binding.workflowId ? { caller: { ...p02Binding().caller, workflowId: binding.workflowId } } : {}) } });
      assert.throws(() => p02Workflow([child]));
    }
    const authority = createCompletionAuthority(nativeEvidence());
    const oldChild = {authority, record: acceptAgentCompletion(proposal(),authority)};
    assert.throws(() => p02Workflow([oldChild]));
    const native = p02Evidence({ binding: p02Binding({ role: 'workflow-final', taskId: null,
      caller: null, completionTarget: 'RESPONSE_CONTROLLER', finality: true }),
      knownFacts: p02Facts({ domain: null, domainSchemaVersion: null, operation: null }) });
    assert.throws(() => createCompletionAuthority({ ...native, workflow: {
      ...native.workflow, membershipState: 'open' } }), /membership_not_closed/);
  });

  test('P02 child facts cannot reconstruct missing owner semantics or accepted intent', () => {
    const child = p02Child('known-success');
    for (const semantics of [null, { ownerRunId: 'final-owner-run', ownerRunGeneration: 1,
      acceptedIntentRevision: 1, coverage: 'incomplete', value: null }]) {
      const { record } = p02Workflow([child], { evidence: { origin: 'runtime', semantics } });
      assert.equal(record.completion.outcome, 'FAILED');
      assert.equal(record.facts.status, 'success');
      assert.deepEqual(plain(record.results[0]), plain(child.record));
      assert.ok(record.completion.gaps.some((gap) => gap.code === 'WORKFLOW_SEMANTICS_NOT_ESTABLISHED'));
      assert.throws(() => p02Workflow([child], { evidence: { semantics } }), /evidence_insufficient/);
    }
    for (const change of [{ ownerRunId: 'stale' }, { ownerRunGeneration: 2 }, { acceptedIntentRevision: 2 }]) {
      assert.throws(() => p02Workflow([child], { evidence: { origin: 'runtime', semantics: {
        ownerRunId: 'final-owner-run', ownerRunGeneration: 1, acceptedIntentRevision: 1,
        coverage: 'complete', value: { answer: 'Requested work started.' }, ...change } } }), /semantic_binding_mismatch/);
    }
    const complete = p02Workflow([child], { evidence: { origin: 'runtime' } }).record;
    assert.equal(complete.completion.outcome, 'RECOVERED');
    assert.equal(complete.facts.status, 'success');
  });

  test('P02 semantic coverage cannot replace the retained owner meaning itself', () => {
    const child = p02Child('known-child');
    for (const value of [null, {}]) {
      const { record } = p02Workflow([child], { facts: { data: value }, evidence: { origin: 'runtime',
        semantics: { ownerRunId: 'final-owner-run', ownerRunGeneration: 1, acceptedIntentRevision: 1,
          coverage: 'complete', value } } });
      assert.equal(record.completion.outcome, 'FAILED');
      assert.deepEqual(plain(record.results[0]), plain(child.record));
      assert.ok(record.completion.gaps.some((gap) => gap.code === 'WORKFLOW_SEMANTICS_NOT_ESTABLISHED'));
    }
    assert.throws(() => p02Workflow([child], { evidence: { origin: 'runtime', semantics: {
      ownerRunId: 'final-owner-run', ownerRunGeneration: 1, acceptedIntentRevision: 1,
      coverage: 'complete', value: { answer: 'Invented owner meaning.' } } } }), /semantic_evidence_mismatch/);
  });

  test('P02 composed byte bounds preserve every accepted large caller result', () => {
    const data = { segments: Array(9).fill('x'.repeat(16384)) };
    for (const [origin, coverage] of [['agent', 'complete'], ['runtime', 'complete'], ['runtime', 'incomplete']]) {
      for (const count of [1, 3, MAX_RESPONSE_RESULTS]) {
        const children = Array.from({ length: count }, (_, index) => p02Child(`large-${index}`, {
          facts: { data }, evidence: { origin, coverage },
        }));
        const { record, authority } = p02Workflow(children, { evidence: { origin } });
        assert.equal(record.completion.outcome, children[0]!.record.completion.outcome);
        assert.deepEqual(plain(record.results), children.map(child => plain(child.record)));
        assert.ok(Buffer.byteLength(JSON.stringify(record)) <= (count + 1) * 256 * 1024 + count - 1);
        assert.deepEqual(plain(validateCompletion(plain(record), authority)), plain(record));
      }
    }
    const small = p02Child('small');
    assert.throws(() => p02Workflow([small], { facts: {
      data: { segments: Array(16).fill('x'.repeat(16300)) },
    }, userResponse: { state: 'usable', text: '\\'.repeat(4096), language: 'en' } }), /json_bytes_exceeded/);
  });

  test('P02 direct final projection preserves source facts, outcome, wording, and cancellation', () => {
    for (const [origin, coverage] of [['agent', 'complete'], ['runtime', 'complete'], ['runtime', 'incomplete']]) {
      const child = p02Child('direct-task', { binding: { caller: null,
        completionTarget: 'RESPONSE_CONTROLLER', finality: true,
        deliveryPolicy: { eligible: false, reason: 'CANCELLED' } }, evidence: { origin, coverage } });
      const binding = { ...plain(child.record.binding), role: 'direct-final', taskId: null };
      const knownFacts = { ...plain(child.record.facts), domain: null, domainSchemaVersion: null, operation: null };
      const native = p02Evidence({ binding, knownFacts, results: [child], origin, semantics: null });
      const { record, authority } = p02Accepted(native, plain(child.record.userResponse));
      assert.equal(record.completion.outcome, child.record.completion.outcome);
      assert.deepEqual(plain(record.results[0]), plain(child.record));
      assert.deepEqual(plain(record.userResponse), plain(child.record.userResponse));
      assert.equal(record.binding.deliveryPolicy.eligible, false);
      assert.deepEqual(plain(validateCompletion(plain(record), authority)), plain(record));
      assert.throws(() => createCompletionAuthority({ ...native, knownFacts: { ...knownFacts, data: { invented: true } } }), /direct_facts/);
      const forged = plain(record); forged.userResponse = { state: 'usable', text: 'Rewritten.', language: 'en' };
      assert.throws(() => validateCompletion(forged, authority), /direct_response/);
    }
  });
});
