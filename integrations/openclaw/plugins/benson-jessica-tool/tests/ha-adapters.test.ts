import test from 'node:test';
import assert from 'node:assert/strict';
import { createHaTransport, readHaCredential } from '../../../../../agents/jessica-vacuum/lib/adapters/ha-transport.js';
import { createHaDevice } from '../../../../../agents/jessica-vacuum/lib/adapters/ha-device.js';
import { projectMap, projectSensorCollection, projectStatus, selectSensors } from '../../../../../agents/jessica-vacuum/lib/ha-read.js';
import type { MutationGuard } from '../../../../../agents/jessica-vacuum/lib/ports.js';
import { fixture } from './fixtures/domain-state.js';
test('shared credential acquisition carries cancellation without reading a real secret', async () => {
  const aborted = AbortSignal.abort();
  assert.throws(() => readHaCredential(aborted), { name: 'AbortError' });
  const f = fixture(); let received: AbortSignal | undefined;
  const transport = createHaTransport({ async readCredential(signal) { received = signal; return 'fixture-only'; },
    fetchImpl: async () => new Response('{}') });
  await transport.get('/api/states/vacuum.jesica_jesica', f.authority);
  assert.equal(received, f.authority.signal);
});
test('retiring the invocation during credential acquisition prevents the HA read', async () => {
  const f = fixture();
  let requests = 0;
  const transport = createHaTransport({ async readCredential() { f.retire(); return 'fixture-only'; },
    async fetchImpl() { requests++; return new Response('{}'); } });
  await assert.rejects(transport.get('/api/states/vacuum.jesica_jesica', f.authority));
  assert.equal(requests, 0);
});
test('HA status and maintenance retain typed values, source time and unavailable readings', () => {
  const f = fixture(), observedAt = f.clock().toISOString();
  const old = new Date(f.clock().getTime() - 60_000).toISOString();
  const future = new Date(f.clock().getTime() + 1).toISOString();
  const vacuum = { entity_id: 'vacuum.jesica_jesica', state: 'docked', last_updated: old,
    attributes: { battery: 100, current_segment: 8 } };
  const status = projectStatus(vacuum, observedAt);
  assert.equal(status.batteryLevel, 100);
  assert.equal(status.currentSegment, 8);
  assert.ok('locationMeaning' in status);
  assert.equal(status.locationMeaning, 'map_localization');
  assert.equal(status.sourceUpdatedAt, old);
  assert.throws(() => projectStatus({ ...vacuum, last_updated: future }, observedAt), { code: 'READ_INVALID' });

  const filter = { entity_id: 'sensor.jesica_filter_left', state: '16', attributes: {}, last_updated: old };
  const maintenance = (state: typeof filter) => projectSensorCollection(selectSensors([state]), 'maintenance', observedAt);
  const items = maintenance(filter);
  assert.deepEqual(items.find(item => item.name === 'filterPercent'), { name: 'filterPercent', value: 16, unit: '%',
    availability: 'available', sourceUpdatedAt: old, sourceKind: 'ha_cached_entity' });
  assert.deepEqual(items.find(item => item.name === 'dustBag'), { name: 'dustBag', value: null, unit: null,
    availability: 'unavailable', sourceUpdatedAt: null, sourceKind: 'ha_cached_entity' });
  assert.throws(() => maintenance({ ...filter, last_updated: future }), { code: 'READ_INVALID' });
  assert.throws(() => maintenance({ ...filter, state: '101' }), { code: 'READ_INVALID' });
});
test('HA map projection retains only canonical selected-map fields before closed validation', () => {
  const f = fixture(), map = f.evidence.map;
  assert.ok(map);
  const shortcuts = Object.fromEntries(map.shortcuts.map(shortcut => [String(shortcut.id), { id: shortcut.id, map_id: shortcut.mapId,
    tasks: shortcut.tasks.map(pass => pass.map(task => ({ ...task, vendor_extra: true }))), vendor_extra: true }]));
  const raw = { entity_id: 'vacuum.jesica_jesica', state: 'docked', attributes: { selected_map_id: map.mapId, selected_map: map.mapName,
    rooms: { [map.mapName]: map.rooms.map(room => ({ ...room, vendor_extra: true })), unused_map: null },
    shortcuts: { ...shortcuts, unused_map: { map_id: map.mapId + 1, tasks: null } } } };
  assert.deepEqual(projectMap(raw, f.clock().toISOString()), map);
  assert.throws(() => projectMap({ ...raw, attributes: { ...raw.attributes, rooms: { [map.mapName]: null } } }, f.clock().toISOString()), /Selected Home Assistant map/);
});
test('final POST fence runs after credential await, with no request after cancellation or owner loss', async () => {
  for (const stale of ['invocation', 'mutation', 'abort'] as const) {
    const f = fixture(); let posts = 0, owner = true;
    const guard: MutationGuard = { ...f.authority, async assertMutationCurrent() { if (!owner) throw new Error('stale owner'); } };
    const transport = createHaTransport({ async readCredential() { if (stale === 'invocation') f.retire(); else if (stale === 'mutation') owner = false; else f.abort.abort(); return 'fixture-credential'; },
      fetchImpl: async () => { posts++; return new Response('{}'); } });
    await assert.rejects(transport.post('/api/services/vacuum/start', {}, guard)); assert.equal(posts, 0);
  }
});
test('HA dispatch is allowlisted and preserves scalar/ordered collection payload semantics', async () => {
  const f = fixture(), effects: { path: string; body: unknown }[] = [];
  const transport = { async get() { throw new Error('unexpected GET'); }, async post(path: string, body: unknown) { effects.push({ path, body }); return { accepted: true }; } };
  const guard = { ...f.authority, async assertMutationCurrent() {} };
  for (const segments of [[8], [8, 11, 12]]) {
    const driver = createHaDevice(transport, { segments });
    await driver.dispatch({ kind: 'command', operation: 'clean', targetKind: 'rooms', workflowId: null, segments }, guard);
    assert.deepEqual(effects.at(-1)?.body, { entity_id: 'vacuum.jesica_jesica', segments: segments.length === 1 ? segments[0] : segments });
    await assert.rejects(driver.dispatch({ kind: 'command', operation: 'clean', targetKind: 'rooms', workflowId: null, segments: [999] }, guard), /unapproved/);
  }
  assert.equal(effects.length, 2);
});
