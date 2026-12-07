import { executeReminderTool, type Dependencies } from '../../../../../agents/reminder-service/lib/service.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { DOMAIN_RESULT_OUTPUT_SCHEMA as domain, validateDomainResult } from '../../../benson-routing/core/domain-result.js';
import Value from 'typebox/value';
import { Compile } from 'typebox/compile';
import { plain } from '../../../benson-routing/core/value.js';
import { PublicSchemas, parseToolName, parseRequest } from '../../../../../agents/reminder-service/lib/schemas.js';
import { loadIdentityContract, resolveRoute } from '../../../../../agents/reminder-service/lib/identity.js';
import { schemaForTool } from '../../../../../agents/reminder-service/lib/tool-contracts.js';
import { buildArgv } from '../src/runner.js';
const roster: unknown = JSON.parse(readFileSync('agents/reminder-service/config/recipients.json', 'utf8'));
const identities = loadIdentityContract(roster);
const sdk: unknown = await import(pathToFileURL(`${homedir()}/.npm-global/lib/node_modules/openclaw/dist/plugin-sdk/json-schema-runtime.js`).href);
assert.ok(plain(sdk) && typeof sdk.validateJsonSchemaValue === 'function');
const singleExamples = {
  benson_reminder_create: {
    input: {
      sourceConversation: { type: "private", id: "+972500000001" },
      requesterId: "oren",
      recipientIds: ["oren"],
      content: "contract create",
      schedule: {
        type: "one-shot",
        resolvedTime: "2099-02-03T11:22:17+02:00",
        timezone: "Asia/Jerusalem",
      },
      calendar: { requested: false },
    },
  },
  benson_reminder_list: { requesterId: "oren", enabled: true },
  benson_reminder_find: { requesterId: "oren", text: "contract" },
  benson_reminder_update: {
    reminderId: "rem-contract",
    requesterId: "oren",
    input: { content: "updated" },
  },
  benson_reminder_pause: { reminderId: "rem-contract", requesterId: "oren" },
  benson_reminder_resume: { reminderId: "rem-contract", requesterId: "oren" },
  benson_reminder_delete: { reminderId: "rem-contract", requesterId: "oren" },
};
const contractPlanEvidence = "Create two separate Reminder and Calendar pairs for thirty minutes.";
const planExample = { input: { items: [0, 1].map((index) => {
  const schedule = {
    type: "one-shot",
    resolvedTime: `2099-02-0${index + 3}T11:22:17+02:00`,
    timezone: "Asia/Jerusalem",
  };
  return {
    ...structuredClone(singleExamples.benson_reminder_create.input),
    content: `plan item ${index}`,
    schedule,
    calendar: { requested: true, durationMinutes: 30, eventSchedule: { ...schedule } },
    provenance: {
      schemaVersion: 1,
      contextId: `contract-plan-${index}`,
      revision: 1,
      createdAt: "2098-01-01T00:00:00Z",
      expiresAt: "2099-12-31T23:59:59Z",
      sourceConversation: { type: "private", id: "+972500000001" },
      requesterId: "oren",
      currentEvidenceId: "turn-1",
      evidence: [{ id: "turn-1", text: contractPlanEvidence }],
      fieldEvidence: [
        "content", "recipientIds", "schedule", "calendar.requested",
        "calendar.durationMinutes", "calendar.eventSchedule",
      ].map((field) => ({ field, evidenceId: "turn-1", quote: contractPlanEvidence })),
    },
  };
}) } };
const payloads = { ...singleExamples, benson_reminder_create_plan: planExample };
let sample = 0;
function nativeCheck(schema: unknown, value: unknown): boolean {
  assert.ok(plain(sdk) && typeof sdk.validateJsonSchemaValue === 'function');
  const result: unknown = sdk.validateJsonSchemaValue({ schema, value, cacheKey: `ts03-reminder-${sample++}`, applyDefaults: false });
  assert.ok(plain(result) && typeof result.ok === 'boolean'); return result.ok;
}
test('all eight schema-first contracts preserve retained positive/negative native samples and canonical roster enums', () => {
  let count = 0;
  for (const key of Object.keys(payloads)) {
    const name = parseToolName(key), schema = schemaForTool(name, identities), validator = Compile(schema);
    const positive: unknown = payloads[name]; assert.ok(plain(positive));
    const before = JSON.stringify(schema);
    for (const value of [positive, {}, null, [], { ...positive, unsupported: true }]) {
      assert.equal(nativeCheck(schema, value), value === positive, name);
      assert.equal(validator.Check(value), value === positive, `${name} sample ${count++}`);
    }
    assert.equal(JSON.stringify(schema), before);
  }
  assert.equal(count, 40);
  assert.equal(Compile(schemaForTool('benson_reminder_find', identities)).Check({ requesterId: 'oren', recipient: 'invented' }), false);
});
test('Reminder content retains code-point/Python bounds; Jessica/Core UTF-16 limits do not leak into this contract', () => {
  const positive = payloads.benson_reminder_create; assert.ok(plain(positive) && plain(positive.input));
  for (const content of ['x'.repeat(1000), '😀'.repeat(1000), '😀'.repeat(1001), '\ud800'.repeat(1000)]) {
    const value: unknown = { input: { ...positive.input, content } };
    const expected = Array.from(content).length <= 1000;
    assert.equal(Compile(PublicSchemas.benson_reminder_create).Check(value), expected);
    assert.equal(nativeCheck(PublicSchemas.benson_reminder_create, value), expected);
  }
});
test('route projections preserve authenticated private/group identity and reject contradictory or foreign routes', () => {
  assert.ok(plain(roster) && Array.isArray(roster.recipients));
  const person = roster.recipients.find((item: unknown) => plain(item) && item.id === 'oren'); assert.ok(plain(person) && typeof person.to === 'string');
  const delivery = { channel: 'whatsapp', accountId: identities.accountId, to: person.to, senderId: person.to };
  const route = resolveRoute(identities, delivery); assert.ok(route);
  assert.equal(route.requesterId, 'oren');
  assert.equal(resolveRoute(identities, { ...delivery, senderId: 'foreign' }), null);
  assert.equal(resolveRoute(identities, { ...delivery, accountId: 'foreign' }), null);
  assert.equal(resolveRoute(identities, { ...delivery, to: 'group@g.us', senderId: '' }), null);
  assert.equal(resolveRoute(identities, { ...delivery, to: 'group@g.us' })?.sourceType, 'group');
  const list = Compile(schemaForTool('benson_reminder_list', identities, route));
  assert.equal(list.Check({ requesterId: 'oren' }), true); assert.equal(list.Check({ requesterId: 'ilana' }), false);
});
test('argv uses only the fixed transaction operation and accepted flags; omitted/null/false semantics remain explicit', () => {
  assert.deepEqual(buildArgv({ operation: 'find-reminders', requesterId: 'oren', jobId: '  job-contract  ', text: '  coffee  ', enabled: false }),
    ['find-reminders', '--requester', 'oren', '--job-id', 'job-contract', '--text', 'coffee', '--enabled', 'false']);
  for (const value of [{ operation: 'shell', requesterId: 'oren' }, { operation: 'list-reminders', requesterId: 'oren', enabled: null },
    { operation: 'update-reminder', reminderId: 'r', requesterId: 'oren', input: { recipientId: 'oren' } },
    { operation: 'find-reminders', requesterId: 'oren', jobId: ' \t ' }]) assert.throws(() => buildArgv(value));
  assert.ok(plain(payloads));
  const params = payloads.benson_reminder_create; assert.ok(plain(params) && plain(params.input));
  const canonical = parseRequest('benson_reminder_create', { input: { ...params.input, calendar: { requested: false, summary: { value: 'unused', evidenceQuote: 'unrelated' } } } });
  assert.equal(canonical.operation, 'create-intent');
  if (canonical.operation !== 'create-intent' || 'items' in canonical.input) throw new Error('fixture type');
  assert.deepEqual(canonical.input.calendar, { requested: false });
});

test('find and update retain the accepted process arguments and reject unsupported or empty changes', () => {
  assert.deepEqual(buildArgv({ operation: 'find-reminders', requesterId: 'oren', jobId: '  job-contract  ', text: '  coffee  ' }),
    ['find-reminders', '--requester', 'oren', '--job-id', 'job-contract', '--text', 'coffee']);
  const update = { operation: 'update-reminder', reminderId: 'rem-contract', requesterId: 'oren' };
  for (const input of [{ content: 'updated' }, { recipientId: 'maya', content: 'changed' }]) {
    assert.deepEqual(buildArgv({ ...update, input }),
      ['update-reminder', '--reminder-id', 'rem-contract', '--requester', 'oren', '--input-json', JSON.stringify(input)]);
  }
  assert.throws(() => buildArgv({ ...update, input: { recipientIds: ['maya'] } }), /reminder_process_request_invalid/);
  assert.throws(() => buildArgv({ ...update, input: {} }));
});

test('captured two-event request admits the sanitized plan and rejects ungrounded leaf citations and schedule supersets', async () => {
  const productionRequest = "שני תזכורת יום שלישי הבא לשעה 11:00 ושעה 17:00: 'יעלי', כולל ביומן לחצי שעה";
  assert.ok(plain(roster) && Array.isArray(roster.recipients));
  const recipient = roster.recipients.find((item: unknown) => plain(item) && item.id === 'oren');
  assert.ok(plain(recipient) && typeof recipient.to === 'string');
  const sourceId = recipient.to;
  const productionNow = Date.parse('2026-09-22T10:00:00Z');
  const productionItem = (hour: string) => {
    const resolvedTime = `2026-09-29T${hour}:00:00+03:00`;
    const scheduleQuote = "יום שלישי הבא לשעה 11:00 ושעה 17:00";
    return {
      requesterId: "oren",
      sourceConversation: { type: "private", id: sourceId },
      recipientIds: ["oren"],
      content: "יעלי",
      verbatimRequest: productionRequest,
      provenance: {
        schemaVersion: 1,
        requesterId: "oren",
        contextId: `yaeli-two-events-2026-09-29-${hour}`,
        revision: 1,
        createdAt: new Date(productionNow - 1000).toISOString(),
        expiresAt: new Date(productionNow + 3600000).toISOString(),
        sourceConversation: { type: "private", id: sourceId },
        currentEvidenceId: "ev1",
        evidence: [{ id: "ev1", text: productionRequest }],
        fieldEvidence: [
          { field: "content", evidenceId: "ev1", quote: "'יעלי'" },
          { field: "schedule", evidenceId: "ev1", quote: scheduleQuote },
          { field: "calendar.requested", evidenceId: "ev1", quote: "כולל ביומן" },
          { field: "calendar.durationMinutes", evidenceId: "ev1", quote: "לחצי שעה" },
          { field: "calendar.eventSchedule", evidenceId: "ev1", quote: scheduleQuote },
        ],
      },
      schedule: { type: "one-shot", resolvedTime, timezone: "Asia/Jerusalem" },
      calendar: {
        calendarId: "primary",
        requested: true,
        durationMinutes: 30,
        eventSchedule: { type: "one-shot", resolvedTime, timezone: "Asia/Jerusalem" },
      },
      notifyRecipients: true,
    };
  };
  const sanitizedProductionPlan = {
    input: { items: [productionItem("11"), productionItem("17")] },
  };
  const route = resolveRoute(identities, { channel: 'whatsapp', accountId: identities.accountId, to: sourceId, senderId: sourceId });
  assert.ok(route);
  const schema = schemaForTool('benson_reminder_create_plan', identities, route);
  assert.equal(nativeCheck(schema, sanitizedProductionPlan), true);
  let transactions = 0;
  const deps: Dependencies = { identities, route, clock: () => new Date(productionNow),
    authority: { signal: new AbortController().signal, assertCurrent() {} },
    evidence: { async readCurrentUserText() { return productionRequest; },
      async readOriginalUserTurns() { return [productionRequest, 'An unrelated later request', productionRequest].map(text => ({text})); } },
    transaction: { async execute(request) {
      assert(request.operation === 'create-intent' && 'items' in request.input);
      transactions++;
      for (const item of request.input.items) {
        assert.deepEqual(Object.keys(item.calendar).sort(), ['calendarId', 'durationMinutes', 'eventSchedule', 'requested']);
        for (const schedule of [item.schedule, item.calendar.eventSchedule]) {
          assert(schedule);
          assert.deepEqual(Object.keys(schedule).sort(), ['resolvedTime', 'timezone', 'type']);
        }
      }
      return {status:'success'};
    } } };
  await executeReminderTool('benson_reminder_create_plan', sanitizedProductionPlan, deps);
  assert.equal(transactions, 1);
  const uncited = structuredClone(sanitizedProductionPlan);
  uncited.input.items[0]!.recipientIds.push('ilana');
  await assert.rejects(executeReminderTool('benson_reminder_create_plan', uncited, deps), /Reminder field evidence missing/);
  assert.equal(transactions, 1);
  const plan = structuredClone(sanitizedProductionPlan);
  const item = plan.input.items[0]!;
  const citation = item.provenance.fieldEvidence.find(field => field.field === 'schedule');
  assert.ok(citation); citation.field = 'schedule.resolvedTime';
  assert.equal(nativeCheck(schema, plan), false);
  for (const [target, key, value] of [
    ['item', 'schedules', [item.schedule]],
    ...['schedule', 'eventSchedule'].flatMap(target => [
      [target, 'cron', 'unused'], [target, 'offset', { value: 1, unit: 'seconds' }], [target, 'reference', 'request'],
    ] as const),
    ...['summary', 'description', 'location'].map(key =>
      ['calendar', key, { value: item.content, evidenceQuote: "'יעלי'", evidenceId: 'ev1' }] as const),
  ] as const) {
    const invalid = structuredClone(sanitizedProductionPlan), first = invalid.input.items[0]!;
    Object.assign(target === 'item' ? first : target === 'calendar' ? first.calendar :
      target === 'schedule' ? first.schedule : first.calendar.eventSchedule, { [key]: value });
    assert.equal(nativeCheck(schema, invalid), false, target + '.' + key);
  }
});

test('native and TypeBox validators accept the preserved DomainResult and reject foreign versions', () => {
  const projected = { schemaVersion: 2, kind: 'benson.domain-result', executionMode: 'deterministic',
    domain: 'reminder', domainSchemaVersion: 'legacy-unversioned', operation: 'list',
    outcome: { disposition: 'handled', status: 'success' },
    facts: { verified: true, verificationScope: ['full_list_read'], data: { matchCount: 0, matches: [] } },
    evidence: { observations: [{ ref: 'fixture-read', observedAt: '2026-10-17T00:00:00Z', freshness: 'fresh' }], gaps: [] },
    warnings: [], failures: { domain: null, handling: null },
    effects: { status: 'none', refs: [], details: [], reconciliation: { required: false, reason: null } },
    uncertainty: [], pendingContext: null, content: { state: 'usable', text: 'No reminders.', language: 'en' } };
  // The canonical validator intentionally returns frozen, null-prototype records.
  assert.equal(JSON.stringify(validateDomainResult(projected)), JSON.stringify(projected));
  assert.equal(nativeCheck(domain, projected), true);
  assert.equal(Value.Check(domain, projected), true);
  for (const value of [null, {}, { schemaVersion: 999 }, { kind: 'benson.domain-result' }]) {
    assert.equal(Value.Check(domain, value), false);
  }
});
