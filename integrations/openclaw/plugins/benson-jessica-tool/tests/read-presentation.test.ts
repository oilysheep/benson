import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { allowReadProjections, fixture, profileFixture } from './fixtures/domain-state.js';
import { createJessicaReader } from '../../../../../agents/jessica-vacuum/lib/read-service.js';
import { executeJessicaStatusTask } from '../../../../../agents/jessica-vacuum/lib/task.js';
import { renderJessicaPresentation, renderJessicaReadText } from '../../../../../agents/jessica-vacuum/lib/presentation.js';
import { matchesJessicaRequest } from '../../../../../agents/jessica-vacuum/lib/results.js';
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
test('Jessica distinguishes a reported position, a selected map and the cleaning target', async () => {
  const f = fixture(), at = f.clock().toISOString();
  allowReadProjections(f, 'rooms_location','rooms_map');
  const attrs = { ...profileFixture(false, f).attrs, active_segments: [10], has_temporary_map: false,
    selected_map_index: 1, maps: [{ id: 1, index: 1, name: 'הבית' }] };
  const state = { entity_id: 'vacuum.jesica_jesica', state: 'cleaning', last_updated: at, attributes: attrs };
  const reader = createJessicaReader({ registryConfig: f.registry, policyConfig: f.policy, clock: f.clock, source: {
    async readState() { return { state, observedAt: at }; }, async readSensors() { return new Map(); } } });
  const read = (request: unknown) => reader(request, f.identity, f.authority);
  const where = { operation: 'rooms', detail: 'location' }, map = { operation: 'rooms', detail: 'map' };
  const reply = async () => renderJessicaReadText(await read(where), f.clock());
  const selected = await read(map);
  assert.match(renderJessicaReadText(selected, f.clock()), /המפה.*הבית.*Home Assistant/);
  assert.equal(matchesJessicaRequest(where, selected), false);
  assert.equal(matchesJessicaRequest({ operation: 'rooms' }, selected), false);
  assert.equal(matchesJessicaRequest(map, await read({ operation: 'rooms' })), false);
  const position = await reply();
  assert.match(position, /המיקום.*סלון/);
  assert.doesNotMatch(position, /שירותי אורחים|מנקה/);
  state.state = 'unavailable';
  assert.match(await reply(), /לא ידוע/);
  assert.equal((await read(map)).error?.code, 'READ_UNAVAILABLE');
  state.state = 'cleaning';
  attrs.maps.push({ ...attrs.maps[0]!, id: 2 });
  assert.match(await reply(), /לא ידוע/);
  attrs.maps.pop();
  attrs.has_temporary_map = true;
  assert.match(await reply(), /לא ידוע/);
  attrs.has_temporary_map = false;
  attrs.selected_map_index = 2;
  assert.match(await reply(), /לא ידוע/);
  attrs.selected_map_index = 1;
  attrs.current_segment = 0;
  assert.match(await reply(), /לא ידוע/);
  const status = await read({ operation: 'status' });
  assert.ok(status.data && 'kind' in status.data && status.data.kind === 'status');
  assert.equal(status.data.currentSegment, null);
  assert.equal(status.data.batteryLevel, 97);
  for (const current_segment of [-1, 1.5, '0']) {
    Object.assign(attrs, { current_segment });
    assert.equal((await read({ operation: 'status' })).error?.code, 'READ_INVALID');
  }
  attrs.current_segment = 8;
  state.state = 'docked';
  attrs.active_segments = [];
  const dock = await reply();
  assert.match(dock, /עמדת הטעינה/);
  assert.doesNotMatch(dock, /סלון/);
  for (const name of ['read_status', 'read_rooms']) {
    const registry = structuredClone(f.registry);
    registry.capabilities.find(cap => cap.name === name)!.support = 'disabled';
    const denied = createJessicaReader({ registryConfig: registry, policyConfig: f.policy, clock: f.clock, source: {
      async readState() { return { state, observedAt: at }; }, async readSensors() { return new Map(); } } });
    assert.equal((await denied(where, f.identity, f.authority)).error?.code, 'CAPABILITY_UNSUPPORTED');
  }
  attrs.selected_map_id++;
  assert.equal((await read(map)).verified, false);
  assert.equal((await read(where)).verified, false);
  attrs.selected_map_id--;
  for (let i = 0; i < 61; i++) f.tick();
  assert.equal((await read(where)).error?.code, 'MAP_STALE');
});
test('Jessica bounds device schedules and recovery entries to reported data without disclosing raw options', async () => {
  const f = fixture(), at = f.clock().toISOString();
  allowReadProjections(f, 'status_schedules','rooms_backups','rooms_map');
  const item = { enabled: true, invalid: false, once: false, time: '07:00', options: ['private-data'] };
  const saved = { id: 1, name: 'הבית', recovery_map: ['private-data: Map1 (Original)', '12/16/26 07:00:00: Map2 (Backup)'] };
  const attrs: Record<string, unknown> = { ...profileFixture(false, f).attrs, scheduled_clean: true, maps: [saved],
    schedule: [item, { ...item, enabled: false, once: true }, { ...item, enabled: false, invalid: true }] };
  const state = { entity_id: 'vacuum.jesica_jesica', state: 'docked', last_updated: at, attributes: attrs };
  let sensorReads = 0;
  const source = { async readState() { return { state, observedAt: at }; }, async readSensors() { sensorReads++; return new Map(); } };
  const reader = createJessicaReader({ registryConfig: f.registry, policyConfig: f.policy, clock: f.clock, source });
  const read = (request: unknown) => reader(request, f.identity, f.authority);
  const schedules = { operation: 'status', detail: 'schedules' }, backups = { operation: 'rooms', detail: 'backups' };
  const jobs = await read(schedules), recovery = await read(backups);
  assert.doesNotMatch(JSON.stringify([jobs, recovery]), /private-data|12\/16\/26/);
  assert.match(renderJessicaReadText(jobs, f.clock()), /07:00.*חוזר.*פעיל\n.*חד־פעמי.*כבוי\n.*לא תקין.*חלקית/);
  assert.match(renderJessicaReadText(recovery, f.clock()), /1\. מקור.*2\. גיבוי.*Home Assistant.*לא אומתה/);
  assert.equal(matchesJessicaRequest({ operation: 'status' }, jobs), false);
  assert.equal(matchesJessicaRequest({ operation: 'rooms', detail: 'map' }, recovery), false);
  assert.equal(sensorReads, 0);
  for (const bad of [undefined, [item, { ...item, time: '25:12' }], [{ ...item, invalid: true }], Array(11).fill(item)]) {
    attrs.schedule = bad;
    assert.match(renderJessicaReadText(await read(schedules), f.clock()), /אינה זמינה/);
  }
  attrs.schedule = [];
  assert.match(renderJessicaReadText(await read(schedules), f.clock()), /לא דווחו.*חלקית/);
  for (const maps of [undefined, [saved, saved], [{ ...saved, id: 2 }], [{ ...saved, recovery_map: null }],
    [{ ...saved, recovery_map: ['untrusted: Map2 (Backup)'] }]]) {
    attrs.maps = maps;
    assert.match(renderJessicaReadText(await read(backups), f.clock()), /אינו זמין/);
  }
  attrs.maps = [saved];
  for (const request of [schedules, backups]) {
    const registry = structuredClone(f.registry);
    registry.capabilities.find(cap => cap.name === 'read_' + request.operation)!.support = 'disabled';
    const denied = createJessicaReader({ registryConfig: registry, policyConfig: f.policy, clock: f.clock, source });
    assert.equal((await denied(request, f.identity, f.authority)).error?.code, 'CAPABILITY_UNSUPPORTED');
    state.state = 'unavailable';
    assert.equal((await read(request)).verified, false);
    state.state = 'docked';
    Reflect.deleteProperty(state, 'last_updated');
    assert.equal((await read(request)).verified, false);
    state.last_updated = at;
  }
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
test('Jessica keeps unverified optional reads behind the existing registry', async () => {
  const f = fixture();
  const reader = createJessicaReader({ registryConfig: f.registry, policyConfig: f.policy, clock: f.clock,
    source: {
      async readState() { return assert.fail('Unverified projection accessed HA'); },
      async readSensors() { return assert.fail('Unverified projection accessed HA'); },
    } });
  for (const request of [
    { operation: 'status', detail: 'schedules' },
    ...['map', 'location', 'backups'].map(detail => ({ operation: 'rooms', detail })),
    ...['today', 'recent'].map(window => ({ operation: 'statistics', window })),
  ]) {
    const result = await reader(request, f.identity, f.authority);
    assert.equal(result.error?.code, 'CAPABILITY_UNSUPPORTED');
    assert.equal(result.data, null);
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
