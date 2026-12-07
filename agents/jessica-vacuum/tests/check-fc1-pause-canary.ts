import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertCanaryReleased, actionResult, readCanaryDevice, records, type CanaryInputs, type DurableInputs } from './check-stage6-canary.js';
import { assertFreshMap, loadRegistry, type Registry } from '../lib/registry.js';
import { validateResult } from '../lib/results.js';

const REGISTRY_URL = new URL('../config/registry.v1.json', import.meta.url);

type Control = 'pause' | 'dock';
type ControlOptions = { capability?: Control; expectedRoom?: string | string[] };
function scopeFor(registry: Registry, capability: Control, now: Date, requireActive: boolean, expectedRoom: string | string[] = 'guest_bathroom') {
  const scope = registry.underTest;
  assert(['pause', 'dock'].includes(capability), 'FC1 control capability is invalid');
  const expectedRooms = Array.isArray(expectedRoom) ? expectedRoom : [expectedRoom];
  const scopeRooms = scope && 'rooms' in scope ? scope.rooms : scope && 'room' in scope ? [scope.room] : [];
  assert(scope?.capability === capability && sameSet(expectedRooms, scopeRooms) &&
    scope.subject === 'oren' && scope.maxDispatches === 1,
  `FC1 Oren ${capability} scope is unavailable`);
  if (requireActive) assert(Date.parse(scope.expiresAt) > now.getTime(), `FC1 ${capability} scope expired`);
  return scope;
}

function scopeSegments(registry: Registry, scope: NonNullable<Registry['underTest']>) {
  return ('rooms' in scope ? scope.rooms : 'room' in scope ? [scope.room] : []).map((slug) => {
    const room = registry.rooms.find((item) => item.slug === slug && item.enabled);
    assert(room, 'Canary room binding is unavailable');
    return { slug, segmentId: room.segmentId };
  });
}

function sameSet(actual: unknown, expected: readonly unknown[]) {
  return Array.isArray(actual) && actual.length === expected.length &&
    expected.every((value) => actual.includes(value));
}

function recent<T extends { observedAt?: string; sourceUpdatedAt: string }>(signal: T | null | undefined, now: Date, ageMs: number): signal is T & { observedAt: string } {
  return !!signal && typeof signal.observedAt === 'string' && Number.isFinite(Date.parse(signal.sourceUpdatedAt)) &&
    Number.isFinite(Date.parse(signal?.observedAt)) &&
    Date.parse(signal.sourceUpdatedAt) <= Date.parse(signal.observedAt) &&
    now.getTime() >= Date.parse(signal.sourceUpdatedAt) &&
    now.getTime() - Date.parse(signal.sourceUpdatedAt) <= ageMs;
}

export async function checkIdle({ registry, claim, device, evidence, capability = 'pause', expectedRoom = 'guest_bathroom', now = new Date() }: CanaryInputs & ControlOptions) {
  const scope = scopeFor(registry, capability, now, true, expectedRoom);
  const rooms = scopeSegments(registry, scope);
  assert.equal(claim, null, `One-shot ${capability} dispatch was already claimed`);
  await assertCanaryReleased(device);
  assertFreshMap(registry, evidence.map, now);
  assert.equal(evidence.error, null, 'Robot error is present');
  assert.equal(evidence.status.state, 'docked', 'Robot is not safely docked');
  assert(evidence.status.activeSegments === null ||
    Array.isArray(evidence.status.activeSegments) && evidence.status.activeSegments.length === 0,
  'Robot still has active segments');
  assert.equal(evidence.taskStatus?.state, 'completed', 'Previous task has not ended');
  return { checkedAt: now.toISOString(), scopeId: scope.id,
    rooms: rooms.map((room) => room.slug), segments: rooms.map((room) => room.segmentId),
    state: 'docked' };
}

export async function checkPreflight({ registry, claim, device, evidence, capability = 'pause', expectedRoom = 'guest_bathroom', now = new Date() }: CanaryInputs & ControlOptions) {
  const scope = scopeFor(registry, capability, now, true, expectedRoom);
  const rooms = scopeSegments(registry, scope);
  const segments = rooms.map((room) => room.segmentId);
  assert.equal(claim, null, `One-shot ${capability} dispatch was already claimed`);
  await assertCanaryReleased(device);
  assertFreshMap(registry, evidence.map, now);
  assert.equal(evidence.error, null, 'Robot error is present');
  assert.equal(evidence.status.state, 'cleaning', 'Robot is not cleaning');
  assert(sameSet(evidence.status.activeSegments, segments), 'Active rooms differ from scope');
  assert.equal(evidence.taskStatus?.state, 'room_cleaning', 'Room-cleaning task is not active');
  assert(recent(evidence.taskStatus, now, 600_000), 'Task-status signal is stale');
  const progress = ([['area', evidence.currentArea], ['time', evidence.currentTime]] as const).find(([, signal]) =>
    recent(signal, now, 30_000) && signal.value > 0 &&
    Date.parse(signal.sourceUpdatedAt) > Date.parse(evidence.taskStatus!.sourceUpdatedAt));
  assert(progress, 'Positive current-task progress is not fresh');
  if (capability === 'dock') {
    assert(recent(evidence.chargingStatus, now, 600_000) &&
      evidence.chargingStatus.value === 'not_charging',
    'Robot is not independently proved away from the charger');
  }
  return { checkedAt: now.toISOString(), scopeId: scope.id,
    rooms: rooms.map((room) => room.slug), segments,
    ...(rooms.length === 1 ? { room: rooms[0]!.slug, segmentId: rooms[0]!.segmentId } : {}),
    progressSignal: progress[0], progressValue: progress[1]!.value,
    progressUpdatedAt: progress[1]!.sourceUpdatedAt,
    taskStatusUpdatedAt: evidence.taskStatus.sourceUpdatedAt,
    ...(capability === 'dock' ? {
      chargingStatus: evidence.chargingStatus!.value,
      chargingUpdatedAt: evidence.chargingStatus!.sourceUpdatedAt,
    } : {}) };
}

export function checkOutcome({ registry, claim, device, history, evidence,
  capability = 'pause', expectedRoom = 'guest_bathroom', now = new Date() }: DurableInputs & Pick<CanaryInputs, "evidence"> & ControlOptions) {
  const scope = scopeFor(registry, capability, now, false, expectedRoom);
  const rooms = scopeSegments(registry, scope);
  const segments = rooms.map((room) => room.segmentId);
  assert(claim?.version === '1' && typeof claim.requestKey === 'string' &&
    typeof claim.operationId === 'string' && Number.isFinite(Date.parse(claim.claimedAt)),
  'One-shot dispatch claim is missing');
  assert.equal(device?.active ?? null, null, 'Jessica operation remains unresolved');
  const result = history?.result;
  assert(result, 'Durable native result is missing');
  const data = actionResult(result);
  assert.equal(result.status, 'success', `${capability} was not verified: ${result.error?.code ?? result.status}`);
  const observedAt = data.observation?.observedAt;
  assert(typeof observedAt === 'string' && Number.isFinite(Date.parse(observedAt)), `${capability} observation is missing`);
  assert(sameSet(data.rooms, rooms.map((room) => room.slug)), 'Result room set differs from scope');
  const resultRooms = data.rooms.map((slug) => rooms.find((room) => room.slug === slug));
  validateResult(result, { operation: capability, rooms: resultRooms, settings: null },
    new Date(observedAt));
  assert.equal(data.operationId, claim.operationId, 'Result differs from claimed operation');
  assert.equal(data.dispatch, 'accepted');
  assert.equal(evidence.error, null, 'Robot error is present');
  if (capability === 'pause') {
    assert.equal(data.outcome, 'paused');
    assert(sameSet(data.observation!.activeSegments, segments), 'Result paused target changed');
    assert(Date.parse(data.observation!.taskStatus!.sourceUpdatedAt) >= Date.parse(claim.claimedAt),
      'Pause signal predates dispatch claim');
    assert.equal(evidence.status.state, 'paused', 'Robot is no longer paused');
    assert(sameSet(evidence.status.activeSegments, segments), 'Paused target changed');
    assert.equal(evidence.taskStatus?.state, 'room_cleaning_paused', 'Device task pause is absent');
    return { checkedAt: now.toISOString(), scopeId: scope.id, operationId: claim.operationId,
      rooms: rooms.map((room) => room.slug), segments,
      outcome: 'paused', observedAt, taskStatusUpdatedAt: evidence.taskStatus.sourceUpdatedAt };
  }
  const resultCharging = data.observation!.chargingStatus;
  assert.equal(data.outcome, 'docked');
  assert(resultCharging && ['charging', 'charging_completed'].includes(resultCharging.value) &&
    Date.parse(resultCharging.sourceUpdatedAt) >= Date.parse(claim.claimedAt),
  'Dock charging signal predates dispatch claim');
  assert.equal(evidence.status.state, 'docked', 'Robot is not docked');
  assert.equal(evidence.status.activeSegments, null, 'Docked robot still has active segments');
  assert(evidence.chargingStatus && ['charging', 'charging_completed'].includes(evidence.chargingStatus.value) &&
    recent(evidence.chargingStatus, now, 600_000) &&
    Date.parse(evidence.chargingStatus.sourceUpdatedAt) >= Date.parse(resultCharging.sourceUpdatedAt),
  'Live charging evidence is absent or older than the verified result');
  return { checkedAt: now.toISOString(), scopeId: scope.id, operationId: claim.operationId,
    outcome: 'docked', observedAt, chargingStatus: evidence.chargingStatus!.value,
    chargingUpdatedAt: evidence.chargingStatus.sourceUpdatedAt };
}

export async function runControlCanary(capability: Control, mode: string | undefined, scriptName: string,
  { expectedRoom = 'guest_bathroom', label = 'fc1' }: Pick<ControlOptions, 'expectedRoom'> & { label?: string } = {}) {
  assert(['pause', 'dock'].includes(capability), 'FC1 control capability is invalid');
  assert(['idle', 'preflight', 'after'].includes(mode ?? ''), `Usage: ${scriptName} idle|preflight|after`);
  const registry = loadRegistry(JSON.parse(readFileSync(REGISTRY_URL, 'utf8')));
  const scope = scopeFor(registry, capability, new Date(), mode !== 'after', expectedRoom);
  const { lookup, close } = records();
  try {
    const claim = lookup(`under-test:${scope.id}`);
    const device = lookup('device:jessica-vacuum');
    const segments = scopeSegments(registry, scope).map((room) => room.segmentId);
    const evidence = await readCanaryDevice({ segments, control: capability, ...(segments.length > 1 ? { pauseSets: [segments] } : {}) });
    const result = mode === 'idle' ?
      await checkIdle({ registry, claim, device, evidence, capability, expectedRoom }) :
      mode === 'preflight' ? await checkPreflight({ registry, claim, device, evidence, capability, expectedRoom }) :
        checkOutcome({ registry, claim, device,
          history: claim ? lookup(`request:${claim.requestKey}`) : null, evidence, capability, expectedRoom });
    return { check: `${label}-${capability}-${mode}`, status: 'PASS', ...result };
  } finally {
    close();
  }
}

export async function runControlCanaryCli(capability: Control, mode: string | undefined, scriptName: string, options: Pick<ControlOptions, "expectedRoom"> & { label?: string } = {}) {
  try {
    console.log(JSON.stringify(await runControlCanary(capability, mode, scriptName, options)));
  } catch (error) {
    console.error(JSON.stringify({ check: `${options.label ?? 'fc1'}-${capability}-canary`, status: 'FAIL',
      reason: error instanceof Error ? error.message : 'Unknown error' }));
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [kind, mode, ...rooms] = process.argv.slice(2);
  if (kind === 'dock' || kind === 'pause') {
    const expectedRoom = rooms.length === 1 ? rooms[0]! : rooms;
    await runControlCanaryCli(kind, mode, 'check-fc1-pause-canary.js', rooms.length ? { expectedRoom } : {});
  } else {
    await runControlCanaryCli('pause', kind, 'check-fc1-pause-canary.js');
  }
}
