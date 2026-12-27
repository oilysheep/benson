import { isDeepStrictEqual } from 'node:util';
import { DomainError, deny } from './errors.js';
import { assertFreshMap, type Registry } from './registry.js';
import { stationState, type ExecutePlan, type Settings } from './schemas.js';
import type { Observation } from './results.js';
import type { Active } from './operation-state.js';
import type { DeviceSnapshot, DeviceStep } from './ports.js';

// Options hidden by b24 at launch that still have independent grouped samples.
export const sampledLocks = ['intensiveCarpet','carpetsFirst','cleangenius','extensionFrequency'] as const;
export const CLEAN_START_WINDOW_MS = 240_000;
export const READBACK_MS = 2_000;
export const SETTING_READS = Math.ceil(15_000 / READBACK_MS);
export const waitForReadback = (ms:number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type FreshObservation = Observation & { sourceUpdatedAt: string };
export type Verdict = { kind: 'pending' | 'mismatch'; observation?: FreshObservation } |
  { kind: 'verified'; observation: FreshObservation; outcome: 'started' | 'paused' | 'docked' | 'stopped' | null;
    taskStatus: NonNullable<DeviceSnapshot['taskStatus']> | null; taskDevice: DeviceSnapshot['taskDevice'];
    settings: Settings; settingSources: DeviceSnapshot['settingSources'] };
const time = (value: string | null | undefined): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
export const freshRead = (value: string | undefined, now: Date, age = 90_000): value is string => time(value) &&
  Date.parse(value) <= now.getTime() && now.getTime() - Date.parse(value) <= age;
function freshSignal(value: { observedAt: string; sourceUpdatedAt: string } | null | undefined, now: Date, age = 30_000): boolean {
  return value !== null && value !== undefined && time(value.sourceUpdatedAt) && time(value.observedAt) &&
    Date.parse(value.sourceUpdatedAt) <= Date.parse(value.observedAt) && freshRead(value.observedAt, now, 60_000) && freshRead(value.sourceUpdatedAt, now, age);
}
export function observation(evidence: DeviceSnapshot, now: Date): FreshObservation {
  const status = evidence.status;
  if (!time(status.sourceUpdatedAt) || !freshRead(status.observedAt, now, 60_000) ||
    Date.parse(status.sourceUpdatedAt) > Date.parse(status.observedAt) || !status.state ||
    status.activeSegments !== null && !status.activeSegments.every(id => Number.isSafeInteger(id) && id > 0) ||
    status.currentSegment !== null && (!Number.isSafeInteger(status.currentSegment) || status.currentSegment < 1)) {
    deny('STATE_UNVERIFIED', 'precondition', 'Fresh vacuum state is unavailable');
  }
  return { observedAt: status.observedAt, sourceUpdatedAt: status.sourceUpdatedAt, state: status.state,
    activeSegments: status.activeSegments, currentSegment: status.currentSegment, ...(status.station ? {station:status.station} : {}) };
}
const sameIds = (a: readonly number[], b: readonly number[]) => a.length === b.length &&
  [...a].sort((x, y) => x - y).join(',') === [...b].sort((x, y) => x - y).join(',');
function homeGeometryMatches(plan: ExecutePlan, evidence: DeviceSnapshot, now: Date, registry: Registry): boolean {
  const g = evidence.homeGeometry;
  return !!g && g.sha256 === plan.homeGeometrySha256 && g.mapId === registry.mapBinding.mapId &&
    freshRead(g.deviceMapListReadAt, now) && time(g.savedMapLoadedAt) && Date.parse(g.savedMapLoadedAt) <= now.getTime() &&
    sameIds(g.visibleSegmentIds, registry.rooms.filter(room => room.enabled).map(room => room.segmentId)) &&
    sameIds(g.hiddenSegmentIds, [3,9,15,17]) && registry.rooms.filter(room => !room.enabled).every(room => g.hiddenSegmentIds.includes(room.segmentId)) &&
    g.noGoCount === 1 && g.noMopCount === 0 && g.virtualWallCount === 5;
}
export function requireHomeBefore(plan: ExecutePlan, evidence: DeviceSnapshot, now: Date, registry: Registry): void {
  if (!homeGeometryMatches(plan, evidence, now, registry)) deny('MAP_CHANGED', 'precondition', 'Reviewed home geometry or exclusions are unavailable');
  if (evidence.taskDevice?.value !== 0 || !freshRead(evidence.taskDevice.sourceReadAt, now) || evidence.taskStatus?.state !== 'completed' ||
    !['idle', 'docked'].includes(evidence.status.state) || evidence.status.activeSegments !== null && evidence.status.activeSegments.length !== 0) {
    deny('STATE_UNVERIFIED', 'precondition', 'A fresh idle home-task baseline is unavailable');
  }
}
function idleRoomTask(evidence:DeviceSnapshot, now:Date) {
  const task = evidence.taskDevice, updated = evidence.status.sourceUpdatedAt;
  return task?.value === 0 && freshRead(task.sourceReadAt,now) && time(updated) &&
    Date.parse(task.sourceReadAt) <= Date.parse(updated);
}
export function preconditions(plan: ExecutePlan, evidence: DeviceSnapshot, now: Date, registry: Registry): Active['before'] {
  const before = observation(evidence, now);
  let progress: Active['before']['progress'] = null;
  if (['unavailable', 'unknown'].includes(before.state) || evidence.error) deny('STATE_UNVERIFIED', 'precondition', 'Vacuum state or error is not suitable for control');
  if ((plan.profile || plan.settings) && !freshRead(evidence.settingsReadAt, now))
    deny('SETTING_UNVERIFIED', 'precondition', 'Independent device settings are unavailable');
  switch (plan.operation) {
    case 'station': {
      const action = plan.stationAction, sample = before.station;
      if (!action || !sample || sample.action !== action || !freshRead(sample.sourceReadAt,now,60_000) ||
          Date.parse(sample.sourceReadAt)>Date.parse(before.sourceUpdatedAt) ||
          sample.state !== (action==='clean_tray' ? 'away' : action==='stop_drying' ? 'drying' : 'idle'))
        deny('STATE_UNVERIFIED','precondition','Station preconditions unavailable or already active');
      break;
    }
    case 'clean': {
      if (plan.targetKind === 'home') requireHomeBefore(plan, evidence, now, registry);
      const idle = before.activeSegments?.length === 0 || plan.roomTaskSignal && before.activeSegments === null &&
        evidence.taskStatus?.state === 'completed' && time(evidence.taskStatus.sourceUpdatedAt) && Date.parse(evidence.taskStatus.sourceUpdatedAt) <= Date.parse(before.observedAt);
      if (!['idle', 'docked'].includes(before.state) || plan.targetKind !== 'home' && !idle || plan.roomTaskSignal && evidence.taskStatus?.state !== 'completed') deny('CONFLICT_ACTIVE_TASK', 'precondition', 'Vacuum already has an active task');
      if (plan.roomTaskSignal && !idleRoomTask(evidence,now))
        deny('STATE_UNVERIFIED','precondition','A fresh idle device task is required for a room launch');
      break;
    }
    case 'resume': deny('VERIFICATION_UNAVAILABLE', 'precondition', 'Reliable task correlation or stop verification is unavailable');
    case 'stop': case 'pause': case 'dock': {
      const task = evidence.taskStatus, home = !!plan.homeGeometrySha256;
      if (plan.operation === 'stop' && !plan.controlOf) deny('VERIFICATION_UNAVAILABLE','precondition','Owned cleaning required');
      if (plan.controlOf) {
        const d = evidence.taskDevice, expected = home ? (plan.fromPause ? 6 : 1) : (plan.fromPause ? 8 : 3);
        if (!d || d.value !== expected || !freshRead(d.sourceReadAt, now) || Date.parse(d.sourceReadAt) > Date.parse(before.sourceUpdatedAt) ||
            (home ? !homeGeometryMatches(plan,evidence,now,registry) || !!before.activeSegments?.length :
              !before.activeSegments || !sameIds(before.activeSegments, plan.rooms.map(r=>r.segmentId))))
          deny('STATE_UNVERIFIED','precondition','No matching current device task');
      }
      for (const name of ['area', 'time'] as const) {
        const signal = name === 'area' ? evidence.currentArea : evidence.currentTime;
        // Dreame increments cleaning time in whole minutes. Allow one tick plus
        // the usual 30 s only when the matching device task is itself fresh.
        const maxAge = plan.operation === 'stop' && name === 'time' && freshRead(evidence.taskDevice?.sourceReadAt, now, 30_000)
          ? 90_000 : 30_000;
        if (signal && task && freshSignal(signal, now, maxAge) && signal.value > 0 && Date.parse(signal.sourceUpdatedAt) > Date.parse(task.sourceUpdatedAt)) {
          progress = { name, ...signal }; break;
        }
      }
      if (before.state !== (plan.fromPause ? 'paused' : 'cleaning') || !home && (!before.activeSegments || !sameIds(before.activeSegments, plan.rooms.map(room => room.segmentId))) ||
        !task || !home && task.state !== (plan.fromPause ? 'room_cleaning_paused' : 'room_cleaning') ||
        (!plan.controlOf && !freshSignal(task, now, 600_000)) || !plan.fromPause && !progress) deny('STATE_UNVERIFIED', 'precondition', 'Fresh active room cleaning is not proved');
      if (plan.operation === 'dock' && (!freshSignal(evidence.chargingStatus, now, 600_000) || evidence.chargingStatus?.value !== 'not_charging')) deny('STATE_UNVERIFIED', 'precondition', 'Robot is not independently proved away from the charger');
      break;
    }
  }
  for (const name of ['suction', 'mode', 'wetness'] as const) {
    const value = plan.settings?.[name];
    if (value === undefined) continue;
    const source = evidence.settingSources?.[name];
    if (!source || !time(source.sourceUpdatedAt) || !freshRead(source.observedAt, now, 60_000) ||
      Date.parse(source.sourceUpdatedAt) > Date.parse(source.observedAt) || evidence.settings?.[name] === undefined) deny('SETTING_UNVERIFIED', 'precondition', 'Fresh setting read-back is unavailable');
    if (evidence.settings?.[name] === value && (name !== 'suction' || plan.underTestId)) deny('SETTING_UNCHANGED', 'precondition', 'Requested setting already has this value');
    if (name === 'suction' && evidence.deviceSuction !== evidence.settings?.suction) deny('SETTING_UNVERIFIED', 'precondition', 'Device and selector suction disagree');
  }
  return { ...before, taskId: evidence.taskId ?? null, taskScope: evidence.taskScope ?? null,
    taskStatus: plan.roomTaskSignal ? evidence.taskStatus ?? null : null, progress,
    chargingStatus: plan.operation === 'dock' ? evidence.chargingStatus ?? null : null,
    settings: evidence.settings ?? {}, settingSources: evidence.settingSources ?? null,
    ...(plan.operation === 'clean' || plan.controlOf ? { taskDevice: evidence.taskDevice ?? null, homeGeometry: evidence.homeGeometry ?? null } : {}) };
}
export function changedFields(profile: NonNullable<ExecutePlan['profile']>) {
  const writes = profile.fields.filter(f => !isDeepStrictEqual(f.value, f.previous));
  // A global mode write can reset the route. Order only the effects, keeping
  // stored field positions and their revision witnesses stable.
  const mode = writes.findIndex(f => f.key === 'mode' && f.segment === null);
  const route = writes.findIndex(f => f.key === 'route');
  if (route >= 0 && mode > route) writes.splice(route, 0, ...writes.splice(mode, 1));
  return writes;
}
function disabledInterval(field:NonNullable<ExecutePlan['profile']>['fields'][number], live:DeviceSnapshot['profile']) {
  return (field.key === 'area' || field.key === 'time') && field.previous === field.value &&
    live?.preferences.wash?.by === 'room' && live.fields.some(f => f.key === 'frequency' && f.previous === 'by_room');
}
// Compare the complete set of requested values across each write, including
// no-ops. Re-reads expose the current state in "previous".
export function profileMatches(profile: ExecutePlan['profile'], live: DeviceSnapshot['profile'], applied: number, restored?: ReadonlySet<number>) {
  if (!profile) return !live;
  if (!live || !isDeepStrictEqual(live.preferences, profile.preferences) ||
      !isDeepStrictEqual(live.repeats, profile.repeats) || live.fields.length !== profile.fields.length) return false;
  const written = changedFields(profile).slice(0, applied);
  return profile.fields.every((field, index) => {
    const actual = live.fields[index];
    const done = written.includes(field) && !restored?.has(index);
    return actual && actual.key === field.key && actual.segment === field.segment &&
      isDeepStrictEqual(actual.value, field.value) &&
      isDeepStrictEqual(actual.previous, disabledInterval(field,live) ? 0 : done ? field.value : field.previous);
  });
}
export function stepsFor(active: Active): DeviceStep[] {
  const { plan } = active;
  const steps: DeviceStep[] = [];
  if (plan.profile) for (const { key, segment, value } of changedFields(plan.profile))
    steps.push({ kind: 'setting', name: 'profile', value: { key, segment, value } });
  if (plan.settings?.suction !== undefined && !active.suctionAlreadySet) steps.push({ kind: 'setting', name: 'suction', value: plan.settings.suction });
  if (plan.settings?.mode !== undefined) steps.push({ kind: 'setting', name: 'mode', value: plan.settings.mode });
  if (plan.settings?.wetness !== undefined) steps.push({ kind: 'setting', name: 'wetness', value: plan.settings.wetness });
  steps.push({ kind: 'command', operation: plan.operation, targetKind: plan.targetKind, ...(plan.stationAction ? {stationAction:plan.stationAction} : {}), segments: plan.rooms.map(room => room.segmentId), workflowId: null,
    ...(plan.profile?.repeats ? { repeats: plan.profile.repeats } : {}) });
  return steps;
}
// Sequence shares the vacuum clock. At launch only an observed Dreame lock
// can replace a selector revision without a setting write.
function profileRevisionsMatch(active: Active, evidence: DeviceSnapshot, step?: DeviceStep) {
  return !active.plan.profile || active.plan.profile.fields.every((field, index) => {
    if (field.key === 'sequence' || disabledInterval(field,evidence.profile) || step?.kind === 'setting' && step.name === 'profile' &&
        step.value.key === field.key && step.value.segment === field.segment) return true;
    const revision = active.stepIndex ? active.before.profileUpdatedAt?.[index] : field.updatedAt;
    const live = evidence.profile?.fields[index]?.updatedAt;
    if (!time(revision) || !time(live)) return false;
    if (step?.kind === 'command' && (field.key === 'route' || field.key === 'frequency' ||
        sampledLocks.some(key => key === field.key) ||
        field.key === 'mode' && (field.segment !== null || field.value === 'mopping_after_sweeping') ||
        field.key === 'repeats' && field.segment !== null) &&
        evidence.lockedProfileSelectors?.some(lock => lock.key === field.key && lock.segment === field.segment))
      return evidence.status.state === 'cleaning' && time(active.dispatchStartedAt) && Date.parse(live) >= Date.parse(active.dispatchStartedAt);
    return live === revision;
  });
}
export function baselineMatches(active: Active, evidence: DeviceSnapshot, now:Date): boolean {
  const before = active.before, status = evidence.status;
  const progress = before.progress?.name === 'area' ? evidence.currentArea : evidence.currentTime;
  return (!(active.plan.profile || active.plan.settings) || freshRead(evidence.settingsReadAt, now)) &&
    profileMatches(active.plan.profile, evidence.profile, active.stepIndex) && profileRevisionsMatch(active, evidence) &&
    isDeepStrictEqual(status.station,before.station) &&
    status.state === before.state && status.sourceUpdatedAt === before.sourceUpdatedAt && !evidence.error &&
    (evidence.taskId ?? null) === before.taskId && JSON.stringify(status.activeSegments) === JSON.stringify(before.activeSegments) && status.currentSegment === before.currentSegment &&
    (active.plan.settings?.suction === undefined || evidence.deviceSuction === before.settings.suction) &&
    (['suction', 'mode', 'wetness'] as const).every(name => active.plan.settings?.[name] === undefined ||
      evidence.settings?.[name] === before.settings[name] && evidence.settingSources?.[name]?.sourceUpdatedAt === before.settingSources?.[name]?.sourceUpdatedAt) &&
    (!active.plan.roomTaskSignal || evidence.taskStatus?.state === before.taskStatus?.state && evidence.taskStatus?.sourceUpdatedAt === before.taskStatus?.sourceUpdatedAt) &&
    (active.plan.operation !== 'clean' || !active.plan.roomTaskSignal || idleRoomTask(evidence,now) &&
      before.taskDevice?.value === 0 && evidence.taskDevice?.sourceReadAt === before.taskDevice.sourceReadAt) &&
    (active.plan.fromPause || !['pause', 'dock','stop'].includes(active.plan.operation) || progress?.value === before.progress?.value && progress?.sourceUpdatedAt === before.progress?.sourceUpdatedAt) &&
    (active.plan.operation !== 'dock' || evidence.chargingStatus?.value === before.chargingStatus?.value && evidence.chargingStatus?.sourceUpdatedAt === before.chargingStatus?.sourceUpdatedAt);
}
export function verifyStep(active: Active, step: DeviceStep, evidence: DeviceSnapshot, now: Date, registry: Registry,
  purpose: 'live' | 'restored-cycle' = 'live'): Verdict {
  let after: FreshObservation;
  try { after = observation(evidence, now); } catch (error) { if (error instanceof DomainError) return { kind: 'pending' }; throw error; }
  const pending: Verdict = { kind: 'pending', observation: after };
  const verified = (outcome: Extract<Verdict, { kind: 'verified' }>['outcome'], observed = after): Verdict => ({ kind: 'verified', observation: observed,
    outcome, taskStatus: evidence.taskStatus ?? null, taskDevice:evidence.taskDevice,
    settings: evidence.settings ?? {}, settingSources: evidence.settingSources ?? null });
  const dispatchedAt = active.dispatchStartedAt;
  if (!time(dispatchedAt)) return pending;
  if (purpose === 'live' && (active.plan.profile || active.plan.settings) &&
      (!freshRead(evidence.settingsReadAt, now) || Date.parse(evidence.settingsReadAt) <= Date.parse(dispatchedAt))) return pending;
  if (active.plan.profile || active.plan.operation === 'clean' && active.plan.rooms.length > 1) {
    try { assertFreshMap(registry, evidence.map, now); } catch { return { kind: 'mismatch', observation: after }; }
  }
  if (active.plan.profile) {
    if (evidence.error || !evidence.profile) return pending;
    // A changed revision outside the current write cannot be recovered by waiting for the requested value.
    if (purpose === 'live' && !profileRevisionsMatch(active, evidence, step)) return { kind: 'mismatch', observation: after };
    if (!profileMatches(active.plan.profile, evidence.profile, active.stepIndex + (step.kind === 'setting' ? 1 : 0))) return pending;
    // A stopped cycle independently proves restoration and keeps its original failure.
    if (purpose === 'live') after.profileUpdatedAt = evidence.profile.fields.map(field => field.updatedAt);
  }
  if (step.kind === 'setting') {
    if (step.name === 'profile') {
      const prior = active.plan.profile && changedFields(active.plan.profile)[active.stepIndex];
      const live = evidence.profile?.fields.find(f => f.key === step.value.key && f.segment === step.value.segment);
      if (!prior || !live || !['idle','docked'].includes(after.state) || evidence.taskStatus?.state !== 'completed' ||
          after.activeSegments?.length || !time(live.updatedAt) || Date.parse(live.updatedAt) <= Date.parse(prior.updatedAt) ||
          Date.parse(live.updatedAt) < Date.parse(dispatchedAt) || Date.parse(live.updatedAt) > now.getTime()) return pending;
      return verified(null);
    }
    const b = active.before.settingSources?.[step.name], a = evidence.settingSources?.[step.name];
    if (!b || !a || !time(b.sourceUpdatedAt) || !time(a.sourceUpdatedAt) || !freshRead(a.observedAt, now, 60_000) ||
      Date.parse(a.sourceUpdatedAt) <= Date.parse(b.sourceUpdatedAt) || Date.parse(a.sourceUpdatedAt) < Date.parse(dispatchedAt) ||
      Date.parse(a.sourceUpdatedAt) > Date.parse(a.observedAt)) return pending;
    if (step.name === 'suction' && evidence.deviceSuction !== step.value) return pending;
    return evidence.settings?.[step.name] === step.value ? verified(null) : { kind: 'mismatch', observation: after };
  }
  if (!time(active.before.sourceUpdatedAt) || Date.parse(after.sourceUpdatedAt) <= Date.parse(active.before.sourceUpdatedAt)) return pending;
  if (step.operation === 'station') {
    const sample = after.station, action = active.plan.stationAction;
    try { assertFreshMap(registry,evidence.map,now); } catch { return {kind:'mismatch',observation:after}; }
    if (!action || action!==step.stationAction || evidence.error || after.activeSegments?.length) return {kind:'mismatch',observation:after};
    if (!sample || sample.action!==action || !freshRead(sample.sourceReadAt,now,60_000) ||
        Date.parse(sample.sourceReadAt)<=Date.parse(dispatchedAt) || Date.parse(sample.sourceReadAt)>Date.parse(after.sourceUpdatedAt)) return pending;
    if (sample.state === stationState[action]) return verified(action==='stop_drying'?'stopped':'started');
    return sample.state===active.before.station?.state ? pending : {kind:'mismatch',observation:after};
  }
  if (active.plan.controlOf) {
    const d = evidence.taskDevice, home = !!active.plan.homeGeometrySha256;
    try { assertFreshMap(registry, evidence.map, now); } catch { return { kind:'mismatch', observation:after }; }
    if (home && !homeGeometryMatches(active.plan, evidence, now, registry) || evidence.error ||
        after.activeSegments?.length && !sameIds(after.activeSegments, step.segments)) return { kind:'mismatch', observation:after };
    if (!d || !active.before.taskDevice || !freshRead(d.sourceReadAt,now) ||
        Date.parse(d.sourceReadAt) <= Math.max(Date.parse(dispatchedAt),Date.parse(active.before.taskDevice.sourceReadAt)) ||
        Date.parse(d.sourceReadAt) > Date.parse(after.sourceUpdatedAt)) return pending;
    after.deviceTask = d;
    if (step.operation === 'pause') {
      if (d.value !== (home ? 6 : 8) || after.state !== 'paused') return pending;
      if (home) return verified('paused');
    } else if (d.value !== 0 || after.activeSegments?.length || evidence.taskStatus?.state !== 'completed') return pending;
    else if (step.operation === 'stop') return ['idle','stopped'].includes(after.state) ? verified('stopped') : pending;
  }
  switch (step.operation) {
    case 'clean': {
      if (after.state !== 'cleaning' || evidence.error) return pending;
      if (step.targetKind === 'home') {
        const g = evidence.homeGeometry, d = evidence.taskDevice;
        if (g?.sha256 !== active.plan.homeGeometrySha256 || after.activeSegments && after.activeSegments.length > 0) return { kind: 'mismatch', observation: after };
        try { assertFreshMap(registry, evidence.map, now); } catch { return { kind: 'mismatch', observation: after }; }
        if (!g || !d || !homeGeometryMatches(active.plan, evidence, now, registry) || Date.parse(g.deviceMapListReadAt) < Date.parse(dispatchedAt) ||
          !freshRead(d.sourceReadAt, now) || !active.before.taskDevice || Date.parse(d.sourceReadAt) <= Date.parse(active.before.taskDevice.sourceReadAt) ||
          Date.parse(d.sourceReadAt) <= Date.parse(dispatchedAt) || Date.parse(d.sourceReadAt) > Date.parse(after.sourceUpdatedAt)) return pending;
        return d.value === 1 ? verified('started', { ...after, homeTask: { value: 1, sourceReadAt: d.sourceReadAt, geometrySha256: g.sha256, mapListReadAt: g.deviceMapListReadAt } }) :
          d.value === 0 ? pending : { kind: 'mismatch', observation: after };
      }
      const task = evidence.taskStatus;
      if (active.plan.roomTaskSignal ? !task || task.state !== 'room_cleaning' || !time(task.sourceUpdatedAt) ||
        !active.before.taskStatus || Date.parse(task.sourceUpdatedAt) <= Date.parse(active.before.taskStatus.sourceUpdatedAt) || Date.parse(task.sourceUpdatedAt) < Date.parse(dispatchedAt) :
        !evidence.taskId || evidence.taskId === active.before.taskId) return pending;
      if (!after.activeSegments || active.plan.settings?.suction && (evidence.deviceSuction !== active.plan.settings.suction || evidence.settings?.suction !== active.plan.settings.suction)) return pending;
      if (!sameIds(after.activeSegments, step.segments)) return { kind: 'mismatch', observation: after };
      // Dreame can set both the room sensor and segment cache before the
      // device responds. A live launch requires a new device TASK_STATUS read.
      if (active.plan.roomTaskSignal && purpose === 'live') {
        const d = evidence.taskDevice, prior = active.before.taskDevice;
        if (!d || prior?.value !== 0 || !time(prior.sourceReadAt) || !freshRead(d.sourceReadAt,now) ||
            Date.parse(d.sourceReadAt) <= Math.max(Date.parse(dispatchedAt),Date.parse(prior.sourceReadAt)) ||
            Date.parse(d.sourceReadAt) > Date.parse(after.sourceUpdatedAt)) return pending;
        if (d.value !== 3) return d.value === 0 ? pending : {kind:'mismatch',observation:after};
        after.deviceTask = d;
      }
      return verified('started', active.plan.roomTaskSignal && task ? { ...after, taskStatus: { state: task.state, sourceUpdatedAt: task.sourceUpdatedAt } } : after);
    }
    case 'pause': {
      const task = evidence.taskStatus;
      return after.state === 'paused' && task?.state === 'room_cleaning_paused' && freshSignal(task, now, 60_000) && active.before.taskStatus &&
        Date.parse(task.sourceUpdatedAt) > Date.parse(active.before.taskStatus.sourceUpdatedAt) && Date.parse(task.sourceUpdatedAt) >= Date.parse(dispatchedAt) &&
        JSON.stringify(after.activeSegments) === JSON.stringify(active.before.activeSegments) ? verified('paused', { ...after, taskStatus: { state: task.state, sourceUpdatedAt: task.sourceUpdatedAt } }) : pending;
    }
    case 'dock': {
      const c = evidence.chargingStatus;
      return after.state === 'docked' && c && (c.value === 'charging' || c.value === 'charging_completed') && freshSignal(c, now, 60_000) && active.before.chargingStatus &&
        Date.parse(c.sourceUpdatedAt) > Date.parse(active.before.chargingStatus.sourceUpdatedAt) && Date.parse(c.sourceUpdatedAt) >= Date.parse(dispatchedAt) ?
        verified('docked', { ...after, chargingStatus: { value: c.value, sourceUpdatedAt: c.sourceUpdatedAt } }) : pending;
    }
    case 'resume': case 'stop': return pending;
  }
}
