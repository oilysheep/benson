import { changedFields, CLEAN_START_WINDOW_MS, observation, profileMatches, stepsFor, verifyStep } from './verification.js';
import { assertFreshMap, type Registry } from './registry.js';
import Type, { type Static } from 'typebox';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { DomainNotificationSchema } from '../../../integrations/openclaw/benson-routing/core/contracts.js';
import { JessicaCompletionProofSchema, completionIdentityValid, historyStartMatches, JessicaCompletionReadinessSchema, type JessicaCompletionReadiness, completionReadinessCurrent, stoppedRoomEnd, FaultConditionSchema, waterWarning } from './ha-read.js';
import { assertInvocationCurrent, type InvocationAuthority } from '../../../integrations/openclaw/benson-routing/core/invocation.js';
import { assertion } from '../../../integrations/openclaw/benson-routing/core/value.js';
import { object, nullable, decode, plain } from '../../../integrations/openclaw/benson-routing/core/value.js';
import { ConversationBindingSchema, ConversationCutoffSchema, IngressOriginSchema, ingressInputId } from '../../../integrations/openclaw/benson-routing/core/conversation-context.js';
import { PlanSchema, Nonempty, SettingsSchema } from './schemas.js';
import { ActionDataSchema, ObservationSchema, ResultSchema, validateResult, type Result } from './results.js';
import { DeviceSnapshotSchema, TaskSignalSchema, ChargingSignalSchema, NumericSignalSchema, SettingSourcesSchema,
  TaskDeviceSchema, HomeGeometrySchema, type AtomicKeyedState } from './ports.js';

const Counter = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const IdentityFields = { requestKey: Nonempty, operationId: Nonempty, requestEpoch: Nonempty, requesterId: Nonempty };
export const OwnerSchema = object({ ...IdentityFields, generation: Counter });
export type Owner = Static<typeof OwnerSchema>;
export const BeforeSchema = object({ ...ObservationSchema.properties, taskId: nullable(Nonempty), taskScope: nullable(Nonempty),
  taskStatus: nullable(TaskSignalSchema), progress: Type.Optional(nullable(object({ ...NumericSignalSchema.properties, name: Type.Enum(['area', 'time']) }))),
  chargingStatus: Type.Optional(nullable(ChargingSignalSchema)), settings: SettingsSchema, settingSources: nullable(SettingSourcesSchema),
  taskDevice: Type.Optional(nullable(TaskDeviceSchema)), homeGeometry: Type.Optional(nullable(HomeGeometrySchema)) });
export const IntentSchema = object({ version: Type.Literal('1'), ...IdentityFields,
  requestHash: Nonempty, planHash: Nonempty, plan: PlanSchema,
  phase: Type.Enum(['prepared', 'dispatching', 'verifying', 'uncertain', 'terminal']), stepIndex: Counter,
  before: BeforeSchema, suctionAlreadySet: Type.Boolean(), appliedSettings: SettingsSchema,
  lastObservation: nullable(ObservationSchema), createdAt: Nonempty,
  dispatch: Type.Optional(Type.Enum(['accepted', 'unknown'])), dispatchStartedAt: Type.Optional(Nonempty), result: Type.Optional(ResultSchema) });
export type Intent = Static<typeof IntentSchema>;
export const ActiveSchema = object({ ...IntentSchema.properties, resourceGeneration: Counter, revision: Counter });
export type Active = Static<typeof ActiveSchema>;
const InFlightSchema = object({ requestKey: Nonempty, operationId: Nonempty, generation: Counter, stepIndex: Counter });
const ResourceSchema = object({ generation: Counter, owner: nullable(OwnerSchema), inFlight: nullable(InFlightSchema), uncertain: Type.Boolean() });
// Host-proven original input/return route, never a model-supplied execution or
// delivery grant. Response Controller must independently authorize any response.
const CutoffOriginSchema = object({ binding: ConversationBindingSchema, cutoff: ConversationCutoffSchema });
export const OperationOriginSchema = Type.Union([CutoffOriginSchema, IngressOriginSchema]);
export type OperationOrigin = Static<typeof OperationOriginSchema>;
export function operationInputId(origin: OperationOrigin): string {
  if (!('cutoff' in origin) && ingressInputId(origin.binding, origin.messageId) !== origin.inputId)
    throw new Error('Jessica ingress identity invalid');
  return 'cutoff' in origin ? origin.cutoff.entryId : origin.inputId;
}
const CorrelationV1Schema = object({ version: Type.Literal('1'), origin: CutoffOriginSchema, owner: OwnerSchema,
  requestHash: Nonempty, planHash: Nonempty, plan: PlanSchema, createdAt: Nonempty });
const CorrelationV2Schema = object({ ...CorrelationV1Schema.properties, version: Type.Literal('2'), origin: IngressOriginSchema });
const CorrelationSchema = Type.Union([CorrelationV1Schema, CorrelationV2Schema]);
export type OperationCorrelation = Static<typeof CorrelationSchema>;
const DeviceV2Schema = object({ version: Type.Literal('2'), active: nullable(ActiveSchema), resource: ResourceSchema });
const DeviceV3Schema = object({ version: Type.Literal('3'), active: nullable(ActiveSchema), resource: ResourceSchema,
  correlation: nullable(CorrelationV1Schema) });
const CompletionClaimSchema = object({ evidenceRef: Nonempty, observedAt: Nonempty, sourceRef: Nonempty });
export type CompletionClaim = Static<typeof CompletionClaimSchema>;
// v4 only records preparation custody. It never releases physical ownership.
const DeviceV4Schema = object({ ...DeviceV3Schema.properties, version: Type.Literal('4'),
  completion: nullable(CompletionClaimSchema) });
// Old readers reject v5 rather than silently interpreting ingress as a cutoff.
const DeviceV5Schema = object({ ...DeviceV4Schema.properties, version: Type.Literal('5'), correlation: nullable(CorrelationSchema) });
export const DURABLE_COMPLETION_CONTRACT = 'openclaw.2026.10.10.durable-message-v1';
export const LIVE_NOTIFICATION_CONTRACT = 'openclaw.2026.10.10.live-text-v1';
export interface DeliverySummary {
  count:number; observedAt:string;
  kind:'fault'|'pause'|'unverified'|'failed'|'interrupted'|'completed'|'station';
}
export type DeliveryStatus = 'confirmed' | 'unknown' | 'suppressed';
export const NotificationGrantSchema = object({ version: Type.Literal('1'), notification: DomainNotificationSchema,
  preparation: Type.Union([
    object({ contract: Type.Literal('openclaw.2026.10.10.notification-v1'),
      replyHookChanged: Type.Boolean(), messageHookChanged: Type.Boolean() }),
    object({ contract: Type.Literal('openclaw.2026.10.10.public-durable-trial-v1') }),
    object({ contract: Type.Literal(DURABLE_COMPLETION_CONTRACT) }),
    object({ contract: Type.Literal(LIVE_NOTIFICATION_CONTRACT), historySha256:nullable(Type.String({pattern:'^[0-9a-f]{64}$'})) }),
  ]),
  proof: JessicaCompletionProofSchema,
  authority: object({ ref: Nonempty, revision: Nonempty, subject: Nonempty }), grantedAt: Nonempty });
export type NotificationGrant = Static<typeof NotificationGrantSchema>;
const OwnedCompletionSchema = object({ correlation: CorrelationSchema, completion: CompletionClaimSchema,
  notification: NotificationGrantSchema });
// v8 is a terminal observation with an immutable notification grant and the
// original owner still in custody. Readers without v8 support must refuse it.
const DeviceV8Schema = object({ ...DeviceV2Schema.properties, ...OwnedCompletionSchema.properties, version: Type.Literal('8'),
  restoration: Type.Optional(Type.Enum(['claimed', 'verified'])) });
// v9 keeps the physical clean owner. A new input owns only its control command.
// Older readers reject this version. Completion and control race on this same row.
const DeviceV9Schema = object({ ...DeviceV2Schema.properties, version: Type.Literal('9'),
  cleaning: CorrelationSchema, correlation: CorrelationSchema, restoration: DeviceV8Schema.properties.restoration });
const DeviceSchema = Type.Union([DeviceV2Schema, DeviceV3Schema, DeviceV4Schema, DeviceV5Schema, DeviceV8Schema, DeviceV9Schema]);
type Device = Static<typeof DeviceSchema>;
export const HistorySchema = object({ version: Type.Literal('1'), requestHash: Nonempty, planHash: Nonempty, result: ResultSchema });
type History = Static<typeof HistorySchema>;
// A confirmed send is distinct from a pending or retained native queue owner.
const SentReceiptSchema = object({ identity: Nonempty, intentId: Nonempty, messageId: Nonempty, sentAt: Counter });
const LiveDeliverySchema = Type.Union([
  object({identity:Nonempty,messageId:Nonempty,sentAt:Counter}),
  // Retain the integrity failure without copying a potentially foreign address.
  object({identity:Nonempty,conflict:Type.Literal('destination'),observedAt:Counter}),
]);
export type DeliveryEvidence = Static<typeof LiveDeliverySchema>;
const DeliveredIndexSchema = object({ version: Type.Literal('6'), operationId: Nonempty, result: ResultSchema,
  correlation: CorrelationV2Schema, ownedCompletion: OwnedCompletionSchema, nativeDelivery: SentReceiptSchema });
const IndexSchema = Type.Union([
  DeliveredIndexSchema,
  // Null is immutable uncertainty. Only stopped reconciliation can admit
  // an old queued grant here, and it can never create a receipt.
  object({ ...DeliveredIndexSchema.properties, version: Type.Literal('7'), nativeDelivery: nullable(LiveDeliverySchema) }),
  object({ version: Type.Literal('1'), operationId: Nonempty, result: ResultSchema }),
  object({ version: Type.Literal('2'), operationId: Nonempty, result: ResultSchema, correlation: CorrelationV1Schema }),
  object({ version: Type.Literal('3'), operationId: Nonempty, result: ResultSchema, correlation: CorrelationV2Schema }),
]);
const CanaryClaimSchema = object({ version: Type.Literal('1'), requestKey: Nonempty, operationId: Nonempty, claimedAt: Nonempty });
const faultRecord = {observedAt:Nonempty, active:Type.Boolean(), identity:Nonempty, receipt:nullable(SentReceiptSchema)};
const faultTransition = {seen:Type.Array(FaultConditionSchema,{uniqueItems:true}),paused:Type.Boolean()};
const FaultEpisodeSchema = Type.Union([object({version:Type.Literal('1'),...faultRecord}),
  object({version:Type.Literal('2'),...faultRecord,...faultTransition}),
  object({version:Type.Literal('3'),...faultRecord,...faultTransition,receipt:nullable(LiveDeliverySchema),
    authority:NotificationGrantSchema.properties.authority,notification:nullable(DomainNotificationSchema)})]);
type FaultEpisode = Static<typeof FaultEpisodeSchema>;
const AdvisorySchema = object({ version:Type.Literal('1'), kind:Type.Enum(['pause','unverified']), episode:Nonempty,
  observedAt:Nonempty, owner:OwnerSchema, notification:DomainNotificationSchema, authority:NotificationGrantSchema.properties.authority,
  receipt:nullable(LiveDeliverySchema) });
type Advisory = Static<typeof AdvisorySchema>;
const DisclosureSchema = object({ version:Type.Literal('1'), notification: DomainNotificationSchema,
  reported: Type.Array(Nonempty,{minItems:1,uniqueItems:true}), receipt:nullable(LiveDeliverySchema) });
const disclosureIdentity = (reported:string[]) =>
  'jessica-disclosure-' + createHash('sha256').update(JSON.stringify(reported)).digest('hex');
const FAULT_KEY = 'fault:jessica-vacuum';
export interface StateRecords {
  'fault:jessica-vacuum': FaultEpisode;
  [key: `advisory:${string}`]: Advisory;
  [key: `disclosure:${string}`]: Static<typeof DisclosureSchema>;
  [key: `fault-history:${string}`]: FaultEpisode;
  'device:jessica-vacuum': Device;
  [key: `request:${string}`]: History;
  [key: `operation:${string}`]: Static<typeof IndexSchema>;
  [key: `under-test:${string}`]: Static<typeof CanaryClaimSchema>;
}
const DEVICE_KEY = 'device:jessica-vacuum';
export const JESSICA_STATE_OPTIONS = Object.freeze({ namespace: 'jessica-operations-v1', maxEntries: 10_000, overflowPolicy: 'reject-new' });
// BEGIN explicit legacy-idle migration (maintenance only; never startup fallback).
/** Trusted maintenance owner supplies effect-time operator and independent
 * physical/Dreame/HA idle assertions. Persisted active:null is not idle proof.
 * This capability is intentionally unregistered; no runtime caller is enabled. */
export interface LegacyIdleMigrationAuthority extends InvocationAuthority {
  readonly purpose: 'jessica-legacy-idle-v1-to-v2';
  readonly namespace: 'jessica-operations-v1';
  readonly key: 'device:jessica-vacuum';
  assertIdleCurrent(): unknown;
}
export async function migrateLegacyJessicaIdle(store: AtomicKeyedState<StateRecords>, authority: LegacyIdleMigrationAuthority): Promise<void> {
  const current = () => {
    if (authority?.purpose !== 'jessica-legacy-idle-v1-to-v2' ||
      authority.namespace !== JESSICA_STATE_OPTIONS.namespace || authority.key !== DEVICE_KEY ||
      typeof authority.assertIdleCurrent !== 'function') throw new Error('Jessica migration authority invalid');
    assertInvocationCurrent(authority);
    assertion(authority.assertIdleCurrent(), 'jessica_migration_idle_must_be_current_and_synchronous');
    assertInvocationCurrent(authority);
  };
  current();
  if (typeof store.compareAndSetAuthorized !== 'function') throw new Error('Jessica migration commit guard unavailable');
  const observed = await store.observe(DEVICE_KEY);
  current();
  decode(object({ version: Type.Literal('1'), active: Type.Null() }), observed.value, 'jessica_legacy_idle_invalid');
  // Exactly one native CAS. Conflict/unknown outcome requires reconciliation,
  // never replay. No operation/history row, receipt or physical effect is made.
  const result = await store.compareAndSetAuthorized(DEVICE_KEY, observed, device(undefined), current);
  if (result !== 'applied') throw new Error('Jessica migration not applied; reconcile without retry');
}
// END explicit legacy-idle migration.
export function matchesOperation(a: Active, b: Active | null): boolean {
  return b !== null && a.requestKey === b.requestKey && a.operationId === b.operationId && a.requestEpoch === b.requestEpoch &&
    a.requesterId === b.requesterId && a.resourceGeneration === b.resourceGeneration && a.requestHash === b.requestHash && a.planHash === b.planHash;
}
export const matchesSnapshot = (a: Active, b: Active | null): boolean => matchesOperation(a, b) && b !== null &&
  a.revision === b.revision && a.stepIndex === b.stepIndex && a.phase === b.phase;
function owns(value: Device, active: Active): boolean {
  const { resource } = value;
  const owner = value.version === '9' ? value.correlation.owner : resource.owner;
  return owner !== null && owner.requestKey === active.requestKey && owner.operationId === active.operationId &&
    owner.requestEpoch === active.requestEpoch && owner.requesterId === active.requesterId && resource.generation === active.resourceGeneration;
}
function sameMutation(token: Device['resource']['inFlight'], active: Active): boolean {
  return token !== null && token.requestKey === active.requestKey && token.operationId === active.operationId &&
    token.generation === active.resourceGeneration && token.stepIndex === active.stepIndex;
}
function device(raw: unknown): Device {
  if (raw === undefined) return { version: '2', active: null, resource: { generation: 0, owner: null, inFlight: null, uncertain: false } };
  const value = decode(DeviceSchema, raw, 'jessica_state_invalid');
  const { resource, active } = value;
  if ((value.version === '4' || value.version === '5') && value.completion !== null && resource.owner === null) throw new Error('Jessica completion custody invalid');
  if (value.version !== '2' && (resource.owner === null) !== (value.correlation === null)) throw new Error('Jessica correlation custody invalid');
  if (resource.owner === null ? active !== null || resource.inFlight !== null || resource.uncertain :
    resource.owner.generation !== resource.generation || resource.generation < 1 ||
    active !== null && (!owns(value, active) || active.phase === 'terminal' && !active.result) ||
    resource.inFlight !== null && (active === null || !sameMutation(resource.inFlight, active))) throw new Error('Jessica resource state is invalid');
  if (value.version !== '2' && value.correlation !== null) {
    const correlation = value.correlation;
    validateCorrelation(correlation);
    if (value.version === '9') {
      const parent = value.cleaning;
      validateCorrelation(parent);
      if (!['clean','station'].includes(parent.plan.operation) || !isDeepStrictEqual(parent.owner, resource.owner) ||
          !matchesControl(parent, correlation.plan) || correlation.owner.generation !== resource.generation ||
          correlation.owner.operationId === parent.owner.operationId || correlation.owner.requestKey === parent.owner.requestKey)
        throw new Error('Jessica control owner invalid');
    } else if (correlation.plan.operation !== 'clean' && !(correlation.plan.operation === 'station' && !correlation.plan.controlOf && (value.version === '5' || value.version === '8')) ||
        !isDeepStrictEqual(correlation.owner, resource.owner))
      throw new Error('Jessica operation owner invalid');
    if (active !== null &&
      (active.requestHash !== correlation.requestHash || active.planHash !== correlation.planHash ||
        active.createdAt !== correlation.createdAt || !isDeepStrictEqual(active.plan, correlation.plan))) {
      throw new Error('Jessica operation correlation changed');
    }
  }
  if (value.version === '8' && (!resource.owner || value.correlation.version !== '2')) throw new Error('Jessica retained completion custody invalid');
  if (value.version === '8') {
    const { correlation, completion, notification: grant } = value;
    const roomEnd = grant.proof.identity.kind === 'verified-room-end';
    if (!correlation || !completion || active || resource.inFlight || resource.uncertain ||
      (grant.proof.version==='6')!==(correlation.plan.operation==='station') ||
      grant.proof.version==='6' && (correlation.plan.stationAction!==grant.proof.identity.action ||
        grant.preparation.contract!==LIVE_NOTIFICATION_CONTRACT || !!value.restoration) ||
      roomEnd && (grant.preparation.contract !== LIVE_NOTIFICATION_CONTRACT || correlation.plan.targetKind !== 'rooms' ||
        !correlation.plan.roomTaskSignal || correlation.plan.profile || correlation.plan.settings || value.restoration) ||
      grant.preparation.contract === LIVE_NOTIFICATION_CONTRACT && (grant.preparation.historySha256 === null) !== (!roomEnd && grant.proof.terminal.historyRef === null) ||
      grant.notification.identity !== completionNotificationIdentity(correlation) ||
      grant.notification.route.recipient !== correlation.owner.requesterId || grant.notification.route.channel !== 'whatsapp' ||
      grant.notification.route.accountId !== correlation.origin.binding.accountId || grant.notification.route.target !== correlation.origin.binding.peerId ||
      grant.notification.evidenceRef !== completion.evidenceRef || grant.proof.inputId !== completion.evidenceRef ||
      !completionIdentityValid(grant.proof, correlation.createdAt) || grant.proof.sourceRef !== completion.sourceRef || grant.proof.operationId !== correlation.owner.operationId ||
      grant.proof.ownerGeneration !== correlation.owner.generation || grant.proof.requestHash !== correlation.requestHash ||
      grant.proof.planHash !== correlation.planHash || grant.proof.terminal.observedAt !== completion.observedAt) throw new Error('Jessica notification binding invalid');
  }
  return structuredClone(value);
}
function ownedCompletion(value: Static<typeof OwnedCompletionSchema>) {
  const { correlation, completion, notification } = value;
  return { correlation, completion, notification };
}
export function completionNotificationIdentity(binding: OperationCorrelation): string {
  return 'jessica-completion-' + createHash('sha256').update(JSON.stringify([
    binding.owner.operationId, binding.owner.generation, binding.plan.operation==='station' ? 'station_completion' : 'clean_completion', binding.owner.requesterId,
    binding.origin.binding.accountId, binding.origin.binding.peerId,
  ])).digest('hex');
}
export function advisoryIdentity(binding: OperationCorrelation, kind:Advisory['kind'], episode:string) {
  return 'jessica-advisory-' + createHash('sha256').update(JSON.stringify([
    completionNotificationIdentity(binding),kind,episode,
  ])).digest('hex');
}
function validateAdvisory(binding:OperationCorrelation, raw:unknown) {
  const value = decode(AdvisorySchema,raw,'jessica_advisory_invalid');
  const {notification,owner,kind,episode,observedAt,receipt} = value;
  if (!isDeepStrictEqual(binding.owner,owner) || value.authority.subject !== owner.requesterId ||
      notification.identity !== advisoryIdentity(binding,kind,episode) || notification.route.recipient !== owner.requesterId ||
      notification.route.channel !== 'whatsapp' || notification.route.accountId !== binding.origin.binding.accountId ||
      notification.route.target !== binding.origin.binding.peerId || receipt && receipt.identity !== notification.identity ||
      !(Date.parse(binding.createdAt) <= Date.parse(episode) && Date.parse(episode) <= Date.parse(observedAt)))
    throw new Error('Jessica advisory binding invalid');
  return value;
}
function validateCorrelation(value: OperationCorrelation): void {
  validateOrigin(value.origin, value.owner.requestEpoch, value.owner.requesterId, value.plan);
}
function matchesControl(parent: OperationCorrelation, plan: Intent['plan']) {
  const station = parent.plan.operation === 'station' && parent.plan.stationAction === 'start_drying' &&
    plan.operation === 'station' && plan.stationAction === 'stop_drying' && plan.underTestId === parent.plan.underTestId &&
    plan.requesterSubject === parent.owner.requesterId;
  return plan.controlOf === parent.owner.operationId && (station || parent.plan.operation === 'clean' && ['pause','dock','stop'].includes(plan.operation)) &&
    plan.mapFingerprint === parent.plan.mapFingerprint && plan.mapGeneration === parent.plan.mapGeneration &&
    plan.homeGeometrySha256 === parent.plan.homeGeometrySha256 && isDeepStrictEqual(plan.rooms, parent.plan.rooms);
}
function validateOrigin(origin: OperationOrigin, requestEpoch: string, requesterId: string, plan: OperationCorrelation['plan']): void {
  if (operationInputId(origin) !== requestEpoch || origin.binding.channel !== 'whatsapp' || origin.binding.kind !== 'direct' ||
    origin.binding.requesterId.length === 0 ||
    plan.requesterSubject !== requesterId || !!plan.stationAction !== (plan.operation === 'station') ||
    !(plan.operation === 'station' ? !('cutoff' in origin) && !!plan.underTestId && plan.targetKind === 'station' &&
      !plan.rooms.length && !plan.profile && !plan.homeGeometrySha256 && !plan.roomTaskSignal &&
      !!plan.controlOf === (plan.stationAction === 'stop_drying') : plan.controlOf ?
      ['pause','stop','dock'].includes(plan.operation) && !plan.profile && plan.targetKind === null :
      plan.operation === 'clean' && (plan.targetKind === 'rooms' && plan.rooms.length > 0 && new Set(plan.rooms.map(r => r.segmentId)).size === plan.rooms.length ||
      plan.targetKind === 'home' && plan.rooms.length === 0 && plan.homeGeometrySha256 && (plan.underTestId || plan.reviewedHome))) || plan.settings !== null || plan.mapFingerprint === null || plan.mapGeneration === null) {
    throw new Error('Jessica operation correlation scope invalid');
  }
}
function verifiedCleaningStart(result: Result, binding: OperationCorrelation) {
  const {data} = result;
  return result.status === 'success' && result.verified && result.operation === 'clean' &&
    !!data && 'appliedSettings' in data && data.outcome === 'started' &&
    data.operationId === binding.owner.operationId && data.completionEvidence === undefined &&
    isDeepStrictEqual(data.rooms, binding.plan.rooms.map(room => room.slug)) && Object.keys(data.appliedSettings).length === 0;
}
function verifiedStart(result: Result, binding: OperationCorrelation) {
  if (binding.plan.operation !== 'station') return verifiedCleaningStart(result,binding);
  const data = result.data;
  if (result.status !== 'success' || result.operation !== 'station' || !result.verified || !data || !('observation' in data) ||
      !data.observation || data.outcome !== 'started' || data.operationId !== binding.owner.operationId) return false;
  validateResult(result,binding.plan,new Date(data.observation.observedAt));
  return true;
}
function operationIndex(id: string, raw: unknown) {
  const index = decode(IndexSchema, raw, 'jessica_index_invalid');
  if (index.operationId !== id || !index.result.data || !('operationId' in index.result.data) || index.result.data.operationId !== id)
    throw new Error('Jessica operation index is invalid');
  if (index.version !== '1') {
    validateCorrelation(index.correlation);
    if (index.correlation.owner.operationId !== id) throw new Error('Jessica operation index correlation invalid');
  }
  if (index.version === '6' || index.version === '7') {
    const { ownedCompletion: archive, nativeDelivery: sent, correlation } = index;
    const { proof, notification, grantedAt, authority, preparation } = archive.notification;
    device({ version: '8', active: null, resource: { generation: correlation.owner.generation, owner: correlation.owner,
      inFlight: null, uncertain: false }, ...archive });
    if (index.version === '7') {
      const at = 'observation' in index.result.data && index.result.data.observation?.observedAt;
      if (!at || !verifiedStart(index.result,correlation) || !(Date.parse(at) >= Date.parse(correlation.createdAt)))
        throw new Error('Jessica settlement requires a verified start');
      if (correlation.plan.operation !== 'station') validateResult(index.result,correlation.plan,new Date(at));
    }
    const live = preparation.contract === LIVE_NOTIFICATION_CONTRACT;
    const legacyUnknown = !sent && preparation.contract === DURABLE_COMPLETION_CONTRACT &&
      proof.version === '3' && proof.segments.length === 1;
    if ((index.version === '7') !== (live || legacyUnknown) || live && !['3','4','5','6'].includes(proof.version) ||
      !isDeepStrictEqual(archive.correlation, correlation) || sent && sent.identity !== notification.identity ||
      ((proof.version === '3' || proof.version === '4' || proof.version === '5' || proof.version === '6') && !historyStartMatches(proof, 'observation' in index.result.data ? index.result.data.observation : null)) ||
      (!live && preparation.contract !== 'openclaw.2026.10.10.public-durable-trial-v1' && preparation.contract !== DURABLE_COMPLETION_CONTRACT) || authority.subject !== correlation.owner.requesterId ||
      proof.level !== 'authenticated' ||
      (proof.version === '4' || proof.version === '5' ? proof.start.geometry !== (correlation.plan.homeGeometrySha256 ?? null) : !!correlation.plan.profile) ||
      proof.mapFingerprint !== correlation.plan.mapFingerprint || proof.mapGeneration !== correlation.plan.mapGeneration ||
      proof.terminal.mapId !== proof.mapId || !isDeepStrictEqual(proof.segments, correlation.plan.rooms.map(room => room.segmentId)) ||
      !isDeepStrictEqual(proof.terminal.segments, proof.segments) ||
      !(Date.parse(proof.terminal.observedAt) <= Date.parse(grantedAt) && (!sent || Date.parse(grantedAt) <= ('conflict' in sent ? sent.observedAt : sent.sentAt))))
      throw new Error('Jessica completion archive binding invalid');
  }
  return index;
}

function settlementIndex(held: Static<typeof DeviceV8Schema>, prior: ReturnType<typeof operationIndex>, receipt: unknown) {
  const binding = held.correlation;
  if (binding.version !== '2' || prior.version !== '3' || !isDeepStrictEqual(prior.correlation, binding))
    throw new Error('Jessica completion archive preimage changed');
  return operationIndex(binding.owner.operationId, { ...prior,
    version: held.notification.preparation.contract === LIVE_NOTIFICATION_CONTRACT || receipt === null ? '7' : '6',
    ownedCompletion: ownedCompletion(held), nativeDelivery: receipt });
}
function releasedDevice(held: Static<typeof DeviceV8Schema | typeof DeviceV9Schema>) {
  return device({ version: '5', active: null, resource: { ...held.resource, owner: null }, correlation: null, completion: null });
}

/** Pure stopped-maintenance projection. The host verifies native custody
 * (including queue retirement), exact namespace images and effect-time authority.
 * This capability is never registered as a runtime tool. */
export function planStoppedJessicaRelease(rows: ReadonlyArray<{key: string; value: unknown}>, nativeDelivery?: unknown,
  recovery?: { registry: Registry; failure: unknown; start: { operation: string; snapshot: unknown; observedAt: string };
    priorHead: number; history: unknown; restored: unknown; readiness: unknown; now: number } |
    { kind:'blocked-rooms'; registry:Registry; priorHead:number; history:unknown; beforeRestore:unknown;
      restored:unknown; readiness:unknown; now:number } |
    { kind:'delivery-unknown'; expectedGrant:unknown; nativeRecovery:'retired'; registry:Registry;
      history:unknown; readiness:unknown; now:number }) {
  const records = new Map(rows.map(row => [row.key, row.value]));
  const held = device(records.get(DEVICE_KEY));
  if (recovery && 'failure' in recovery) {
    const { registry, start, now } = recovery, active = held.active, plan = active?.plan;
    const changes = plan?.profile && changedFields(plan.profile);
    if (held.version !== '5' || held.correlation?.version !== '2' || held.completion || !held.resource.uncertain ||
        held.resource.inFlight || nativeDelivery !== undefined || !active || active.phase !== 'uncertain' ||
        active.dispatch !== 'accepted' || !active.dispatchStartedAt || active.operationId !== start.operation ||
        !plan?.roomTaskSignal || plan.targetKind !== 'rooms' || !plan.underTestId || plan.profile?.preferences.lifetime !== 'temporary' ||
        !changes?.length || active.stepIndex !== changes.length || plan.mapFingerprint !== registry.mapFingerprint ||
        plan.mapGeneration !== registry.mapBinding.generation || records.size !== rows.length)
      throw new Error('Jessica stopped profile custody invalid');
    const claim = decode(CanaryClaimSchema, records.get('under-test:' + plan.underTestId), 'jessica_canary_claim_invalid');
    const key = `operation:${active.operationId}` as const, request = `request:${active.requestKey}` as const;
    const result = validateResult(recovery.failure, null, new Date(now));
    const data = decode(ActionDataSchema, result.data, 'jessica_failure_invalid');
    if (records.has(key) || records.has(request) || claim.operationId !== active.operationId || claim.requestKey !== active.requestKey ||
        result.operation !== 'clean' || result.status !== 'failure' || result.verified || result.error?.code !== 'VERIFICATION_TIMEOUT' ||
        data.operationId !== active.operationId || data.outcome !== 'unknown' || data.dispatch !== 'unknown' || data.completionEvidence ||
        !isDeepStrictEqual(data.rooms, plan.rooms.map(room => room.slug)) ||
        !isDeepStrictEqual(data.profileChanges, changes.map(({key,segment,value}) => ({key,segment,value,status:'verified'}))))
      throw new Error('Jessica timeout archive mismatch');
    const launch = decode(DeviceSnapshotSchema, start.snapshot, 'jessica_start_invalid');
    const verdict = verifyStep(active, stepsFor(active)[active.stepIndex]!, launch, new Date(start.observedAt), registry, 'restored-cycle');
    const end = stoppedRoomEnd(recovery.history, recovery.priorHead, active.dispatchStartedAt, registry.mapBinding.mapId,
      plan.rooms.map(room => room.segmentId), now);
    const current = decode(DeviceSnapshotSchema, recovery.restored, 'jessica_restored_snapshot_invalid');
    const status = observation(current, new Date(now));
    const ready = decode(JessicaCompletionReadinessSchema, recovery.readiness, 'jessica_readiness_invalid');
    assertFreshMap(registry, current.map, new Date(now));
    if (verdict.kind !== 'verified' || verdict.outcome !== 'started' || !verdict.taskStatus ||
        !(Date.parse(verdict.taskStatus.sourceUpdatedAt) <= Date.parse(active.dispatchStartedAt) + CLEAN_START_WINDOW_MS &&
          Date.parse(verdict.taskStatus.sourceUpdatedAt) <= Date.parse(start.observedAt) && Date.parse(start.observedAt) < Date.parse(end) &&
          Date.parse(end) < Date.parse(status.observedAt)) ||
        !completionReadinessCurrent(ready, registry.mapBinding.deviceEntity, end, now) ||
        status.state !== 'docked' || status.activeSegments?.length || current.taskStatus?.state !== 'completed' ||
        current.error !== null || !profileMatches(plan.profile, current.profile, 0))
      throw new Error('Jessica stopped restoration or cycle unverified');
    for (const field of changes) {
      const i = plan.profile.fields.indexOf(field);
      const launched = Date.parse(launch.profile!.fields[i]!.updatedAt);
      const restored = Date.parse(current.profile!.fields[i]!.updatedAt);
      const completed = Date.parse(current.taskStatus.sourceUpdatedAt);
      if (!(launched <= Date.parse(start.observedAt) && Date.parse(start.observedAt) < completed &&
          completed <= restored && restored <= Date.parse(status.observedAt)))
        throw new Error('Jessica stopped restoration revision invalid');
    }
    // Preserve the original failure under both immutable keys before releasing.
    const index = operationIndex(active.operationId, {version:'3', operationId:active.operationId, correlation:held.correlation, result});
    const history: History = {version:'1',requestHash:active.requestHash,planHash:active.planHash,result};
    return [
      { phase:'archive' as const, key, before:undefined, after:index },
      { phase:'request' as const, key:request, before:undefined, after:history },
      { phase:'release' as const, key:DEVICE_KEY, before:held, after:device({...held, active:null, correlation:null,
        resource:{...held.resource,owner:null,uncertain:false}}) },
    ];
  }
  const legacy = recovery?.kind === 'delivery-unknown' ? recovery : null;
  if (recovery && !legacy && recovery.kind !== 'blocked-rooms') throw new Error('Jessica unknown recovery kind');
  if ((held.version !== '5' && held.version !== '8') || !held.resource.owner || held.active || held.resource.inFlight ||
    held.resource.uncertain || held.correlation?.version !== '2' || !!held.correlation.plan.profile !== (recovery?.kind === 'blocked-rooms') || !held.correlation.plan.roomTaskSignal)
    throw new Error('Jessica stopped release requires a settled owned operation');
  const { owner } = held.resource, binding = held.correlation;
  const key = `operation:${owner.operationId}` as const;
  const index = operationIndex(owner.operationId, records.get(key));
  const history = decode(HistorySchema, records.get(`request:${owner.requestKey}`), 'jessica_history_invalid');
  if (!(index.version === '3' || legacy && index.version === '7') ||
    !isDeepStrictEqual(index.correlation, binding) || history.requestHash !== binding.requestHash ||
    history.planHash !== binding.planHash || !isDeepStrictEqual(index.result, history.result))
    throw new Error('Jessica stopped release history changed');
  const data = decode(ActionDataSchema, index.result.data, 'jessica_release_action_invalid');
  const at = Date.parse(data.observation?.observedAt ?? '');
  if (!verifiedCleaningStart(index.result,binding) || !(at >= Date.parse(binding.createdAt)))
    throw new Error('Jessica stopped release requires a verified start');
  validateResult(index.result, binding.plan, new Date(at));
  if (legacy) {
    const {registry,now} = legacy;
    if (records.size !== rows.length || held.version !== '8' || held.restoration || nativeDelivery !== undefined ||
        binding.plan.targetKind !== 'rooms' || binding.plan.rooms.length !== 1 || binding.plan.profile ||
        legacy.nativeRecovery !== 'retired' || !isDeepStrictEqual(held.notification,legacy.expectedGrant) ||
        held.notification.preparation.contract !== DURABLE_COMPLETION_CONTRACT || held.notification.proof.version !== '3' ||
        binding.plan.mapFingerprint !== registry.mapFingerprint || binding.plan.mapGeneration !== registry.mapBinding.generation ||
        held.notification.proof.mapId !== registry.mapBinding.mapId || Date.parse(held.notification.grantedAt) > now)
      throw new Error('Jessica stopped notification preimage invalid');
    const proof = held.notification.proof;
    const end = stoppedRoomEnd(legacy.history,proof.identity.previousHistoryHead,proof.identity.dispatchedAt,
      proof.mapId,proof.segments,now,{prior:proof});
    const ready = decode(JessicaCompletionReadinessSchema,legacy.readiness,'jessica_readiness_invalid');
    if (!completionReadinessCurrent(ready,registry.mapBinding.deviceEntity,end,now) ||
        Date.parse(ready.sourceReadAt) <= Date.parse(held.notification.grantedAt))
      throw new Error('Jessica stopped notification readiness invalid');
    const release = {phase:'release' as const,key:DEVICE_KEY,before:held,after:releasedDevice(held)};
    if (index.version === '7') {
      if (index.nativeDelivery || !isDeepStrictEqual(index.ownedCompletion,ownedCompletion(held)))
        throw new Error('Jessica stopped archive changed');
      return [release];
    }
    return [{phase:'archive' as const,key,before:index,after:settlementIndex(held,index,null)},release];
  }
  // A verified start already has both immutable receipts. A failed room cycle
  // without a terminal grant may only release the held device row.
  if (recovery?.kind === 'blocked-rooms') {
    const {registry,now} = recovery, plan = binding.plan, profile = plan.profile;
    const changes = profile && changedFields(profile), field = changes?.[0];
    if (held.version !== '5' || held.completion || nativeDelivery !== undefined ||
        records.size !== rows.length || plan.targetKind !== 'rooms' || !plan.underTestId ||
        profile?.preferences.lifetime !== 'temporary' || changes?.length !== 1 || field?.key !== 'wetness' || field.segment !== null ||
        plan.mapFingerprint !== registry.mapFingerprint || plan.mapGeneration !== registry.mapBinding.generation)
      throw new Error('Jessica blocked cycle custody invalid');
    const claim = decode(CanaryClaimSchema, records.get('under-test:'+plan.underTestId), 'jessica_canary_claim_invalid');
    const segments = plan.rooms.map(r => r.segmentId), i = profile.fields.indexOf(field);
    const launch = data.observation, revision = launch?.profileUpdatedAt?.[i];
    if (claim.operationId !== owner.operationId || claim.requestKey !== owner.requestKey ||
        !launch || launch.taskStatus?.state !== 'room_cleaning' || !revision ||
        !(Date.parse(binding.createdAt) <= Date.parse(claim.claimedAt) && Date.parse(claim.claimedAt) <= Date.parse(revision) &&
          Date.parse(field.updatedAt) < Date.parse(revision) && Date.parse(revision) <= at &&
          at <= Date.parse(claim.claimedAt) + CLEAN_START_WINDOW_MS))
      throw new Error('Jessica blocked cycle start invalid');
    const snapshotOf = (raw:unknown) => decode(DeviceSnapshotSchema,raw,'jessica_blocked_snapshot_invalid');
    const initial = snapshotOf(recovery.beforeRestore);
    if (!initial.taskStatus) throw new Error('Jessica blocked cycle task missing');
    const end = stoppedRoomEnd(recovery.history,recovery.priorHead,claim.claimedAt,registry.mapBinding.mapId,segments,now,
      {taskEndedAt:initial.taskStatus.sourceUpdatedAt});
    const ready = decode(JessicaCompletionReadinessSchema,recovery.readiness,'jessica_readiness_invalid');
    if (!completionReadinessCurrent(ready,registry.mapBinding.deviceEntity,end,now))
      throw new Error('Jessica blocked cycle station not ready');
    const check = (snapshot:typeof initial, applied:number) => {
      assertFreshMap(registry,snapshot.map,new Date(now));
      const status = observation(snapshot,new Date(now)), task = snapshot.taskStatus;
      if (status.state !== 'docked' || status.activeSegments?.length || snapshot.error !== null ||
          task?.state !== 'completed' || !(at < Date.parse(task.sourceUpdatedAt) && Date.parse(task.sourceUpdatedAt) <= Date.parse(end) &&
            Date.parse(end) < Date.parse(status.observedAt)) || !profileMatches(profile,snapshot.profile,applied))
        throw new Error('Jessica blocked cycle or settings unverified');
      return { revision:snapshot.profile!.fields[i]!.updatedAt, observedAt:Date.parse(status.observedAt), task:task.sourceUpdatedAt };
    };
    const before = check(initial,1);
    if (before.revision !== revision) throw new Error('Jessica wetness ownership changed');
    if (recovery.restored === null) return []; // Read-only preflight cannot authorize release.
    const after = check(snapshotOf(recovery.restored),0);
    if (after.task !== before.task || !(before.observedAt < Date.parse(after.revision) &&
        Date.parse(after.revision) <= after.observedAt && after.observedAt <= Date.parse(ready.observedAt)))
      throw new Error('Jessica wetness readback invalid');
  }
  const resource = { ...held.resource, owner: null };
  if (held.version === '5') {
    if (held.completion !== null || nativeDelivery !== undefined) throw new Error('Jessica start-only release evidence invalid');
    return [{ phase: 'release' as const, key: DEVICE_KEY, before: held, after: device({ ...held, correlation: null, resource }) }];
  }
  if (held.notification.proof.version === '5') throw new Error('Jessica unsuccessful cycle requires independent reconciliation');
  if (held.notification.preparation.contract === LIVE_NOTIFICATION_CONTRACT || !nativeDelivery)
    throw new Error('Jessica completion requires independent reconciliation');
  const archive = settlementIndex(held, index, nativeDelivery);
  return [
    { phase: 'archive' as const, key, before: index, after: archive },
    { phase: 'release' as const, key: DEVICE_KEY, before: held, after: releasedDevice(held) },
  ];
}

export interface Transition { readonly changed: boolean; readonly active: Active | null }
export type Reservation =
  | { readonly kind: 'reserved' | 'duplicate'; readonly active: Active; readonly completed: null }
  | { readonly kind: 'conflict'; readonly active: Active | null; readonly completed: null }
  | { readonly kind: 'busy'; readonly active: null; readonly completed: null }
  | { readonly kind: 'completed'; readonly active: null; readonly completed: History };
export function createOperationState(store: AtomicKeyedState<StateRecords>, { verifyRelease = (_owner: Owner, _evidence: unknown): boolean => false } = {}) {
  const read = async () => device(await store.lookup(DEVICE_KEY));
  const active = async () => (await read()).active;
  const resource = async () => (await read()).resource;
  async function history(key: string): Promise<History | null> {
    const raw = await store.lookup(`request:${key}`);
    return raw === undefined ? null : decode(HistorySchema, raw, 'jessica_history_invalid');
  }
  async function operation(id: string): Promise<{ kind: 'active'; value: Active } | { kind: 'terminal'; value: Result } | null> {
    const current = await active();
    if (current?.operationId === id) return current.phase === 'terminal' && current.result ?
      { kind: 'terminal', value: current.result } : { kind: 'active', value: current };
    const raw = await store.lookup(`operation:${id}`);
    if (raw === undefined) return null;
    const value = operationIndex(id, raw);
    return { kind: 'terminal', value: value.result };
  }
  async function correlation(id: string): Promise<OperationCorrelation | null> {
    const current = await read();
    if (current.version !== '2' && current.correlation?.owner.operationId === id) return structuredClone(current.correlation);
    const raw = await store.lookup(`operation:${id}`);
    if (raw === undefined) return null;
    const index = operationIndex(id, raw);
    if (index.version === '1') return null;
    return structuredClone(index.correlation);
  }
  // A new private response can report an earlier uncertainty. It cannot
  // acknowledge it, replay its content or supply evidence of physical success.
  async function deliverySummary(route:NotificationGrant['notification']['route'], operations:boolean, faults:boolean) {
    if (!store.entriesInKeyRange) throw new Error('Jessica notification history unavailable');
    // A consumed disclosure covers its exact notices even if its own ACK
    // was lost or the set of authorized notice classes later changes.
    const reported = new Set<string>();
    // Readers seeing different overlapping sets must compete for one native
    // CAS slot. Derive the next slot from the append-only route history.
    const series = 'disclosure:'+createHash('sha256')
      .update(JSON.stringify([route.recipient,route.channel,route.accountId,route.target])).digest('hex');
    let sequence = 0;
    const slot = () => `${series}:${String(sequence).padStart(5,'0')}` as `disclosure:${string}`;
    for (const {key,value} of await store.entriesInKeyRange(series+':',series+';')) {
      const prior = decode(DisclosureSchema,value,'jessica_disclosure_invalid');
      const id = disclosureIdentity(prior.reported);
      if (key !== slot() || !isDeepStrictEqual(prior.notification.route,route) ||
          prior.notification.identity !== id || prior.receipt && prior.receipt.identity !== id)
        throw new Error('Jessica disclosure conflict');
      sequence++;
      for (const notice of prior.reported) reported.add(notice);
    }
    const seen = new Set<string>();
    let latest:DeliverySummary | undefined;
    function include(notification:NotificationGrant['notification'],observedAt:string,kind:DeliverySummary['kind']) {
      if (!isDeepStrictEqual(notification.route,route) || reported.has(notification.identity) || seen.has(notification.identity)) return;
      if (!Number.isFinite(Date.parse(observedAt))) throw new Error('Jessica notice observation invalid');
      seen.add(notification.identity);
      if (!latest || Date.parse(observedAt) > Date.parse(latest.observedAt)) latest={kind,observedAt,count:0};
      latest.count = seen.size;
    }
    if (operations) {
      const terminal = (grant:NotificationGrant) => {
        const {proof,notification} = grant;
        include(notification,proof.terminal.observedAt,proof.version === '6' ? 'station' : proof.version !== '5' ? 'completed' :
          proof.outcome === 'uncertain' ? 'unverified' : proof.outcome);
      };
      for (const {key,value} of await store.entriesInKeyRange('operation:','operation;')) {
        // Only a settled, immutable unknown can trigger a private disclosure.
        // A v3 preimage can still be in flight or held for legacy reconciliation.
        if (!plain(value) || value.version !== '7' || value.nativeDelivery !== null) continue;
        const index = operationIndex(key.slice('operation:'.length),value);
        if (index.version === '7' && !index.nativeDelivery) terminal(index.ownedCompletion.notification);
      }
      for (const {key,value} of await store.entriesInKeyRange('advisory:','advisory;')) {
        const item = decode(AdvisorySchema,value,'jessica_advisory_invalid');
        if (item.receipt || !isDeepStrictEqual(item.notification.route,route)) continue;
        const id = item.owner.operationId;
        const index = operationIndex(id,await store.lookup(`operation:${id}`));
        if (index.version === '1' || key !== 'advisory:'+item.notification.identity) throw new Error('Jessica advisory missing owner');
        validateAdvisory(index.correlation,item);
        include(item.notification,item.observedAt,index.correlation.plan.operation==='station' ? 'station' : item.kind);
      }
    }
    if (faults) {
      const current = await store.lookup(FAULT_KEY);
      const entries = await store.entriesInKeyRange('fault-history:','fault-history;');
      for (const {key,value} of current ? [...entries,{key:FAULT_KEY,value:current}] : entries) {
        const item = decode(FaultEpisodeSchema,value,'jessica_fault_state_invalid');
        if (item.version !== '3' || item.receipt || !item.notification) continue;
        if (item.identity !== item.notification.identity || item.authority.subject !== item.notification.route.recipient || key !== FAULT_KEY && key !== 'fault-history:'+item.identity)
          throw new Error('Jessica fault identity invalid');
        include(item.notification,item.observedAt,item.paused?'pause':'fault');
      }
    }
    if (!latest) return;
    const notices = [...seen].sort(), identity = disclosureIdentity(notices);
    const key = slot();
    const before = await store.observe(key);
    if (before.value !== undefined) return;
    // A private interaction authorizes a distinct, single-use report. Neither
    // its receipt nor another query can settle or resend the reported notices.
    return {summary:latest, identity, claim(notification:NotificationGrant['notification']) {
      if (notification.identity !== identity || !isDeepStrictEqual(notification.route,route))
        throw new Error('Jessica disclosure binding invalid');
      const record = structuredClone(decode(DisclosureSchema,{version:'1',notification,reported:notices,receipt:null},'jessica_disclosure_invalid'));
      return {
        async commit(guard:()=>void) {
          if (!store.compareAndSetAuthorized) throw new Error('Jessica guarded state write unavailable');
          return await store.compareAndSetAuthorized(key,before,record,guard) === 'applied';
        },
        async archive(receipt:DeliveryEvidence | null, guard:()=>void) {
          if (!receipt) return;
          const current = await store.observe(key);
          if (receipt.identity !== identity || !store.compareAndSetAuthorized || !isDeepStrictEqual(current.value,record) ||
              await store.compareAndSetAuthorized(key,current,{...record,receipt},guard) !== 'applied')
            throw new Error('Jessica disclosure receipt conflict');
        },
      };
    }};
  }
  async function terminalControl(control: OperationCorrelation) {
    if (control.plan.operation === 'pause') return null;
    const id = control.owner.operationId, terminal = operationIndex(id, await store.lookup(`operation:${id}`));
    const result = terminal.result, data = result.data;
    if ((terminal.version !== '2' && terminal.version !== '3') || !isDeepStrictEqual(terminal.correlation, control) ||
        result.operation !== control.plan.operation || result.status !== 'success' || !result.verified ||
        !data || !('observation' in data) || !data.observation || data.outcome !== (result.operation === 'stop' || result.operation === 'station' ? 'stopped' : 'docked') ||
        !isDeepStrictEqual(await history(control.owner.requestKey), { version:'1', requestHash:control.requestHash, planHash:control.planHash, result })) return null;
    const terminalAt = data.observation.observedAt;
    validateResult(result, control.plan, new Date(terminalAt));
    return {id,at:terminalAt};
  }
  /** One canonical owned operation, never the most recent requester/history row.
   * A verified start is necessary but does not itself prove physical completion. */
  async function completionCandidate() {
    const current = await read();
    if (current.version === '2' || current.version === '8' ||
      !current.correlation || current.active || current.resource.inFlight || current.resource.uncertain) return null;
    const binding = current.version === '9' ? current.cleaning : current.correlation;
    const control = current.version === '9' ? await terminalControl(current.correlation) : null;
    if (current.version === '9' && (!control || current.restoration)) return null;
    const raw = await store.lookup(`operation:${binding.owner.operationId}`);
    if (raw === undefined) return null;
    const index = decode(IndexSchema, raw, 'jessica_index_invalid');
    if ((index.version !== '2' && index.version !== '3') || !isDeepStrictEqual(index.correlation, binding) || index.operationId !== binding.owner.operationId ||
      !verifiedStart(index.result,binding)) return null;
    const latest = await read();
    if (!isDeepStrictEqual(latest,current)) return null;
    return { correlation: structuredClone(binding), start: index.result, control,
      controlByRequester: !!control && current.correlation.owner.requesterId === binding.owner.requesterId,
      claimed: (latest.version === '4' || latest.version === '5') && latest.completion !== null };
  }
  async function claimCompletion(binding: OperationCorrelation, raw: CompletionClaim): Promise<'claimed' | 'duplicate' | 'changed'> {
    const claim = decode(CompletionClaimSchema, raw, 'jessica_completion_claim_invalid');
    const observed = await store.observe(DEVICE_KEY), current = device(observed.value);
    if (current.version === '2' || current.version === '8' || current.version === '9' || !isDeepStrictEqual(current.correlation, binding) || current.active ||
      current.resource.inFlight || current.resource.uncertain) return 'changed';
    if ((current.version === '4' || current.version === '5') && current.completion !== null) return 'duplicate';
    return await store.compareAndSet(DEVICE_KEY, observed, device({ ...current, version: binding.version === '2' || current.version === '5' ? '5' : '4', completion: claim })) === 'applied' ? 'claimed' : 'changed';
  }
  async function completionCurrent(binding: OperationCorrelation, claim: CompletionClaim): Promise<boolean> {
    const current = await read();
    return (current.version === '4' || current.version === '5') && isDeepStrictEqual(current.correlation, binding) &&
      isDeepStrictEqual(current.completion, claim) && !current.active && !current.resource.inFlight && !current.resource.uncertain;
  }
  /** Only the winner of the grant CAS may hand off to native. A recovered held
   * grant proves possible delivery and is never a new permission to send. */
  async function commitNotification(binding: OperationCorrelation, claim: CompletionClaim, grant: NotificationGrant, guard: () => void) {
    if (!store.compareAndSetAuthorized) throw new Error('Jessica guarded state write unavailable');
    const before = await store.observe(DEVICE_KEY), held = device(before.value);
    if (binding.version !== '2' || (held.version === '9' ? !isDeepStrictEqual(held.cleaning,binding) :
        held.version !== '5' || held.completion !== null || !isDeepStrictEqual(held.correlation,binding))) return false;
    const candidate = await completionCandidate();
    const history = await store.lookup(`request:${binding.owner.requestKey}`);
    if (!candidate || candidate.claimed || !isDeepStrictEqual(candidate.correlation, binding) ||
        !isDeepStrictEqual(history, { version: '1', requestHash: binding.requestHash, planHash: binding.planHash, result: candidate.start }))
      throw new Error('Jessica completion start history changed');
    const start = candidate.start.data;
    if (grant.preparation.contract !== LIVE_NOTIFICATION_CONTRACT || (grant.proof.version !== '3' && grant.proof.version !== '4' && grant.proof.version !== '5' && grant.proof.version !== '6') ||
        !isDeepStrictEqual(grant.proof.segments, binding.plan.rooms.map(room => room.segmentId)) ||
        (grant.proof.version !== '3' ? grant.proof.start.geometry !== (binding.plan.homeGeometrySha256 ?? null) : !!binding.plan.profile) ||
        !completionIdentityValid(grant.proof, binding.createdAt) || !historyStartMatches(grant.proof, start && 'observation' in start ? start.observation : null) ||
        grant.authority.subject !== binding.owner.requesterId) throw new Error('Jessica notification authority invalid');
    const control = grant.proof.identity.kind === 'observed-end' || grant.proof.identity.kind === 'station-cycle' ? grant.proof.identity.control : null;
    if (!isDeepStrictEqual(candidate.control,control) || (held.version === '9') !== !!control)
      throw new Error('Jessica terminal control changed');
    const next = device({ active:null, resource:held.resource, correlation:binding, version:'8', completion:claim, notification:grant });
    return await store.compareAndSetAuthorized(DEVICE_KEY, before, next, guard) === 'applied';
  }
  async function archiveDelivery(grant: NotificationGrant, receipt: DeliveryEvidence | null, guard: () => void) {
    if (!store.compareAndSetAuthorized) throw new Error('Jessica guarded state write unavailable');
    const held = await read();
    if (held.version !== '8' || grant.preparation.contract !== LIVE_NOTIFICATION_CONTRACT ||
        !isDeepStrictEqual(held.notification, grant)) throw new Error('Jessica completion owner changed');
    const id = held.correlation.owner.operationId, key = `operation:${id}` as const;
    const observed = await store.observe(key), prior = operationIndex(id, observed.value);
    const archive = settlementIndex(held, prior, receipt);
    if (await store.compareAndSetAuthorized(key, observed, archive, guard) !== 'applied' ||
        !isDeepStrictEqual(await store.lookup(key), archive)) throw new Error('Jessica delivery archive unconfirmed');
  }
  /** Physical release has independent authority and readiness. An immutable
   * archive is mandatory even if the live handoff never returned a receipt. */
  async function releaseSettled(deviceEntity: string, now: () => number,
    readReadiness: (binding: OperationCorrelation, grant: NotificationGrant) => Promise<null | { observation: unknown; assertCurrent(observation: JessicaCompletionReadiness): void }>,
    acquireRelease: (binding: OperationCorrelation) => (() => void) | null,
    restore?: (binding: OperationCorrelation, updatedAt: string[], assertCurrent: () => void, assertMutationCurrent: () => Promise<void>) => Promise<void>) {
    const observed = await store.observe(DEVICE_KEY), held = device(observed.value);
    if (held.version !== '8') return null;
    const live = held.notification.preparation.contract === LIVE_NOTIFICATION_CONTRACT;
    if (!live && held.notification.preparation.contract !== DURABLE_COMPLETION_CONTRACT) return null;
    const binding = held.correlation;
    const index = operationIndex(binding.owner.operationId, await store.lookup(`operation:${binding.owner.operationId}`));
    const proof = held.notification.proof;
    const outcome = proof.version === '5' ? proof.outcome : null;
    const status = (delivery:'confirmed'|'unknown', release:'released'|'awaiting_readiness'|'awaiting_authority'|'awaiting_receipt'|'conflict') =>
      ({binding,delivery,release,outcome,inferred:proof.version !== '1' && proof.version !== '6'});
    if (!isDeepStrictEqual(await store.lookup(`request:${binding.owner.requestKey}`),
          { version: '1', requestHash: binding.requestHash, planHash: binding.planHash, result: index.result }))
      throw new Error('Jessica released history changed');
    if (index.version !== '6' && index.version !== '7') {
      if (index.version !== '3' || !isDeepStrictEqual(index.correlation, binding)) throw new Error('Jessica completion archive preimage changed');
      // Unknown legacy queue custody is never reconciled on an HA event.
      if (!live) return status('unknown', 'awaiting_receipt');
      const reconcile = acquireRelease(binding);
      if (!reconcile) return status('unknown', 'awaiting_authority');
      // Restart between grant and archive. Consume the original claim, never
      // hand off again. Re-read the archive and device before any release.
      await archiveDelivery(held.notification, null, reconcile);
      return releaseSettled(deviceEntity, now, readReadiness, acquireRelease, restore);
    }
    if (!isDeepStrictEqual(index.ownedCompletion, ownedCompletion(held))) throw new Error('Jessica released archive changed');
    if (index.nativeDelivery && 'conflict' in index.nativeDelivery) throw new Error('Jessica delivery destination conflict');
    const delivery = index.nativeDelivery === null ? 'unknown' : 'confirmed';
    // A legacy receipt cannot revalidate the archived history. Keep these
    // owners and any interrupted stopped repair under supervised reconciliation.
    if (!live && (index.version === '7' || proof.terminal.historyRef !== null))
      return status(delivery,'awaiting_authority');
    const terminalAt = proof.version === '2' && Date.parse(proof.identity.nativeTerminalAt) > Date.parse(held.completion.observedAt)
      ? proof.identity.nativeTerminalAt : held.completion.observedAt;
    if (outcome === 'uncertain' && proof.identity.kind !== 'verified-room-end') return status(delivery,'conflict');
    if (!store.compareAndSetAuthorized) throw new Error('Jessica guarded state write unavailable');
    const guard = acquireRelease(binding);
    if (!guard) return status(delivery, 'awaiting_authority');
    assertion(guard(), 'jessica_release_authority_async');
    const witness = await readReadiness(binding,held.notification);
    if (!witness) return status(delivery, 'awaiting_readiness');
    const observation = Object.freeze(decode(JessicaCompletionReadinessSchema, structuredClone(witness.observation), 'jessica_release_evidence_invalid'));
    if (!completionReadinessCurrent(observation, deviceEntity, terminalAt, now())) return status(delivery, 'awaiting_readiness');
    const current = () => {
      assertion(guard(), 'jessica_release_authority_async');
      assertion(witness.assertCurrent(observation), 'jessica_release_witness_async');
      if (!completionReadinessCurrent(observation, deviceEntity, terminalAt, now()))
        throw new Error('Jessica release observation is not current');
    };
    current();
    const profile = binding.plan.profile;
    if (profile?.preferences.lifetime === 'temporary' && changedFields(profile).length && held.restoration !== 'verified') {
      const data = index.result.data;
      const revisions = data && 'observation' in data && data.observation?.profileUpdatedAt;
      if (!restore || !revisions || revisions.length !== profile.fields.length || held.restoration === 'claimed') return status(delivery, 'conflict');
      const claimed = { ...held, restoration: 'claimed' as const };
      if (await store.compareAndSetAuthorized(DEVICE_KEY, observed, claimed, current) !== 'applied') return status(delivery, 'conflict');
      const fence = async () => {
        guard();
        const fresh = await readReadiness(binding,held.notification);
        if (!fresh || !isDeepStrictEqual(await read(), claimed)) throw new Error('Jessica restoration owner changed');
        const value = decode(JessicaCompletionReadinessSchema, fresh.observation, 'jessica_restore_readiness');
        assertion(guard(), 'jessica_restore_authority_async');
        assertion(fresh.assertCurrent(value), 'jessica_restore_readiness_async');
        if (!completionReadinessCurrent(value, deviceEntity, terminalAt, now())) throw new Error('Jessica restoration readiness lost');
      };
      try {
        await restore(binding, revisions, guard, fence);
        const latest = await store.observe(DEVICE_KEY);
        if (!isDeepStrictEqual(latest.value, claimed) ||
            await store.compareAndSetAuthorized(DEVICE_KEY, latest, { ...claimed, restoration: 'verified' }, guard) !== 'applied')
          return status(delivery, 'conflict');
      } catch { return status(delivery, 'conflict'); }
      // A setting write invalidates the pre-restoration readiness witness.
      return releaseSettled(deviceEntity, now, readReadiness, acquireRelease);
    }
    const write = await store.compareAndSetAuthorized(DEVICE_KEY, observed, releasedDevice(held), current);
    return status(delivery, write === 'applied' ? 'released' : 'conflict');
  }
  /** Nonterminal observations have their own one-use business identity. A
   * missing receipt consumes the claim. No code dispatches from these rows. */
  function advisory(binding: OperationCorrelation, raw: Omit<Advisory,'version'|'owner'|'receipt'>) {
    const record = structuredClone(validateAdvisory(binding,{...raw,version:'1',owner:binding.owner,receipt:null}));
    const key = `advisory:${record.notification.identity}` as const;
    return {
      async commit(guard:()=>void) {
        if (!store.compareAndSetAuthorized) throw new Error('Jessica guarded state write unavailable');
        const before = await store.observe(key);
        if (before.value !== undefined) {
          const prior = validateAdvisory(binding,before.value);
          if (prior.notification.content !== record.notification.content) throw new Error('Jessica advisory changed');
          return false;
        }
        const candidate = await completionCandidate();
        if (!candidate || candidate.claimed || candidate.control || !isDeepStrictEqual(candidate.correlation,binding) ||
            !isDeepStrictEqual(await history(binding.owner.requestKey),{version:'1',requestHash:binding.requestHash,
              planHash:binding.planHash,result:candidate.start})) throw new Error('Jessica advisory owner changed');
        return await store.compareAndSetAuthorized(key,before,record,guard) === 'applied';
      },
      async archive(receipt:DeliveryEvidence | null, guard:()=>void) {
        if (!receipt) return;
        const before = await store.observe(key);
        if (!store.compareAndSetAuthorized || !isDeepStrictEqual(before.value,record) ||
            await store.compareAndSetAuthorized(key,before,validateAdvisory(binding,{...record,receipt}),guard) !== 'applied')
          throw new Error('Jessica advisory receipt conflict');
      },
    };
  }
  // A fault is device evidence, independent of the cleaning owner and terminal grant.
  // A distinct condition may arrive before a clear. Retain every claim,
  // including unknown sends, until the device positively clears the episode.
  async function prepareFault({conditions,clear,waterClear,paused,observedAt}:{
    conditions:readonly string[]; clear:boolean; waterClear:boolean; paused:boolean; observedAt:string;
  }, authority:NotificationGrant['authority'], unclaimed?:'device'|'water') {
    const before = await store.observe(FAULT_KEY);
    const prior = before.value === undefined ? null : decode(FaultEpisodeSchema,before.value,'jessica_fault_state_invalid');
    if (!Number.isFinite(Date.parse(observedAt)) || prior && !(Date.parse(prior.observedAt) < Date.parse(observedAt))) return null;
    const seen = prior && prior.version !== '1' && prior.active ? prior.seen : [];
    const added = conditions.filter(condition => !seen.includes(condition));
    // A v1 hold retains neither the original condition nor any subsequent
    // station warning. Only a complete device and station clear can end it.
    const legacy = prior?.version === '1' && prior.active;
    const requiresWaterClear = legacy || unclaimed === 'water' || seen.some(waterWarning) || added.some(waterWarning);
    if (clear ? (!prior?.active && !unclaimed) || conditions.length || (requiresWaterClear && !waterClear) :
        !added.length || legacy) return null;
    return {added,requiresWaterClear,pauseNotice:clear && paused, async commit(identity:string, guard:()=>void, notification:NotificationGrant['notification'] | null) {
      if (!store.compareAndSetAuthorized || !clear && !notification ||
          notification && (notification.identity !== identity || notification.route.recipient !== authority.subject)) return false;
      guard();
      if (prior && (prior.active || prior.version !== '1' && prior.paused)) {
        const key = `fault-history:${prior.identity}` as const;
        if (!await store.registerIfAbsent(key, prior) && !isDeepStrictEqual(await store.lookup(key),prior))
          throw new Error('Jessica fault history conflict');
      }
      return await store.compareAndSetAuthorized(FAULT_KEY,before,
        {version:'3',observedAt,active:!clear,identity,authority,notification:structuredClone(notification),
          receipt:null,seen:clear ? [] : [...seen,...added],paused:clear && paused && !!notification},guard) === 'applied';
    }};
  }
  async function archiveFault(receipt:DeliveryEvidence | null, guard:()=>void) {
    if (!receipt) return; // The durable claim already records uncertainty.
    const before = await store.observe(FAULT_KEY);
    const prior = decode(FaultEpisodeSchema,before.value,'jessica_fault_state_invalid');
    if (prior.version !== '3' || !prior.notification || !(prior.active || prior.paused) || prior.identity !== receipt.identity || prior.receipt || !store.compareAndSetAuthorized ||
        await store.compareAndSetAuthorized(FAULT_KEY,before,{...prior,receipt:decode(LiveDeliverySchema,receipt,'jessica_fault_receipt_invalid')},guard) !== 'applied')
      throw new Error('Jessica fault receipt conflict');
  }
  async function claimUnderTest(id: string, key: string, operationId: string, now: Date): Promise<boolean> {
    const entry: Static<typeof CanaryClaimSchema> = { version: '1', requestKey: key, operationId, claimedAt: now.toISOString() };
    if (await store.registerIfAbsent(`under-test:${id}`, entry)) return true;
    const existing = decode(CanaryClaimSchema, await store.lookup(`under-test:${id}`), 'jessica_canary_claim_invalid');
    return existing.requestKey === key && existing.operationId === operationId;
  }
  async function controlTarget() {
    const held = await read();
    if (held.active || held.resource.inFlight || held.resource.uncertain) return null;
    if (held.version === '9') {
      const control = held.correlation, id = control.owner.operationId;
      if (held.restoration || control.plan.operation !== 'pause') return null;
      const last = operationIndex(id, await store.lookup(`operation:${id}`));
      const result = last.result;
      if ((last.version !== '2' && last.version !== '3') || !isDeepStrictEqual(last.correlation, control) ||
          result.status !== 'success' || result.operation !== 'pause' || !result.verified ||
          !isDeepStrictEqual(await history(control.owner.requestKey), { version:'1', requestHash:control.requestHash, planHash:control.planHash, result })) return null;
      return { binding: held.cleaning, paused: true };
    }
    const candidate = await completionCandidate();
    return candidate && !candidate.claimed ? { binding: candidate.correlation, paused: false } : null;
  }
  async function reserve(raw: Intent, rawOrigin?: OperationOrigin, control?: { at: string; assertCurrent(): void }): Promise<Reservation> {
    const intent = decode(IntentSchema, raw, 'jessica_intent_invalid');
    const origin = rawOrigin === undefined ? undefined : structuredClone(decode(OperationOriginSchema, rawOrigin, 'jessica_origin_invalid'));
    if (origin) validateOrigin(origin, intent.requestEpoch, intent.requesterId, intent.plan);
    // Observe before history: finalization that creates history must invalidate this CAS.
    const observed = await store.observe(DEVICE_KEY);
    const current = device(observed.value);
    const completed = await history(intent.requestKey);
    if (completed) return { kind: 'completed', active: null, completed };
    if (current.active) return { kind: current.active.requestKey === intent.requestKey ? 'duplicate' : 'conflict', active: current.active, completed: null };
    if (intent.plan.controlOf) {
      const target = await controlTarget();
      if (!control || !store.compareAndSetAuthorized || !origin || !target || !matchesControl(target.binding, intent.plan) || target.paused !== !!intent.plan.fromPause ||
          target.paused && intent.plan.operation === 'pause' || !isDeepStrictEqual(current.resource.owner, target.binding.owner))
        return { kind: 'busy', active: null, completed: null };
      const generation = current.resource.generation;
      const active: Active = { ...intent, resourceGeneration: generation, revision: 1, phase: 'dispatching',
        dispatch:'unknown', dispatchStartedAt:control.at };
      const owner = { requestKey: intent.requestKey, operationId: intent.operationId, requestEpoch: intent.requestEpoch, requesterId: intent.requesterId, generation };
      const next = device({ version: '9', active, resource: { ...current.resource,
        inFlight:{requestKey:active.requestKey,operationId:active.operationId,generation,stepIndex:0} }, cleaning: target.binding,
        correlation: { version: 'cutoff' in origin ? '1' : '2', origin, owner, requestHash: intent.requestHash,
          planHash: intent.planHash, plan: intent.plan, createdAt: intent.createdAt } });
      return await store.compareAndSetAuthorized(DEVICE_KEY, observed, next, control.assertCurrent) === 'applied' ? { kind:'reserved', active, completed:null } :
        { kind:'conflict', active:null, completed:null };
    }
    if (control || current.resource.owner) return { kind: 'busy', active: null, completed: null };
    if (intent.plan.operation === 'station') {
      if (!origin || 'cutoff' in origin || !intent.plan.underTestId) throw new Error('Jessica action requires a current input and trial');
      // A spent trial must never reserve an idle device.
      if (!await claimUnderTest(intent.plan.underTestId,intent.requestKey,intent.operationId,new Date(intent.createdAt)))
        return { kind:'conflict', active:null, completed:null };
    }
    if (current.version !== '2' && origin === undefined) throw new Error('Jessica operation origin required after correlated-state activation');
    if (current.resource.generation === Number.MAX_SAFE_INTEGER) throw new Error('Jessica resource generation exhausted');
    const generation = current.resource.generation + 1;
    const next = { ...intent, resourceGeneration: generation, revision: 0 };
    const owner = { requestKey: intent.requestKey, operationId: intent.operationId, requestEpoch: intent.requestEpoch, requesterId: intent.requesterId, generation };
    const binding: OperationCorrelation | null = origin === undefined ? null : decode(CorrelationSchema, { version: 'cutoff' in origin ? '1' : '2', origin, owner: structuredClone(owner),
      requestHash: intent.requestHash, planHash: intent.planHash, plan: structuredClone(intent.plan), createdAt: intent.createdAt }, 'jessica_correlation_invalid');
    if (binding) validateCorrelation(binding);
    const updated = { active: next, resource: { generation, owner, inFlight: null, uncertain: false } };
    const candidate: Device = current.version === '5' || binding?.version === '2' ? { ...updated, version: '5', correlation: binding, completion: null } : current.version === '4' ? { ...updated, version: '4', correlation: binding, completion: null } :
      binding || current.version !== '2' ? { ...updated, version: '3', correlation: binding } : { ...updated, version: '2' };
    device(candidate);
    const write = await store.compareAndSet(DEVICE_KEY, observed, candidate);
    return write === 'applied' ? { kind: 'reserved', active: next, completed: null } : { kind: 'conflict', active: null, completed: null };
  }
  async function change(expected: Active, transform: (current: Device, found: Active) => Device | null, guard?: () => void): Promise<Transition> {
    const observed = await store.observe(DEVICE_KEY);
    const current = device(observed.value);
    const found = current.active;
    if (!found || !owns(current, expected) || !matchesSnapshot(expected, found) || found.revision === Number.MAX_SAFE_INTEGER) return { changed: false, active: found };
    const next = transform(current, found);
    if (next === null) return { changed: false, active: found };
    device(next);
    if (guard && !store.compareAndSetAuthorized) throw new Error('Jessica guarded state write unavailable');
    const write = guard ? await store.compareAndSetAuthorized!(DEVICE_KEY, observed, next, guard) :
      await store.compareAndSet(DEVICE_KEY, observed, next);
    return write === 'applied' ? { changed: true, active: next.active } : { changed: false, active: await active() };
  }
  async function transition(expected: Active, phases: readonly Active['phase'][], update: (value: Active) => Active | null, guard?: () => void): Promise<Transition> {
    return change(expected, (current, found) => {
      if (!phases.includes(found.phase) || found.phase === 'dispatching' && current.resource.inFlight !== null) return null;
      const next = update(structuredClone(found));
      if (current.resource.inFlight !== null && (next === null || ['prepared', 'terminal'].includes(next.phase) || next.stepIndex !== found.stepIndex)) return null;
      if (next !== null && !matchesOperation(found, next)) throw new Error('Jessica operation owner cannot change');
      return { ...current, active: next === null ? null : { ...next, revision: found.revision + 1 },
        resource: { ...current.resource, uncertain: current.resource.uncertain || next?.phase === 'uncertain' } };
    }, guard);
  }
  async function claimMutation(expected: Active, now: Date): Promise<Transition> {
    return change(expected, (current, found) => found.phase !== 'prepared' || current.resource.inFlight !== null || current.resource.uncertain ? null :
      { ...current, active: { ...found, revision: found.revision + 1, phase: 'dispatching', dispatch: 'unknown', dispatchStartedAt: now.toISOString() },
        resource: { ...current.resource, inFlight: { requestKey: found.requestKey, operationId: found.operationId, generation: found.resourceGeneration, stepIndex: found.stepIndex } } });
  }
  async function mutationCurrent(expected: Active): Promise<boolean> {
    const current = await read();
    return owns(current, expected) && matchesSnapshot(expected, current.active) && current.active?.phase === 'dispatching' &&
      sameMutation(current.resource.inFlight, expected) && !current.resource.uncertain;
  }
  async function settleMutation(expected: Active, accepted: boolean): Promise<Transition> {
    return change(expected, (current, found) => found.phase !== 'dispatching' || !sameMutation(current.resource.inFlight, expected) ? null :
      { ...current, active: { ...found, revision: found.revision + 1, phase: 'verifying', dispatch: accepted ? 'accepted' : 'unknown' },
        resource: { ...current.resource, inFlight: accepted ? null : current.resource.inFlight, uncertain: current.resource.uncertain || !accepted } });
  }
  async function releaseResource(owner: Owner, evidence: unknown): Promise<boolean> {
    const observed = await store.observe(DEVICE_KEY);
    const current = device(observed.value);
    if (current.version === '8' || current.version === '9' || current.version !== '2' && current.correlation?.plan.profile) return false;
    const retained = current.resource.owner;
    if (!retained || current.active || current.resource.inFlight || retained.requestKey !== owner.requestKey ||
      retained.operationId !== owner.operationId || retained.requestEpoch !== owner.requestEpoch || retained.requesterId !== owner.requesterId || retained.generation !== owner.generation ||
      verifyRelease(structuredClone(owner), structuredClone(evidence)) !== true) return false;
    // This source slice does not define physical release or completion delivery.
    if ((current.version === '4' || current.version === '5') && current.completion !== null) return false;
    // Archive must precede custody release. A release predicate cannot discard
    // the original operation/notification correlation.
    if (current.version !== '2' && current.correlation !== null) {
      const index = decode(IndexSchema, await store.lookup(`operation:${owner.operationId}`), 'jessica_index_invalid');
      if (index.version === '1' || index.operationId !== owner.operationId || !isDeepStrictEqual(index.correlation, current.correlation)) return false;
    }
    const released = { ...current, resource: { ...current.resource, owner: null, uncertain: false } };
    return await store.compareAndSet(DEVICE_KEY, observed, current.version === '5' ? { ...released, version: '5', correlation: null, completion: null } : current.version === '4' ? { ...released, version: '4', correlation: null, completion: null } :
      current.version !== '2' ? { ...released, version: '3', correlation: null } : released) === 'applied';
  }
  async function finish(expected: Active, result: Result, guard?: () => void): Promise<Result> {
    const retained = await history(expected.requestKey);
    let current = await active();
    if (retained) {
      if (retained.requestHash !== expected.requestHash || retained.planHash !== expected.planHash) throw new Error('Jessica request epoch outcome conflict');
      if (!matchesOperation(expected, current) || current?.phase !== 'terminal') return retained.result;
    }
    if (!current || !matchesOperation(expected, current)) throw new Error('Jessica ownership changed before finalization');
    if ((await resource()).inFlight !== null) throw new Error('Jessica dispatch requires reconciliation');
    if (current.phase !== 'terminal') {
      decode(ResultSchema, result, 'jessica_terminal_result_invalid');
      if ((current.plan.controlOf || current.plan.operation === 'station') && result.status === 'success' && !guard) throw new Error('Jessica control witness unavailable');
      const moved = await transition(expected, ['prepared', 'dispatching', 'verifying', 'uncertain'], value => ({ ...value, phase: 'terminal', result }), guard);
      current = moved.active;
    }
    if (!current || current.phase !== 'terminal' || !current.result || !matchesOperation(expected, current)) throw new Error('Jessica terminal state is invalid');
    const retainedDevice = await read();
    if (!matchesSnapshot(current, retainedDevice.active)) throw new Error('Jessica ownership changed before correlation archival');
    const binding = retainedDevice.version !== '2' ? retainedDevice.correlation : null;
    const index: Static<typeof IndexSchema> = binding === null ? { version: '1', operationId: current.operationId, result: current.result } :
      decode(IndexSchema, { version: binding.version === '2' ? '3' : '2', operationId: current.operationId, result: current.result, correlation: binding }, 'jessica_index_invalid');
    if (!await store.registerIfAbsent(`operation:${current.operationId}`, index) &&
      JSON.stringify(await store.lookup(`operation:${current.operationId}`)) !== JSON.stringify(index)) throw new Error('Jessica operation index conflict');
    const record: History = { version: '1', requestHash: expected.requestHash, planHash: expected.planHash, result: current.result };
    if (!await store.registerIfAbsent(`request:${expected.requestKey}`, record)) {
      const existing = await history(expected.requestKey);
      if (!existing || existing.requestHash !== record.requestHash || existing.planHash !== record.planHash || JSON.stringify(existing.result) !== JSON.stringify(record.result)) throw new Error('Jessica request history conflict');
    }
    await transition(current, ['terminal'], () => null);
    return record.result;
  }
  return Object.freeze({ active, resource, history, operation, correlation, deliverySummary, controlTarget, reserve, transition, finish, claimUnderTest,
    prepareFault, archiveFault, advisory, completionCandidate, claimCompletion, completionCurrent, commitNotification, archiveDelivery, releaseSettled, matchesSnapshot, matchesOperation, claimMutation, mutationCurrent, settleMutation, releaseResource });
}
export type OperationState = ReturnType<typeof createOperationState>;
