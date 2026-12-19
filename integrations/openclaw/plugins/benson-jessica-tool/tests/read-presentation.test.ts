import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fixture } from './fixtures/domain-state.js';
import { createJessicaReader } from '../../../../../agents/jessica-vacuum/lib/read-service.js';
import { executeJessicaStatusTask } from '../../../../../agents/jessica-vacuum/lib/task.js';
import { renderJessicaPresentation } from '../../../../../agents/jessica-vacuum/lib/presentation.js';
import { renderReminderPresentation } from '../../../../../agents/reminder-service/lib/presentation.js';
import { plain } from '../../../benson-routing/core/value.js';
test('domain-owned presentation preserves every retained golden and unsupported disposition', () => {
  const corpus: unknown = JSON.parse(readFileSync('integrations/openclaw/benson-routing/tests/fixtures/presentation-cases.json', 'utf8'));
  assert.ok(plain(corpus) && Array.isArray(corpus.cases) && plain(corpus.fixedClock));
  assert.equal(typeof corpus.fixedClock.now, 'string'); assert.equal(typeof corpus.fixedClock.timezone, 'string');
  const now = String(corpus.fixedClock.now), zone = String(corpus.fixedClock.timezone);
  let count = 0;
  for (const item of corpus.cases) {
    assert.ok(plain(item) && plain(item.expected) && (item.language === 'en' || item.language === 'he'));
    const result = item.domain === 'jessica' ? renderJessicaPresentation(item.result, item.language) : renderReminderPresentation(item.result, item.language, zone, now);
    if (item.expected.disposition === 'render_candidate') { assert.equal(result.kind, 'rendered', String(item.id)); if (result.kind === 'rendered') { assert.equal(result.text, item.expected.exactText); assert.deepEqual(result.pendingContext, item.expected.exactPendingContext ?? null); } }
    else { assert.equal(result.kind, 'unsupported', String(item.id)); }
    assert.ok(Object.isFrozen(result)); count++;
  }
  assert.equal(count, 15);
});
test('Jessica status task composes portable domain read, complete facts, cached-source wording and no effects', async () => {
  const f = fixture(), at = f.clock().toISOString(); let reads = 0;
  const reader = createJessicaReader({ registryConfig: f.registry, policyConfig: f.policy, clock: f.clock,
    source: { async readState() { reads++; return { state: { entity_id: 'vacuum.jesica_jesica', state: 'docked', last_updated: at, attributes: { battery: 97, active_segments: null, current_segment: 8 } }, observedAt: at }; }, async readSensors() { return new Map(); } } });
  const result = await executeJessicaStatusTask('status-call', { operation: 'status' }, { identity: f.identity, authority: f.authority, read: reader, clock: f.clock });
  assert.equal(result.facts.verified, true); assert.equal(result.executionMode, 'deterministic'); assert.equal(result.effects.status, 'none');
  assert.equal(reads, 1); assert.ok(result.content?.state === 'usable'); assert.match(result.content.text, /Home Assistant/u); assert.match(result.content.text, /97%/u);
  assert.equal(Object.hasOwn(result, 'runId'), false);
});
test('Jessica status distinguishes a charging robot with a completed task from room cleaning', async () => {
  const f = fixture(), at = f.clock().toISOString();
  const old = new Date(f.clock().getTime() - 86_400_000).toISOString();
  for (const [segments, task, charging, conflict, taskTime = at, chargeTime = at] of [
    [null,'completed','charging',true], [[8],'completed','charging',false],
    [null,'segment_cleaning','charging',false], [null,'completed','unavailable',false],
    [null,'completed','charging',false,old,at], [null,'completed','charging',false,at,old],
  ] as const) {
    const reader = createJessicaReader({ registryConfig: f.registry, policyConfig: f.policy, clock: f.clock, source: {
      async readState() { return { state: { entity_id: 'vacuum.jesica_jesica', state: 'cleaning', last_updated: at,
        attributes: { battery: 92, active_segments: segments, current_segment: 8 } }, observedAt: at }; },
      async readSensors() { return new Map([['sensor.jesica_task_status',task,taskTime],['sensor.jesica_charging_status',charging,chargeTime]]
        .map(([id,state,time]) => [id!, { entity_id:id!, state:state!, attributes:{}, last_updated:time! }])); },
    } });
    const result = await executeJessicaStatusTask('status-call', { operation: 'status' }, { identity: f.identity, authority: f.authority, read: reader, clock: f.clock });
    assert.ok(result.content?.state === 'usable');
    assert.equal(result.content.text.includes('אין דיווח על חדר פעיל'), conflict);
    assert.equal(result.content.text.includes('cleaning'), !conflict);
    assert.match(result.content.text, /92%/u);
  }
});
test('read awaits cannot disclose after retirement; forged status intent and asynchronous currentness fail closed', async () => {
  const f = fixture(), at = f.clock().toISOString(); let reads = 0;
  const reader = createJessicaReader({ registryConfig: f.registry, policyConfig: f.policy, clock: f.clock, source: {
    async readState() { reads++; f.retire(); return { state: { entity_id: 'vacuum.jesica_jesica', state: 'docked', last_updated: at, attributes: {} }, observedAt: at }; }, async readSensors() { return new Map(); } } });
  await assert.rejects(executeJessicaStatusTask('stale', { operation: 'status' }, { identity: f.identity, authority: f.authority, read: reader, clock: f.clock })); assert.equal(reads, 1);
  const g = fixture();
  await assert.rejects(executeJessicaStatusTask('forged', { operation: 'status', requesterId: 'oren' }, { identity: g.identity, authority: g.authority, read: reader }));
  await assert.rejects(executeJessicaStatusTask('async', { operation: 'status' }, { identity: g.identity, authority: { signal: g.abort.signal, async assertCurrent() {} }, read: reader }), /synchronous/);
});
