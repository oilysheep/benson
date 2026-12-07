import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createHaDevice } from '../lib/adapters/ha-device.js';
import { createHaTransport } from '../lib/adapters/ha-transport.js';
import { decode, plain } from '../../../integrations/openclaw/benson-routing/core/value.js';
import { createOperationState, type StateRecords } from '../lib/operation-state.js';
import type { DeviceSnapshot } from '../lib/ports.js';
import { assertFreshMap, loadRegistry, type Registry } from '../lib/registry.js';
import { validateResult, ActionDataSchema, type ActionData, type Result } from '../lib/results.js';

type Room = Registry['rooms'][number];
type Canary = { id: string; subject?: string; room?: string; rooms?: string[] };
type CanaryEvidence = Omit<DeviceSnapshot, 'status' | 'taskStatus'> & {
  status: Pick<DeviceSnapshot['status'], 'state' | 'activeSegments'>;
  taskStatus?: { state: string; sourceUpdatedAt: string; observedAt?: string } | null;
};
export interface CanaryInputs {
  registry: Registry;
  claim: StateRecords[`under-test:${string}`] | null;
  device?: { active: { phase?: string } | null; resource?: StateRecords['device:jessica-vacuum']['resource'] } | null;
  evidence: CanaryEvidence;
  now?: Date;
}
export type DurableInputs = Omit<CanaryInputs, 'evidence'> & { history: { version?: string; result: Pick<Result, 'status' | 'error'> & { data: unknown } } | null };

export async function assertCanaryReleased(device: unknown) {
  assert(device !== undefined, 'Missing device lookup');
  const forbidden = () => { throw new Error('Read-only Jessica canary'); };
  // Decode this single SQLite snapshot with the same version and custody checks as reserve().
  const state = createOperationState({
    async lookup() { return device === null ? undefined : device; },
    observe: forbidden, compareAndSet: forbidden, registerIfAbsent: forbidden,
  });
  const resource = await state.resource();
  assert(resource.owner === null, 'Jessica device is still owned');
}

export async function readCanaryDevice(scope: Parameters<typeof createHaDevice>[1]) {
  const { get } = createHaTransport();
  const device = createHaDevice({ get, async post() { throw new Error('Read-only Jessica canary'); } }, scope);
  const signal = new AbortController().signal;
  return device.read({ signal, assertCurrent() { signal.throwIfAborted(); } });
}

export function actionResult(result: { data: unknown }): ActionData {
  return decode(ActionDataSchema, result.data, 'jessica_action_observation_invalid');
}

const PLUGIN_ID = 'benson-jessica-tool';
const NAMESPACE = 'jessica-operations-v1';
const CANARY: Canary = { id: 'stage6-guest-bathroom-20260920', room: 'guest_bathroom' };
const DB_PATH = '/home/oa/.openclaw/state/openclaw.sqlite';
const REGISTRY_URL = new URL('../config/registry.v1.json', import.meta.url);

export function records() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const get = db.prepare('SELECT value_json FROM plugin_state_entries WHERE plugin_id = ? AND namespace = ? AND entry_key = ?');
  return {
    lookup: <K extends keyof StateRecords>(key: K): StateRecords[K] | null => {
      const row = get.get(PLUGIN_ID, NAMESPACE, key);
      if (!row) return null;
      assert(typeof row.value_json === 'string');
      const stored: unknown = JSON.parse(row.value_json);
      assert(plain(stored), 'Malformed Jessica state row');
      return stored as StateRecords[K];
    },
    close: () => db.close(),
  };
}

function targetRooms(registry: Registry, canary: Canary): Room[] {
  const slugs = canary.rooms ?? [canary.room];
  assert(Array.isArray(slugs) && slugs.length >= 1 && new Set(slugs).size === slugs.length,
    'Canary target set is invalid');
  return slugs.map((slug) => {
    const room = registry.rooms.find((item) => item.slug === slug && item.enabled);
    assert(room, `Canary room ${slug} is missing`);
    return room;
  });
}

function targetOutput(rooms: Room[]) {
  return rooms.length === 1 ? { room: rooms[0]!.slug, segmentId: rooms[0]!.segmentId } :
    { rooms: rooms.map((room) => room.slug), segmentIds: rooms.map((room) => room.segmentId) };
}

function checkedRoomScope(registry: Registry, canary: Canary, rooms: Room[]) {
  const scope = registry.underTest;
  assert(scope && scope.id === canary.id && scope.maxDispatches === 1);
  if (rooms.length === 1) {
    assert.equal(scope.capability, 'clean_single_room');
    assert.equal('room' in scope && scope.room, rooms[0]!.slug, 'Under-test room differs');
  } else {
    assert.equal(scope.capability, 'clean_multi_room');
    assert(scope.rooms);
    assert.deepEqual([...scope.rooms].sort(), rooms.map((room) => room.slug).sort(),
      'Under-test target set differs');
  }
  if (canary.subject !== undefined) assert.equal(scope.subject, canary.subject, 'Under-test requester scope differs');
  return scope;
}

export async function checkPreflight({ registry, claim, device, evidence, now = new Date() }: CanaryInputs, canary = CANARY) {
  const rooms = targetRooms(registry, canary);
  const scope = checkedRoomScope(registry, canary, rooms);
  assert(Date.parse(scope.expiresAt) > now.getTime(), 'Under-test scope has expired');
  assert.equal(registry.capabilities.find((item) => item.name === scope.capability)?.support, 'reported');
  assert.equal(claim, null, 'Under-test dispatch was already claimed');
  await assertCanaryReleased(device);
  assertFreshMap(registry, evidence.map, now);
  assert(['docked', 'idle'].includes(evidence.status.state), 'Vacuum is not idle');
  assert(evidence.status.activeSegments === null ||
    (Array.isArray(evidence.status.activeSegments) && evidence.status.activeSegments.length === 0),
    'Vacuum reports active segments');
  assert.equal(evidence.taskStatus?.state, 'completed', 'Task status is not completed');
  assert.equal(evidence.error, null, 'Vacuum reports an error');
  return { ...targetOutput(rooms), vacuumState: evidence.status.state, taskStatus: evidence.taskStatus.state };
}

export function checkOutcome({ registry, claim, device, history }: DurableInputs, canary = CANARY) {
  assert(claim?.version === '1' && typeof claim.requestKey === 'string' &&
    typeof claim.operationId === 'string' && Number.isFinite(Date.parse(claim.claimedAt)),
  'Under-test dispatch claim is missing or invalid');
  assert.equal(device?.active ?? null, null, `Jessica operation remains ${device?.active?.phase ?? 'active'}`);
  assert(history?.version === '1' && history.result, 'No durable Jessica outcome exists');
  const result = history.result;
  const data = actionResult(result);
  assert.equal(result.status, 'success', `Canary did not verify: ${result.error?.code ?? result.status}`);
  const rooms = targetRooms(registry, canary);
  if (canary.subject !== undefined) checkedRoomScope(registry, canary, rooms);
  const expectedPlan = { operation: 'clean', targetKind: 'rooms', rooms: rooms.map((room) => ({ slug: room.slug, segmentId: room.segmentId })),
    settings: null, underTestId: canary.id, roomTaskSignal: true };
  const observedAt = data.observation?.observedAt;
  assert(typeof observedAt === 'string' && Number.isFinite(Date.parse(observedAt)), 'Verified observation is missing');
  validateResult(result, expectedPlan, new Date(observedAt));
  assert.equal(data.operationId, claim.operationId, 'Result differs from the claimed operation');
  assert.equal(data.outcome, 'started');
  assert.equal(data.dispatch, 'accepted');
  assert(Date.parse(data.observation!.taskStatus!.sourceUpdatedAt) >= Date.parse(claim.claimedAt),
    'Task transition predates the claimed dispatch');
  return { operationId: data.operationId, ...targetOutput(rooms),
    taskUpdatedAt: data.observation!.taskStatus!.sourceUpdatedAt,
    observedAt, outcome: data.outcome };
}

export function checkLiveOutcome({ registry, claim, evidence, now = new Date() }: Omit<CanaryInputs, 'device'>, canary: Canary): { liveState: string; liveSegmentId?: number; liveSegmentIds?: number[]; liveTaskUpdatedAt: string } {
  assert(claim);
  assert(canary, 'Canary scope is required');
  assertFreshMap(registry, evidence.map, now);
  const rooms = targetRooms(registry, canary);
  assert.equal(evidence.status.state, 'cleaning', 'Vacuum is not currently cleaning');
  assert(Array.isArray(evidence.status.activeSegments));
  assert.deepEqual([...evidence.status.activeSegments].sort((a, b) => a - b),
    rooms.map((room) => room.segmentId).sort((a, b) => a - b), 'Live target differs from the canary set');
  assert.equal(evidence.taskStatus?.state, 'room_cleaning', 'Live task signal is not room cleaning');
  assert(Number.isFinite(Date.parse(evidence.taskStatus?.sourceUpdatedAt)), 'Live task timestamp is invalid');
  assert(Date.parse(evidence.taskStatus.sourceUpdatedAt) >= Date.parse(claim.claimedAt),
    'Live task signal predates the claimed dispatch');
  assert.equal(evidence.error, null, 'Vacuum reports an error');
  return { liveState: evidence.status.state, ...(rooms.length === 1 ?
    { liveSegmentId: rooms[0]!.segmentId } : { liveSegmentIds: rooms.map((room) => room.segmentId) }),
    liveTaskUpdatedAt: evidence.taskStatus.sourceUpdatedAt };
}

const HOME_CANARY = { id: 'fc2-home-20260925', subject: 'oren' };

function freshDeviceTimestamp(value: unknown, now: Date): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    Date.parse(value) <= now.getTime() && now.getTime() - Date.parse(value) <= 90_000;
}

function homeGeometry(registry: Registry, evidence: CanaryEvidence, now: Date) {
  assertFreshMap(registry, evidence.map, now);
  const geometry = evidence.homeGeometry;
  assert(geometry && geometry.sha256 === (registry.underTest?.capability === 'clean_home' ? registry.underTest.reviewedGeometrySha256 : undefined),
    'Reviewed selected-map geometry digest differs');
  assert.equal(geometry.mapId, registry.mapBinding.mapId, 'Selected map differs');
  assert(freshDeviceTimestamp(geometry.deviceMapListReadAt, now), 'MAP_LIST device read is stale');
  assert(Number.isFinite(Date.parse(geometry.savedMapLoadedAt)) &&
    Date.parse(geometry.savedMapLoadedAt) <= now.getTime(), 'Saved map was not loaded');
  const visible = registry.rooms.filter((room) => room.enabled).map((room) => room.segmentId);
  const disabled = registry.rooms.filter((room) => !room.enabled).map((room) => room.segmentId);
  assert.deepEqual([...geometry.visibleSegmentIds].sort((a, b) => a - b),
    [...visible].sort((a, b) => a - b), 'Visible target IDs differ');
  assert(Array.isArray(geometry.hiddenSegmentIds) && geometry.hiddenSegmentIds.length === 4 &&
    new Set(geometry.hiddenSegmentIds).size === 4 &&
    disabled.every((id) => geometry.hiddenSegmentIds.includes(id)) &&
    geometry.hiddenSegmentIds.every((id) => !visible.includes(id)),
  'Four reviewed excluded segments are not preserved');
  assert.equal(geometry.noGoCount, 1, 'Reviewed no-go area differs');
  assert.equal(geometry.noMopCount, 0, 'Reviewed no-mop count differs');
  assert.equal(geometry.virtualWallCount, 5, 'Reviewed virtual walls differ');
  return { geometrySha256: geometry.sha256, visibleSegmentIds: visible,
    hiddenSegmentIds: geometry.hiddenSegmentIds, noGoCount: geometry.noGoCount,
    virtualWallCount: geometry.virtualWallCount, mapListReadAt: geometry.deviceMapListReadAt };
}

export async function checkHomePreflight({ registry, claim, device, evidence, now = new Date() }: CanaryInputs,
  canary = HOME_CANARY) {
  const scope = registry.underTest;
  assert(scope && scope.id === canary.id && scope.capability === 'clean_home' &&
    scope.subject === canary.subject && scope.maxDispatches === 1,
  'Oren-only home scope differs');
  assert(Date.parse(scope.expiresAt) > now.getTime(), 'Home scope expired');
  assert.equal(registry.capabilities.find((item) => item.name === 'clean_home')?.support, 'reported');
  assert.equal(claim, null, 'Home scope was already claimed');
  await assertCanaryReleased(device);
  const geometry = homeGeometry(registry, evidence, now);
  assert(['docked', 'idle'].includes(evidence.status?.state), 'Vacuum is not idle');
  assert(evidence.status.activeSegments === null ||
    Array.isArray(evidence.status.activeSegments) && evidence.status.activeSegments.length === 0,
  'Vacuum reports active segments');
  assert.equal(evidence.taskStatus?.state, 'completed', 'Task status is not completed');
  assert.equal(evidence.taskDevice?.value, 0, 'Device task is not idle');
  assert(freshDeviceTimestamp(evidence.taskDevice?.sourceReadAt, now), 'TASK_STATUS device read is stale');
  assert.equal(evidence.error, null, 'Vacuum reports an error');
  return { ...geometry, vacuumState: evidence.status.state,
    deviceTaskValue: evidence.taskDevice.value, taskReadAt: evidence.taskDevice.sourceReadAt };
}

export function checkHomeOutcome({ registry, claim, device, history }: DurableInputs, canary = HOME_CANARY) {
  assert(claim?.version === '1' && typeof claim.requestKey === 'string' &&
    typeof claim.operationId === 'string' && Number.isFinite(Date.parse(claim.claimedAt)),
  'Home dispatch claim is missing or invalid');
  assert.equal(device?.active ?? null, null, 'Home operation remains unresolved');
  assert(history?.version === '1' && history.result, 'No durable home result exists');
  const result = history.result;
  const data = actionResult(result);
  assert.equal(result.status, 'success', `Home start did not verify: ${result.error?.code ?? result.status}`);
  const expectedPlan = { operation: 'clean', targetKind: 'home', rooms: [],
    settings: null, underTestId: canary.id,
    homeGeometrySha256: (registry.underTest?.capability === 'clean_home' ? registry.underTest.reviewedGeometrySha256 : undefined), roomTaskSignal: false };
  const observedAt = data.observation?.observedAt;
  assert(typeof observedAt === 'string' && Number.isFinite(Date.parse(observedAt)), 'Home observation is missing');
  validateResult(result, expectedPlan, new Date(observedAt));
  assert.equal(data.operationId, claim.operationId, 'Result differs from claimed operation');
  assert(Date.parse(data.observation!.homeTask!.sourceReadAt) >= Date.parse(claim.claimedAt),
    'Home device task read predates claim');
  assert(Date.parse(data.observation!.homeTask!.mapListReadAt) >= Date.parse(claim.claimedAt),
    'Home map read predates claim');
  return { operationId: data.operationId, outcome: data.outcome,
    taskReadAt: data.observation!.homeTask!.sourceReadAt,
    mapListReadAt: data.observation!.homeTask!.mapListReadAt, observedAt };
}

export function checkHomeLive({ registry, claim, evidence, now = new Date() }: CanaryInputs,
  canary = HOME_CANARY) {
  assert(claim?.operationId, 'Home claim is absent');
  const geometry = homeGeometry(registry, evidence, now);
  assert.equal(evidence.status?.state, 'cleaning', 'Vacuum is not cleaning');
  assert(evidence.status.activeSegments === null ||
    Array.isArray(evidence.status.activeSegments) && evidence.status.activeSegments.length === 0,
  'Room-cleaning target appeared');
  assert.equal(evidence.taskDevice?.value, 1, 'Device does not report AUTO_CLEANING');
  assert(freshDeviceTimestamp(evidence.taskDevice?.sourceReadAt, now) &&
    Date.parse(evidence.taskDevice.sourceReadAt) >= Date.parse(claim.claimedAt),
  'Fresh post-claim AUTO_CLEANING read is missing');
  assert(Date.parse(geometry.mapListReadAt) >= Date.parse(claim.claimedAt),
    'Fresh post-claim MAP_LIST read is missing');
  assert.equal(evidence.error, null, 'Vacuum reports an error');
  return { ...geometry, liveState: evidence.status.state,
    deviceTaskValue: evidence.taskDevice.value, taskReadAt: evidence.taskDevice.sourceReadAt };
}

export function checkHomeCleanup({ registry, claim, evidence, now = new Date() }: CanaryInputs,
  canary = HOME_CANARY) {
  assert(claim?.operationId, 'Home claim is absent');
  const geometry = homeGeometry(registry, evidence, now);
  assert.equal(evidence.status?.state, 'docked', 'Vacuum has not returned to dock');
  assert(evidence.status.activeSegments === null ||
    Array.isArray(evidence.status.activeSegments) && evidence.status.activeSegments.length === 0,
  'Active room target remains');
  assert.equal(evidence.taskStatus?.state, 'completed', 'Task status has not cleared');
  assert.equal(evidence.taskDevice?.value, 0, 'Device task status is not idle');
  assert(freshDeviceTimestamp(evidence.taskDevice?.sourceReadAt, now), 'Cleanup task read is stale');
  assert.equal(evidence.error, null, 'Vacuum reports an error');
  return { ...geometry, liveState: evidence.status.state,
    deviceTaskValue: evidence.taskDevice.value, taskReadAt: evidence.taskDevice.sourceReadAt };
}

export async function runHomeCanary({ mode, canary = HOME_CANARY }: { mode: string | undefined; canary?: typeof HOME_CANARY }) {
  assert(['preflight', 'after', 'cleanup'].includes(mode ?? ''),
    'Usage: check-stage6-canary.js home preflight|after|cleanup');
  const registry = loadRegistry(JSON.parse(readFileSync(REGISTRY_URL, 'utf8')));
  const { lookup, close } = records();
  try {
    const claim = lookup(`under-test:${canary.id}`);
    const device = lookup('device:jessica-vacuum');
    const evidence = await readCanaryDevice({ segments: [], home: true });
    if (mode === 'preflight') {
      return { check: 'fc2-home-preflight', status: 'PASS',
        ...await checkHomePreflight({ registry, claim, device, evidence }, canary) };
    }
    const history = claim ? lookup(`request:${claim.requestKey}`) : null;
    const durable = checkHomeOutcome({ registry, claim, device, history }, canary);
    const live = mode === 'after' ?
      checkHomeLive({ registry, claim, evidence }, canary) :
      checkHomeCleanup({ registry, claim, evidence }, canary);
    return { check: `fc2-home-${mode}`, status: 'PASS', ...durable, ...live };
  } finally {
    close();
  }
}

export async function runRoomCanary({ canary = CANARY, label = 'stage6', mode, requireLiveAfter = false }: { canary?: Canary; label?: string; mode: string | undefined; requireLiveAfter?: boolean }) {
  assert(['preflight', 'after'].includes(mode ?? ''), `Usage: check-${label}-canary.js preflight|after`);
  const registry = loadRegistry(JSON.parse(readFileSync(REGISTRY_URL, 'utf8')));
  const { lookup, close } = records();
  try {
    const claim = lookup(`under-test:${canary.id}`);
    const device = lookup('device:jessica-vacuum');
    const rooms = targetRooms(registry, canary);
    if (mode === 'preflight') {
      const evidence = await readCanaryDevice({ segments: rooms.map(room => room.segmentId) });
      return { check: `${label}-preflight`, status: 'PASS',
        ...await checkPreflight({ registry, claim, device, evidence }, canary) };
    }
    const history = claim ? lookup(`request:${claim.requestKey}`) : null;
    const durable = checkOutcome({ registry, claim, device, history }, canary);
    const live = requireLiveAfter ? checkLiveOutcome({ registry, claim,
      evidence: await readCanaryDevice({ segments: rooms.map(room => room.segmentId) }) }, canary) : {};
    return { check: `${label}-after`, status: 'PASS', ...durable, ...live };
  } finally {
    close();
  }
}

async function main() {
  const [kind, mode, id, subject, ...rooms] = process.argv.slice(2);
  let result;
  if (kind === 'room') {
    assert((mode === 'preflight' || mode === 'after') && id && subject && rooms.length,
      'Usage: check-stage6-canary.js room preflight|after SCOPE_ID SUBJECT ROOM [ROOM ...]');
    result = await runRoomCanary({ mode, canary: { id, subject, rooms }, label: 'room', requireLiveAfter: true });
  } else {
    result = kind === 'home' ? await runHomeCanary({ mode }) : await runRoomCanary({ mode: kind });
  }
  console.log(JSON.stringify(result));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(JSON.stringify({ check: 'stage6-canary', status: 'FAIL',
      reason: error instanceof Error ? error.message : 'Unknown error' }));
    process.exitCode = 1;
  });
}
