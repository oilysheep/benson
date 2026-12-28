import type { OpenClawPluginApi, OpenClawPluginService } from 'openclaw/plugin-sdk/plugin-entry';
import type { StateRecords, OperationCorrelation } from '../../../../../agents/jessica-vacuum/lib/operation-state.js';
import type { Policy, Preferences, StationAction } from '../../../../../agents/jessica-vacuum/lib/schemas.js';
import type { JessicaMeaning } from '../../../../../agents/jessica-vacuum/lib/task.js';
import { decode, plain } from '../../../benson-routing/core/value.js';
import { Check } from 'typebox/value';
import assert from 'node:assert/strict';
import test, { after, type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
// Select the disposable native state/config before loading the SDK.
const isolated = mkdtempSync(join(tmpdir(), 'benson-g5-sdk-'));
process.env.OPENCLAW_STATE_DIR = isolated;
process.env.OPENCLAW_CONFIG_PATH = join(isolated, 'openclaw.json');
process.env.OPENCLAW_HOME = isolated;
after(() => rmSync(isolated, { recursive: true, force: true }));
const hookModule: string = 'openclaw/plugin-sdk/hook-runtime';
const hooks: unknown = await import(hookModule);
assert(plain(hooks) && typeof hooks.initializeGlobalHookRunner === 'function' && typeof hooks.resetGlobalHookRunner === 'function');
const { initializeGlobalHookRunner, resetGlobalHookRunner } = hooks;
const { sendDurableMessageBatch } = await import('openclaw/plugin-sdk/channel-outbound');
const storeModule: string = 'openclaw/plugin-sdk/plugin-state-store-runtime';
const nativeStore: unknown = await import(storeModule);
assert(plain(nativeStore) && typeof nativeStore.createPluginStateKeyedStore === 'function');
const { createPluginStateKeyedStore } = nativeStore;
const { createRoutingEntry } = await import('../../../benson-routing/src/index.js');
const { currentNativeTurn } = await import('../../../benson-routing/adapters/openclaw/response.js');
const { unitToolEvidence } = await import('../../../benson-routing/tests/fixtures/tool-evidence.js');
const { createReminderTaskToolFactory } = await import('../../benson-reminder-tool/src/tool.js');
const { loadIdentityContract } = await import('../../../../../agents/reminder-service/lib/identity.js');
const { default: shippedEntry, createJessicaToolEntry } = await import('../src/index.js');
const { allowReadProjections, fixture, profileFixture, deviceSettings } = await import('./fixtures/domain-state.js');
const { createHaDevice } = await import('../../../../../agents/jessica-vacuum/lib/adapters/ha-device.js');
const { createNativeJessicaState } = await import('../src/state.js');
const { createOperationState, JESSICA_STATE_OPTIONS, planStoppedJessicaRelease, DURABLE_COMPLETION_CONTRACT } = await import('../../../../../agents/jessica-vacuum/lib/operation-state.js');
const { createJessicaCompositeSource, COMPLETION_HISTORY_ENTITY, JessicaCompletionReadinessSchema } = await import('../../../../../agents/jessica-vacuum/lib/ha-read.js');
const { loadRegistry } = await import('../../../../../agents/jessica-vacuum/lib/registry.js');

const { outbound } = await import('./fixtures/notification-provider.js');
// The same text-only provider supports interactive durable delivery and
// live-only notification attempts through the registered channel adapter.
const provider = join(isolated, 'whatsapp-provider');
mkdirSync(provider);
writeFileSync(join(provider, 'package.json'), JSON.stringify({ name: 'offline-whatsapp', version: '1.0.0',
  type: 'module', openclaw: { extensions: ['./index.js'] } }));
writeFileSync(join(provider, 'openclaw.plugin.json'), JSON.stringify({ id: 'whatsapp', channels: ['whatsapp'],
  configSchema: { type: 'object', properties: { dir: { type: 'string' }, expectedPeer: { type: 'string' } }, additionalProperties: false } }));
copyFileSync(new URL('./fixtures/notification-provider.js', import.meta.url), join(provider, 'index.js'));

const target = '+12025550101', accountId = 'offline-account', subject = 'oren';
const request = 'נקה את שירותי האורחים', startText = 'ג׳סיקה קיבלה את המשימה לנקות את שירותי האורחים.';
const endText = 'לפי נתוני הניקוי, ג׳סיקה סיימה לנקות את שירותי האורחים.';
const sessionKey = 'agent:main:whatsapp:direct:offline', entity = 'vacuum.jesica_jesica';
const iso = () => new Date().toISOString();

type Host = NonNullable<Parameters<typeof createJessicaToolEntry>[0]>;
type IO = NonNullable<Host['completionIO']>;
type Observed = Parameters<NonNullable<IO['observe']>>[0];
function factData(value: Observed): Record<string, unknown> {
  const data = value.facts.data;
  assert(plain(data));
  return data;
}
type Grant = { authorityRef: string; authorityRevision: string; expiresAt: number };
type Config = { completionAuthority?: { subject: string; sourceRef: string; notify: Grant; reconcile?: Grant; family?: { subject: string; notify: Grant; reconcile: Grant }[] } };
type Session = { correlation: Extract<OperationCorrelation,{version:'2'}>; segment: number; dispatchedAt: string; published?: boolean; startAt?: string };
type Fields = Record<string, unknown>;
type ReadView = { schemaVersion: number; facts: Fields };
type ChildReply = { read: string; window?: 'today'|'recent'; receiptWindow?: 'today'|'recent';
  detail?: 'location'|'map'|'backups'|'schedules'; receiptDetail?: 'location'|'map';
  report: Fields | ((view: ReadView) => unknown); extraRead?: string; deniedDetails?: readonly string[] };
function finalReport(facts: Fields) {
  return { schemaVersion:6, kind:'domain-task', facts,
    userResponse:{state:'unavailable',reason:{code:'DOMAIN_RENDERING_REQUIRED',detail:'Render verified domain facts.'}} };
}
const readAnswer = (view: ReadView) => finalReport(view.facts);
function proposal(read: string, operation: JessicaMeaning['operation'], decision: JessicaMeaning['data']['decision'],
  ...parts: (readonly [JessicaMeaning['data']['parts'][number]['role'],string])[]) {
  return { read, report: finalReport({ domain:'jessica-vacuum', domainSchemaVersion:'1',
    operation, status:'partial', verified:false, verificationScope:[], data:{ decision, parts:parts.map(([role,text])=>({role,text})) },
    warnings:[], error:null, effects:[], uncertainty:[], pendingContext:null }) };
}
type Controls = { loseStartAck?: boolean; controlFault?: 'missing' | 'replacement' | 'expire'; lockedRoute?: boolean; resetRoute?: boolean; editBetweenWrites?: boolean; loseRestoreAck?: boolean; editDuringRestore?: boolean; ready: boolean | 'stale' | 'revoke-during-read'; proof: boolean; duringRead?: () => void; duringDock?: () => void; duringStop?: () => void; historyOffset?: number } &
  Partial<Record<'omitTaskEvents' | 'preServiceTask' | 'resetProgress' | 'remapRoom' | 'extraRow' | 'rewriteRow' | 'republish' | 'omitDock' | 'dockFirst' | 'sensorTimeout', boolean>> &
  Partial<Record<'progressFields' | 'returningFields' | 'dockFields' | 'terminalFields' | 'rowFields',Fields>> &
  { sensors?: Fields[]; pending?: Fields | null; selection?: {id:string; fault:'duplicate' | 'missing'} };

function dockState(at: string, controls: Pick<Controls,'ready'|'dockFields'>) {
  return { entity_id: entity, state: controls.ready === false ? 'cleaning' : 'docked', last_updated: at, attributes: { selected_map_id: 1, has_error: false,
    error: 'No error', docked: true, task_status_device_observation: { value: 0, source_read_at: at }, active_segments: null,
    cleaning_paused: 0, schedule: [], started: false, paused: false, running: false, returning: false,
    washing: !controls.ready, washing_paused: false, drying: false, returning_to_wash: false, returning_to_wash_paused: false,
    returning_paused: false, scheduled_clean: false, ...controls.dockFields } };
}

// Only the host I/O ports are fixtures. Register the ordinary entries, execute their
// native callbacks, and reopen the pinned SDK store for each durable-state assertion.
async function setup(t: TestContext, { station, readProjections, warnings, allowRelease = true, configure, startService = true, useShippedEntry = false, qualified = true, pair = false, reviewedSet, room = 'guest_bathroom', stopTrial = false, profile = false, initialWetness = pair ? 25 : 14, home = false, denyNotify = false, expectedPeer = target }: { station?:Exclude<StationAction,'stop_drying'>; readProjections?:string[]; warnings?:'read'|'notify'; expectedPeer?: string; pair?: boolean; reviewedSet?: { rooms: string[]; controls: boolean }; room?: string; stopTrial?: boolean; profile?: boolean | 'suction' | 'verified' | { preferences: Preferences; maxDispatches: number }; initialWetness?: number; home?: boolean; denyNotify?: boolean; allowRelease?: boolean; configure?: (config: Config) => void; startService?: boolean; useShippedEntry?: boolean; qualified?:boolean } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const dir = mkdtempSync(join(isolated, 'domain-'));
  const registered = { hooks: [], typedHooks: [] as {hookName: string; pluginId: string; handler():void}[], plugins: [] };
  initializeGlobalHookRunner(registered);
  t.after(() => { resetGlobalHookRunner(); });
  const messages = () => existsSync(join(dir, 'messages')) ? readFileSync(join(dir, 'messages'), 'utf8').trim().split('\n').map(x => JSON.parse(x)) : [];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lifetime = new AbortController(), hooks = new Map(), tools = new Map();
  const f = fixture('.', () => new Date()), device = structuredClone(f.evidence);
  const ha = station || typeof profile === 'object' || profile === 'verified' || reviewedSet && !reviewedSet.controls
    ? profileFixture(false, f, () => t.mock.timers.tick(10)) : undefined;
  const sessions: Session[] = [], serviceFailures: string[] = [], controls: Controls = { ready: true, proof: true };
  const historyEntity = 'sensor.jesica_cleaning_history', alias = 'vacuum.jesica';
  let binding: { createTurn(input: unknown): {
    resolve(prepare: () => Promise<unknown>, invocation: unknown): Promise<unknown>;
    beforeNativeDeliver(value: unknown, info: { kind: 'final' }): { text: string } | null
  } } | undefined;
  let service: OpenClawPluginService | undefined, socket: Socket,
    expectedAt:string | undefined, nextResult: PromiseWithResolvers<Observed> | undefined, selected: Session, terminalAt: string;
  const policy = f.policy as Policy;
  if (denyNotify) policy.rules = policy.rules.filter(rule => rule.subject !== 'ilana' || rule.actionClass !== 'notify');
  const segments = reviewedSet ? reviewedSet.rooms.map(slug => f.registry.rooms.find(r => r.slug === slug)!.segmentId)
    : home ? [] : pair ? profile ? [10,7] : [8,7] : [f.registry.rooms.find(r => r.slug === room)!.segmentId];
  const segment = segments[0] ?? 0;
  const subjects = policy.rules.filter(rule => rule.actionClass === 'read').map(rule => rule.subject);
  const roster = { accountId, trustedRequesterIds: subjects, recipients: subjects.map((id, i) => ({
    id, type: 'person', channel: 'whatsapp', to: id === subject ? target : '+1202555020' + i })) };
  const writePolicy = (value: unknown) => writeFileSync(join(dir, 'policy.v2.json'), JSON.stringify(value));
  let suction = 'quiet', route = 'standard', updated = iso(), wetness = initialWetness, wetAt = iso();
  const geometry = 'a'.repeat(64);
  if (reviewedSet) {
    if (reviewedSet.controls) {
      for (const name of ['clean_multi_room','pause','dock']) {
        const cap = f.registry.capabilities.find(item => item.name === name)!;
        (cap.verifiedRoomSets ??= []).push({rooms:reviewedSet.rooms, observedAt:iso(), provenance:'simulated'});
      }
    } else Object.assign(f.registry.capabilities.find(cap => cap.name === 'clean_reviewed_rooms')!, {
      support:'verified', observedAt:iso() });
    writeFileSync(join(dir,'registry.v1.json'),JSON.stringify(f.registry));
  } else if (stopTrial && home) {
    Object.assign(f.registry.capabilities.find(cap => cap.name === 'clean_home')!, {
      support:'verified', observedAt:iso(), reviewedGeometrySha256:geometry });
    f.registry.underTest = { id:'home-stop-test', subject, capability:'stop', reviewedGeometrySha256:geometry,
      maxDispatches:1, expiresAt:new Date(Date.now()+900_000).toISOString() };
    writeFileSync(join(dir,'registry.v1.json'),JSON.stringify(f.registry));
  } else if (stopTrial) {
    f.registry.underTest = { id:'stop-test', subject, rooms:['living_room','hallway'], owned:true, capability:'stop',
      maxDispatches:1, expiresAt:new Date(Date.now()+900_000).toISOString() };
    writeFileSync(join(dir,'registry.v1.json'),JSON.stringify(f.registry));
  } else if (home) {
    f.registry.underTest = { id:'home-test', subject, capability:'clean_home', reviewedGeometrySha256:geometry,
      maxDispatches:1, expiresAt:new Date(Date.now()+900_000).toISOString() };
    writeFileSync(join(dir,'registry.v1.json'),JSON.stringify(f.registry));
  }
  if (profile === 'verified') {
    Object.assign(f.registry.capabilities.find(cap => cap.name === 'clean_profiles')!, {support:'verified', observedAt:iso()});
    writeFileSync(join(dir,'registry.v1.json'),JSON.stringify(f.registry));
  } else if (profile) {
    f.registry.underTest = { id:'profile-test', subject, rooms:pair ? [room,'hallway'] : [room], capability:'clean_profiles',
      ...(typeof profile === 'object' ? profile : { preferences:profile === 'suction' ? {lifetime:'temporary',suction:'standard'} : pair ? {lifetime:'temporary',mode:'sweeping_and_mopping',suction:'strong',wetness:20,route:'standard'} : {lifetime:'temporary', route:'quick',wetness:20}, maxDispatches:5 }),
      expiresAt:new Date(Date.now()+900_000).toISOString() };
    writeFileSync(join(dir,'registry.v1.json'),JSON.stringify(f.registry));
  }
  if (station) {
    f.registry.underTest = {id:'station-test',subject,capability:'station_action',action:station,
      maxDispatches:station==='start_drying'?2:1,expiresAt:new Date(Date.now()+900_000).toISOString()};
    writeFileSync(join(dir,'registry.v1.json'),JSON.stringify(f.registry));
  }
  if (readProjections) {
    allowReadProjections(f, ...readProjections);
    writeFileSync(join(dir,'registry.v1.json'),JSON.stringify(f.registry));
  }
  writePolicy(policy);
  writeFileSync(join(dir, 'recipients.json'), JSON.stringify(roster));
  // One disposable SDK database, independent namespaces below its per-process writer limit.
  const open = (options: typeof JESSICA_STATE_OPTIONS) => createPluginStateKeyedStore('benson-jessica-tool', {
    ...options, namespace: options.namespace + '-' + basename(dir).toLowerCase(), env: process.env });
  const lookup = async <K extends keyof StateRecords>(key: K) => {
    const value = await open(JESSICA_STATE_OPTIONS).lookup(key);
    assert(plain(value), 'missing native state row ' + key);
    return value as StateRecords[K];
  };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const id = shippedEntry.id!, expiresAt = Date.now() + 1_800_000;
  const pluginConfig: Config = { completionAuthority: { subject, sourceRef: 'offline-ha',
    notify: { authorityRef: 'offline-notify', authorityRevision: '1', expiresAt },
    ...(allowRelease ? { reconcile: { authorityRef: 'offline-release', authorityRevision: '1', expiresAt } } : {}) } };
  configure?.(pluginConfig);
  const pluginRoot = resolve(import.meta.dirname,'..');
  const routingConfig = warnings ? {knownEventAuthority:{subject:'observer',sourceRef:'offline-ha',
    authorityRef:'offline-read',authorityRevision:'1',expiresAt,...warnings==='notify'?{faultNotify:{
      subject:'oren',authorityRef:'offline-fault',authorityRevision:'1',expiresAt}}:{}}} : {};
  let eventBinding:unknown;
  const cfg = { agents:{entries:{'jessica-vacuum':{workspace:dir,agentDir:join(dir,'agent')}}},
    plugins: { enabled: true, allow: ['whatsapp', 'benson-routing', id], load: { paths: [provider, pluginRoot] },
    entries: { 'benson-routing':{enabled:true,config:routingConfig}, whatsapp: { enabled: true, config: { dir, expectedPeer } }, [id]: { enabled: true, config: pluginConfig } } }, channels: { whatsapp: { enabled:true, accounts:{[accountId]:{enabled:true}}, allowFrom:[expectedPeer] } } };
  let publishedConfig = cfg;
  function publish(change: (entry: {config: Config}) => void) { const next = structuredClone(publishedConfig); change(next.plugins.entries[id]! as {config: Config}); publishedConfig = next; }
  // Stand in only for the native model and sealed observation ports. The
  // registered child read, collector, Completion and effect path are real.
  type Child = {agentId:string;runId:string;sessionKey:string;sessionId:string};
  const runs: string[] = [];
  let childReply: ChildReply | undefined, original: string, observerUnavailable = false;
  let taskResult: Observed;
  let format: unknown;
  let runEmbeddedAgent: (params: Child & {prompt:string; requesterDelegation:Fields;sessionPersistence:string;
    streamParams?: { responseFormat?: unknown }}) => Promise<void>;
  const observeExecution: NonNullable<Host['observeExecution']> = async (key, assertCurrent) => {
    if (observerUnavailable) throw Error('offline observer unavailable');
    let child: Child, evidence: ReturnType<typeof unitToolEvidence>, text:string;
    runEmbeddedAgent = async ({prompt, requesterDelegation, sessionPersistence, agentId, runId, sessionKey, sessionId, streamParams}) => {
      format = streamParams?.responseFormat;
      assert(childReply); assertCurrent();
      assert.equal(JSON.parse(prompt).request, original);
      assert.equal(sessionPersistence,'detached'); assert.equal(key,sessionKey); assert(!runs.includes(runId));
      runs.push(runId);
      child = {agentId,runId,sessionKey,sessionId};
      const ctx = {...child,delegatedRequester:{...requesterDelegation,child},assertInvocationCurrent:assertCurrent};
      assert.equal(tools.get('jessica_execute').create(ctx),null);
      const name = 'jessica_read', calls = [], requests = [{operation:childReply.read,
        ...childReply.window ? {window:childReply.window} : {},
        ...childReply.detail ? {detail:childReply.detail} : {}}];
      if (childReply.extraRead) requests.push({operation:childReply.extraRead});
      const readTool = tools.get(name).create(ctx);
      for (const detail of childReply.deniedDetails ?? []) {
        assert(!Check(readTool.parameters, { operation: childReply.read, detail }), `Unavailable ${detail} detail was advertised`);
      }
      for (const [index,request] of requests.entries()) {
        const callId = 'read-'+runId+'-'+index;
        assert(Check(readTool.parameters, request));
        const value = await readTool.execute(callId,request,lifetime.signal);
        calls.push({tool:{callId,name},after:{value}});
      }
      const { receiptWindow, receiptDetail } = childReply;
      evidence = unitToolEvidence({binding:child,preceding:calls},(_,index)=>({
        ...requests[index]!, ...receiptWindow ? {window:receiptWindow} : {}, ...receiptDetail ? {detail:receiptDetail} : {} }));
      const { report } = childReply;
      if (typeof report === 'function') {
        const result = calls[0]!.after.value;
        const view = JSON.parse(result.content[0].text);
        assert.equal(result.details.schemaVersion,'1');
        assert.equal(view.schemaVersion,2);
        assert.equal(view.facts.operation,childReply.read);
        assert.deepEqual(view.facts.verificationScope,[childReply.read + '_read']);
        text = JSON.stringify(report(view));
      } else text = JSON.stringify(report);
    };
    return { async waitForSettlement() {}, inspectIdentity(runId) { assert.equal(runId,child.runId); return child; },
      evidence() { assertCurrent(); return evidence; },
      terminal(runId) { return {runId,sessionKey:key,sessionId:child.sessionId,success:true,
        messages:[{role:'assistant',stopReason:'stop',content:[{type:'text',text}]}]}; },
      close() { assertCurrent(); }, dispose() {} };
  };
  const api = { config: cfg, get pluginConfig() { return publishedConfig.plugins.entries[id]?.config; }, registrationMode: 'full', logger,
    lifecycle: { signal: lifetime.signal, runInBackgroundContext: (run:()=>unknown) => run(),
      onDispose(fn: () => void) { lifetime.signal.addEventListener('abort', fn, { once: true }); } },
    resolvePath(path: string) {
      if (path.endsWith('manifest.json')) return resolve('integrations/openclaw/patches/tool-execution-receipts/manifest.json');
      if (path.endsWith('registry.v1.json')) return station || readProjections || profile || home || stopTrial || reviewedSet ? join(dir,'registry.v1.json') : resolve('agents/jessica-vacuum/config/registry.v1.json');
      assert(['recipients.json', 'policy.v2.json'].includes(basename(path))); return join(dir, basename(path));
    },
    runtime: { agent:{resolveAgentTimeoutMs:()=>30_000,runEmbeddedAgent:(params:Parameters<typeof runEmbeddedAgent>[0])=>runEmbeddedAgent(params)},
      config: { current(options?: {clone?: boolean}) { return options?.clone ? structuredClone(publishedConfig) : publishedConfig; } }, state: { openKeyedStore: open }, channel: {
      outbound:{ async loadAdapter(channel:string) { assert.equal(channel,'whatsapp'); return qualified ? outbound : {...outbound}; } },
      runtimeContexts: {
      get(key:{channelId:string;accountId:string}) { return key.channelId==='ha'?(key.accountId===id?eventBinding:undefined):binding; },
      register({context,channelId}: {context: NonNullable<typeof binding>;channelId:string}) {
        if(channelId==='ha') {assert.equal(eventBinding,undefined);eventBinding=context;return {dispose(){eventBinding=undefined;}};}
        assert.equal(binding, undefined); binding = context; return { dispose() { binding = undefined; } }; } } } },
    on(name: string, fn: (...args: unknown[]) => unknown) { hooks.set(name, [...(hooks.get(name) ?? []), fn]); },
    registerTool(factory: unknown, { name }: { name: string }) { tools.set(name, factory); },
    registerService(value: NonNullable<typeof service>) { assert.equal(service, undefined); service = value; } };
  class Socket extends EventEmitter {
    constructor() { super(); socket = this; setImmediate(() => this.frame({ type: 'auth_required' })); }
    send(raw: string, cb: () => void) {
      const command = JSON.parse(raw); cb();
      if (command.type === 'auth') queueMicrotask(() => this.frame({ type: 'auth_ok' }));
      else { assert.equal(command.type, 'subscribe_events'); assert.equal(command.event_type, ['state_changed', 'dreame_vacuum_task_status', 'call_service'][command.id - 1]);
        queueMicrotask(() => this.frame({ type: 'result', id: command.id, success: true, result: null })); }
    }
    frame(value: unknown) { this.emit('message', Buffer.from(JSON.stringify(value)), false); }
    terminate() { this.emit('close'); }
  }
  let notice:PromiseWithResolvers<Observed> | undefined, noticeAt: string;
  function frame(id: number, event_type: string, data: unknown, at = iso(), context?: unknown) {
    socket.frame({ type: 'event', id, event: { event_type, time_fired: at, data, ...(context ? { context } : {}) } });
  }
  function stateFrame(state: {entity_id: string} & Fields, old_state?: Fields) {
    frame(1, 'state_changed', { entity_id: state.entity_id, old_state, new_state: state });
  }
  function taskFrame(status: string, completed: boolean, segment: number, extra?: Fields) {
    frame(2, 'dreame_vacuum_task_status', { entity_id: alias, did: 'offline-device', status, completed,
      active_segments: segments.length === 1 ? [segment] : segments, mop_pad: true, cleaning_mode: 'SWEEPING', ...extra });
  }
  function serviceFrame(service: string, data: Fields, domain = home ? 'vacuum' : 'dreame_vacuum') {
    frame(3, 'call_service', { domain, service, service_data: data }, iso(), { user_id: 'offline-user', parent_id: null });
  }
  const historyRows = new Map();
  function writeRow(timestamp: number, extra: Fields = {}) {
    const row = { timestamp, cleaned_area: '1 m²', cleaning_time: '3 min', status: home ? 'Cleaning' : 'Room cleaning', completed: true, ...extra };
    historyRows.set(timestamp, Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined)));
  }
  writeRow(Math.floor(Date.now() / 1000) - 3600);
  let published = iso();
  function historyState() {
    const attrs: Fields = {};
    for (const [key, row] of historyRows) {
      const label = new Date(key * 1000).toISOString().slice(0,16).replace('T',' ');
      attrs[label] = row;
    }
    return { entity_id: historyEntity, state: new Date(Math.max(...historyRows.keys()) * 1000).toISOString(), last_updated: published, attributes: attrs };
  }
  const idleState = (at: string) => dockState(at, controls);
  let restores = 0, interrupted = false, statusReads = 0, beforeClean = 0;
  const calls = { sockets: 0, credentials: 0 };
  const completionIO: IO = { async loadSocket() { calls.sockets++; return Socket as unknown as Awaited<ReturnType<NonNullable<IO['loadSocket']>>>; }, async readCredential() { calls.credentials++; return 'synthetic-only'; },
    observe(value) {
      if (value.operation === 'device_fault' && factData(value).observedAt === noticeAt) notice?.resolve(value);
      if((value.operation==='clean_completion'||value.operation==='station_completion') && (!expectedAt || value.evidence.observations[0]?.observedAt===expectedAt))
        nextResult?.resolve(value);
    }, transport: {
    async post(path, input, guard) {
      if (!ha) { await guard.assertMutationCurrent(); guard.assertCurrent(); }
      restores++;
      assert.equal(messages().length,beforeClean + (interrupted ? 4 : warnings==='notify'?3:2));
      t.mock.timers.tick(10);
      if (ha) await ha.transport.post(path, input, guard);
      else if (profile === 'suction') {
        assert.equal(path,'/api/services/select/select_option');
        assert.deepEqual(input,{entity_id:'select.jesica_suction_level',option:'quiet'});
        assert.equal(suction,'standard');
        suction = 'quiet'; updated = iso();
      } else if (restores === 1) {
        assert.equal(path,'/api/services/number/set_value');
        assert.deepEqual(input,{entity_id:'number.jesica_wetness_level',value:pair?25:14});
        wetness = initialWetness; wetAt = iso();
      } else {
        assert.equal(path,'/api/services/select/select_option');
        assert.deepEqual(input,{entity_id:'select.jesica_cleaning_route',option:'standard'});
        route = 'standard'; updated = iso();
      }
      const [, , , domain, service] = path.split('/');
      frame(3,'call_service',{domain,service,service_data:input});
      if (restores === 1 && controls.editBetweenWrites)
        frame(3,'call_service',{domain:'select',service:'select_option',service_data:{entity_id:'select.jesica_cleaning_route',option:'standard'}});
      if (controls.loseRestoreAck) throw new Error('lost restoration acknowledgement');
      return { accepted: true };
    },
    async get(path, authority) {
    authority.assertCurrent();
    if (path === '/api/states') {
      statusReads++;
      if (controls.sensorTimeout) throw new DOMException('sensor timeout','TimeoutError');
      return controls.sensors ?? [];
    }
    if (path.endsWith('/' + historyEntity)) return historyState();
    if (path.endsWith('/sensor.jesica_charging_status')) return { entity_id: 'sensor.jesica_charging_status', state: 'charging_completed', last_updated: iso() };
    if (ha && path !== '/api/states/' + entity) return ha.transport.get(path);
    if (profile) {
      const entity_id = basename(path);
      if (entity_id === 'sensor.jesica_task_status') return {entity_id,state:'completed',last_updated:terminalAt ?? iso()};
      if (entity_id === 'select.jesica_cleangenius') return {entity_id,state:'off',attributes:{options:['off']},last_updated:iso()};
      if (entity_id === 'number.jesica_wetness_level') {
        if (controls.editDuringRestore) frame(3,'call_service',{domain:'number',service:'set_value',service_data:{entity_id,value:12}});
        return {entity_id,state:String(wetness),attributes:{min:1,max:32,step:1},last_updated:wetAt};
      }
      if (profile === 'suction') {
        if (entity_id === 'select.jesica_cleaning_mode') return {entity_id,state:'sweeping',attributes:{options:['sweeping']},last_updated:updated};
        if (entity_id === 'select.jesica_suction_level') return {entity_id,state:suction,attributes:{options:['quiet','standard']},last_updated:updated};
      }
      if (pair && entity_id === 'select.jesica_cleaning_mode') return {entity_id,state:'sweeping_and_mopping',attributes:{options:['sweeping_and_mopping']},last_updated:updated,last_changed:updated};
      if (pair && entity_id === 'select.jesica_suction_level') return {entity_id,state:'strong',attributes:{options:['strong']},last_updated:updated};
      if (entity_id === 'select.jesica_cleaning_mode') return {entity_id,state:'mopping',attributes:{options:['mopping']},last_updated:iso()};
      if (entity_id === 'switch.jesica_customized_cleaning') return {entity_id,state:'off',attributes:{},last_updated:iso()};
      if (entity_id === 'select.jesica_cleaning_route') return {entity_id,state:route,attributes:{options:['standard','quick']},last_updated:updated};
    }
    assert.equal(path, '/api/states/' + entity);
    if (controls.ready === 'revoke-during-read') publish(entry => { delete entry.config.completionAuthority!.reconcile; });
    if (controls.duringRead) { const interrupt = controls.duringRead; delete controls.duringRead; interrupt(); }
    t.mock.timers.tick(10);
    const state = idleState(controls.ready === 'stale' ? terminalAt : iso());
    if (ha) Object.assign(state.attributes,(await ha.transport.get(path)).attributes,{current_segment:null});
    else if (profile) Object.assign(state.attributes,{
      settings_device_observation:{...deviceSettings(iso()),mode:profile==='suction'?'sweeping':pair?'sweeping_and_mopping':'mopping',
        suction:pair?'strong':suction,route,wetness},
      battery:95,...profile==='suction'?{cleaning_mode:'Sweeping',suction_level:suction}:pair?{cleaning_mode:'Sweeping and mopping',suction_level:'Strong'}:{},wetness_level:wetness,current_segment:null,selected_map:device.map!.mapName,
      rooms:{[device.map!.mapName]:device.map!.rooms},shortcuts:Object.fromEntries(device.map!.shortcuts.map(s=>[String(s.id),{id:s.id,map_id:s.mapId,tasks:s.tasks}]))});
    return state;
  } } };
  if (ha) {
    const post = ha.transport.post;
    ha.transport.post = async (path,body,guard) => {
      const result = await post(path,body,guard);
      const [domain,service] = path.split('/').slice(-2);
      if (domain && service && (['select','switch','number'].includes(domain) || service === 'vacuum_set_cleaning_sequence')) {
        assert(plain(body));
        if (domain === 'switch') assert.deepEqual(Object.keys(body),['entity_id']);
        const fault = controls.selection?.id === body.entity_id ? controls.selection?.fault : undefined;
        if (fault !== 'missing') serviceFrame(service,body,domain);
        if (fault === 'duplicate') serviceFrame(service,body,domain);
      }
      return result;
    };
  }
  const dispatched: string[] = [];
  function stationFrame(mode: StationAction|'away'|'idle', publish=true, extra:Fields={}) {
    t.mock.timers.tick(50);
    const at=iso(), away=mode==='clean_tray'||mode==='away', tray=mode==='clean_tray';
    const washing=mode==='wash_pads',drying=mode==='start_drying';
    const attributes={...dockState(at,{ready:true}).attributes,active_segments:[],washing,drying,
      docked:!away, started:tray, task_status_device_observation:{value:tray?27:0,source_read_at:at},
      station_device_observation:{state:tray?30:away?2:washing?9:drying?8:mode==='empty_dust'?22:13,
        charging_status:away?2:3, self_wash_base_status:washing?1:drying?2:0,
        task_status:tray?27:0,error:0,auto_empty_status:mode==='empty_dust'?1:0,source_read_at:at,interlocks_clear:true},...extra};
    Object.assign(ha!.attrs,attributes);
    stationState=tray||washing||drying?'cleaning':away?'idle':'docked';
    if (publish && (tray || mode==='away')) frame(2,'dreame_vacuum_task_status',{
      entity_id:alias,did:'offline-device',status:'IDLE',completed:!tray,mop_pad:true,cleaning_mode:'SWEEPING',
      station_task_transition:tray?[0,27]:[27,0]});
    if (publish) stateFrame({entity_id:entity,state:stationState,last_updated:at,attributes});
  }
  let stationState:string;
  if (station && ha) {
    stationFrame(station==='clean_tray'?'away':'idle',false);
    const {get}=ha.transport;
    ha.transport.get=async path=>{
      const reading=await get(path);
      if (reading.entity_id===entity) {
        reading.state=stationState;
        Object.assign(reading.attributes!,ha.attrs);
      }
      return reading;
    };
    ha.transport.post=async(path,body,guard)=>{
      await guard.assertMutationCurrent(); guard.assertCurrent();
      assert.equal(path,'/api/services/dreame_vacuum/vacuum_station_action');
      const operation=dispatched.length?'stop_drying':station;
      assert.deepEqual(body,{entity_id:entity,operation,expires_at_ms:Date.now()+8000});
      dispatched.push(operation);
      serviceFrame('vacuum_station_action',body as Fields);
      stationFrame(operation);
      if (controls.loseStartAck) throw new Error('lost station acknowledgement');
      return {accepted:true};
    };
  }
  const deviceFor: NonNullable<Host['deviceFor']> = scope => {
    const driver = ha && createHaDevice(ha.transport, scope, f.clock);
    return {
    async read(guard) { if (driver) return driver.read(guard); return { ...structuredClone(device),
      ...(controls.lockedRoute && device.status.state === 'cleaning' ? {lockedProfileSelectors:[{key:'route' as const,segment:null}]} : {}),
      ...(home ? {taskDevice:{value:device.status.state === 'cleaning' ? 1 : 0,sourceReadAt:iso()},
        homeGeometry:{sha256:geometry,mapId:1,deviceMapListReadAt:iso(),savedMapLoadedAt:iso(),
        visibleSegmentIds:f.registry.rooms.filter(r=>r.enabled).map(r=>r.segmentId),hiddenSegmentIds:[3,9,15,17],
        noGoCount:1,noMopCount:0,virtualWallCount:5}} : {}),
      ...(profile && !scope.control ? {settingsReadAt:iso(),profile:{version:'1' as const,preferences:scope.preferences!,
      fields:profile === 'suction' ? [{key:'suction' as const,segment:null,value:'standard',previous:suction,updatedAt:updated}] : [{key:'route' as const,segment:null,value:pair?'standard':'quick',previous:route,updatedAt:updated},
        ...pair ? (['mode','suction'] as const).map(key=>{ const value=key==='mode'?'sweeping_and_mopping':'strong'; return {key,segment:null,value,previous:value,updatedAt:updated}; }) : [],
        {key:'wetness' as const,segment:null,value:20,previous:wetness,updatedAt:wetAt}]}} : {}), map: { ...device.map!, observedAt: iso() } }; },
    async dispatch(step, guard) {
      if (scope.control && controls.controlFault === 'expire') t.mock.timers.tick(900_001);
      if (driver) {
        const result = await driver.dispatch(step,guard);
        if (scope.station || step.kind === 'setting') return result;
        assert(result.accepted);
      } else { await guard.assertMutationCurrent(); guard.assertCurrent(); }
      dispatched.push(step.kind === 'command' ? step.operation : step.name);
      if (step.kind === 'setting' && profile) {
        t.mock.timers.tick(10);
        if (step.name === 'profile' && step.value.key === 'suction') {
          assert.equal(step.value.value,'standard'); assert.equal(suction,'quiet');
          serviceFrame('select_option',{entity_id:'select.jesica_suction_level',option:'standard'},'select');
          suction = 'standard'; updated = iso();
        } else if (step.name === 'profile' && step.value.key === 'wetness') {
          serviceFrame('set_value',{entity_id:'number.jesica_wetness_level',value:20},'number');
          wetness = 20; wetAt = iso();
        } else {
          serviceFrame('select_option',{entity_id:'select.jesica_cleaning_route',option:'quick'},'select');
          route = 'quick'; updated = iso();
        }
        return { accepted: true };
      }
      assert.equal(step.kind, 'command'); assert.deepEqual(scope.segments, segments);
      assert.deepEqual(step.segments, segments);
      const held = await lookup('device:jessica-vacuum');
      t.mock.timers.tick(10);
      assert('correlation' in held && held.correlation?.version === '2');
      if (scope.control) {
        assert.equal(step.operation,scope.control); interrupted = true;
        if (controls.controlFault !== 'missing') frame(3,'call_service',{domain:'vacuum',service:scope.control === 'dock' ? 'return_to_base' : scope.control,
          service_data:{entity_id:entity}},iso(),{user_id:'offline-user',parent_id:null});
        t.mock.timers.tick(10);
        if (controls.controlFault === 'replacement') serviceFrame('start', { entity_id:entity });
        if (scope.control === 'dock') controls.duringDock?.();
        if (scope.control === 'stop') controls.duringStop?.();
        const paused = scope.control === 'pause', stopped = scope.control === 'stop';
        device.status = { observedAt:iso(),sourceUpdatedAt:iso(),state:paused ? 'paused' : stopped ? 'idle' : 'docked',activeSegments:paused ? segments : [],currentSegment:null };
        device.taskDevice = {value:paused ? 8 : 0,sourceReadAt:iso()};
        device.taskStatus = {state:paused ? 'room_cleaning_paused' : 'completed',observedAt:iso(),sourceUpdatedAt:iso()};
        if (!paused && !stopped) device.chargingStatus = {value:'charging',observedAt:iso(),sourceUpdatedAt:iso()};
        return {accepted:true};
      }
      sessions.push({ correlation: held.correlation, segment, dispatchedAt: iso() });
      // The action can outlive the inventory's 60s freshness window. A receipt
      // stays historical evidence and cannot substitute for effect verification.
      beforeClean = messages().length;
      if (controls.loseStartAck) t.mock.timers.tick(61_000);
      if (controls.lockedRoute) updated = iso();
      if (!controls.omitTaskEvents) {
        if (home) serviceFrame('start', {entity_id:entity});
        else {
          const body = ha ? ha.starts.at(-1) : { entity_id: entity, segments: segments.length > 1 ? segments : segment };
          assert(plain(body));
          serviceFrame('vacuum_clean_segment', body);
        }
        taskFrame(home ? 'CLEANING' : 'SEGMENT_CLEANING', false, segment);
      }
      // HA reported a pause with the previous idle sample while entering room cleaning.
      stateFrame({ entity_id: entity, state: 'cleaning', last_updated: iso(), attributes: { has_error: false, selected_map_id: 1,
        active_segments: segments, paused: true, cleaning_paused: 0, started: true, running: false, cleaned_area: 0, cleaning_time: 0,
        task_status_device_observation: { value: 0, source_read_at: new Date(Date.now() - 1000).toISOString() } } });
      device.status = { observedAt: iso(), sourceUpdatedAt: iso(), state: 'cleaning', activeSegments: segments, currentSegment: null };
      device.taskStatus = { state: 'room_cleaning', observedAt: iso(), sourceUpdatedAt: iso() };
      device.taskDevice = { value: 3, sourceReadAt: controls.preServiceTask ? new Date(Date.now()-1).toISOString() : iso() };
      if (controls.loseStartAck) throw Error('lost start acknowledgement');
      return { accepted: true };
    } };
  };
  const plugin = useShippedEntry ? shippedEntry : createJessicaToolEntry({ completionIO, deviceFor, observeExecution });
  const routing = createRoutingEntry(completionIO);
  routing.register!({...api,pluginConfig:routingConfig} as unknown as OpenClawPluginApi);
  plugin.register!(api as unknown as OpenClawPluginApi);
  for (const hook of hooks.get('gateway_start') ?? []) hook({}, {abortSignal:lifetime.signal});
  const ctx = { config: {}, stateDir: dir, logger, serviceHealth: {
    reportFailure(error: unknown) { if (warnings === 'notify') notice?.reject(error); serviceFailures.push(error instanceof Error ? error.message : String(error)); nextResult?.reject(error); }, clearFailure() {} } };
  t.after(() => { service?.stop?.(ctx); lifetime.abort(); });
  if (startService) await service!.start(ctx);
  // Main decisions are scripted. The registered hooks, source, domain tools,
  // Response Controller and provider receipt are exercised on the same turn.
  async function reply(id: string, command: string, outcome: 'verified'|'none'|'possible'|'tool-error'|'chat'|'model-error'|'status'|'reminder', peer = target,
    mainSuccess = outcome !== 'tool-error' && outcome !== 'model-error', candidate = (): unknown => ({ text:'untrusted model candidate' }),
    expectDisclosure:boolean | 'lost'=false) {
    const count = messages().length;
    const message = { Provider: 'whatsapp', Surface: 'whatsapp', AccountId: accountId, SenderId: peer,
      From: peer, To: 'offline-bot', MessageSid: id, SessionKey: sessionKey, RawBody: command };
    const ids = { agentId: 'main', sessionKey, sessionId: 'offline-session', runId: 'run-' + id, toolCallId: 'call-' + id };
    const turn = binding!.createTurn({ ctx: message, replyOptions: {} });
    const prepared = await turn.resolve(async () => {
      if (outcome === 'chat' || outcome === 'model-error') {
        for (const hook of hooks.get('agent_end')) hook({ success: mainSuccess }, ids);
        return outcome === 'chat' ? { text:'שלום!' } : { text:'provider unavailable', isError:true };
      }
      const toolName = outcome === 'reminder' ? 'reminder_task' : 'jessica_task';
      for (const hook of hooks.get('before_tool_call')) hook({ ...ids, toolName }, ids);
      const context = { ...ids, requesterSenderId: peer,
        captureRequesterDelegation(scope: {tools:string[];signal:AbortSignal;assertSourceCurrent():void}) {
          assert(childReply || observerUnavailable,'unexpected child run'); assert.deepEqual(scope.tools,['jessica_read']);
          original = command;
          return {contract:'openclaw.requester-delegation.v1',parent:{...ids,toolName},
            requester:{senderId:peer,deliveryContext:{channel:'whatsapp',accountId,to:peer}},
            signal:scope.signal,assertCurrent:scope.assertSourceCurrent};
        },
        deliveryContext: { channel: 'whatsapp', accountId, to: peer }, assertInvocationCurrent() {} };
      if (outcome === 'reminder') {
        const native = currentNativeTurn(api as unknown as OpenClawPluginApi,context);
        native.caller(context,ids.toolCallId);
        const reminder = createReminderTaskToolFactory({ identities:loadIdentityContract(roster), resultVersion:3,
          transaction:{ async execute(input,authority) {
            authority.assertCurrent();
            assert.equal(input.operation,'list-reminders'); assert.equal(input.requesterId,subject);
            return {status:'success',operation:'list',verified:true,matchCount:0,matches:[],warnings:[]};
          } },
          jsonResult(value,callId) {
            native.record(context,callId,value,native.assertCurrent);
            return {content:[{type:'text',text:JSON.stringify(value)}],details:value};
          },
        })(context);
        assert(reminder && !Array.isArray(reminder));
        await reminder.execute(ids.toolCallId,{operation:'list'},lifetime.signal);
        for (const hook of hooks.get('agent_end')) hook({success:mainSuccess},ids);
        return candidate();
      }
      const tool = tools.get(toolName).create(context);
      const execute = () => tool.execute(ids.toolCallId, outcome === 'status' ? { operation: 'status' } :
        { kind: 'benson.self-contained-request', request: command, ...controls.pending === undefined ?
          { version: 1 } : { version: 2, pending: controls.pending } }, lifetime.signal);
      if (outcome === 'tool-error') await assert.rejects(execute(), /offline state unavailable/);
      else {
        const raw = await execute();
        taskResult = raw.details;
        if (childReply) {
          assert.equal(raw.details.executionMode,observerUnavailable ? 'deterministic' : 'agentic');
          if (raw.details.operation === 'clean')
            assert.deepEqual(raw.details.facts.verificationScope, outcome === 'verified' ? ['room_cleaning_start'] : []);
          childReply = undefined;
        }
        if (outcome === 'status') {
          assert.equal(raw.details.operation, 'status');
          assert.doesNotMatch(JSON.stringify(raw),/מסירת ההודעה|nativeDelivery|jessica-completion-|fault-history/);
          assert.equal(raw.details.effects.status, 'none');
        } else if (outcome === 'verified') {
          if (!raw.details.facts.verified) throw new Error('unverified task: ' + raw.details.failures.domain?.code);
        } else {
          assert.equal(raw.details.facts.verified, false);
          assert.equal(raw.details.effects.status, outcome);
          if (outcome === 'possible') assert.equal(raw.details.effects.reconciliation.required,true);
        }
      }
      for (const hook of hooks.get('agent_end')) hook({ success: mainSuccess }, ids);
      return candidate();
    }, Object.freeze({ ctx: message, abortSignal: lifetime.signal }));
    if (expectDisclosure === 'lost') rmSync(join(dir,'lose-ack')); // independent interactive transport recovers
    const approved = turn.beforeNativeDeliver(prepared, { kind: 'final' });
    assert(approved); assert.equal(turn.beforeNativeDeliver(prepared, { kind: 'final' }), null);
    const sent = await sendDurableMessageBatch({ cfg, channel: 'whatsapp', accountId, to: peer, payloads: [approved], durability: 'required' });
    assert(sent.status === 'sent', 'offline delivery failed'); assert.equal(sent.receipt.primaryPlatformMessageId, messages().at(-1).messageId);
    assert.equal(messages().length, count + (expectDisclosure ? 2 : 1));
    assert.equal(messages().at(-1).text, approved.text);
    assert.doesNotMatch(approved.text,/מסירת ההודעה|לא ניתן לאמת מסירה/);
    return approved;
  }
  function activeTask() {
    t.mock.timers.tick(1000);
    device.status.observedAt = device.status.sourceUpdatedAt = iso();
    device.currentArea = {value:2,observedAt:iso(),sourceUpdatedAt:iso()};
    device.taskDevice = {value:device.status.state === 'paused' ? 8 : 3,sourceReadAt:iso()};
    device.chargingStatus = {value:'not_charging',observedAt:iso(),sourceUpdatedAt:iso()};
  }
  function startExchange(control?: 'pause'|'dock'|'stop'): [string, string] {
    if (control === 'stop') return ['עצור את הניקוי', 'ג׳סיקה עצרה את הניקוי. חזרה לעמדה לא אומתה.'];
    if (control === 'dock') return ['סיימי את הניקוי וחזרי לעמדה', 'ג׳סיקה חזרה לעמדת הטעינה.'];
    if (control === 'pause') return ['השהי את הניקוי', 'ג׳סיקה השהתה את הניקוי.'];
    if (home) return ['נקי את כל הבית', 'ג׳סיקה קיבלה את המשימה לנקות את כל הבית.'];
    if (profile === 'suction') return ['נקי את שירותי האורחים עם עוצמת שאיבה רגילה',
      'ג׳סיקה קיבלה את המשימה לנקות את שירותי האורחים בעוצמת שאיבה רגילה. בסיום אחזיר את עוצמת השאיבה להגדרה הקודמת.'];
    if (profile && pair) return ['נקי את שירותי האורחים ואת המסדרון עם שאיבה ושטיפה, עוצמת שאיבה חזקה, רטיבות 20, מסלול רגיל',
      'ג׳סיקה קיבלה את המשימה לנקות את שירותי האורחים ואת המסדרון בשאיבה ושטיפה, בעוצמת שאיבה חזקה, ברמת רטיבות 20 ובמסלול רגיל.' +
      (initialWetness === 20 ? '' : ' בסיום אחזיר את רמת הרטיבות להגדרה הקודמת.')];
    if (profile) return [request + ' עם מסלול מהיר, רטיבות 20',
      'ג׳סיקה קיבלה את המשימה לנקות את שירותי האורחים ברמת רטיבות 20 ובמסלול מהיר. בסיום אחזיר את ההגדרות ששיניתי למצבן הקודם.'];
    if (pair) return ['נקי את הסלון ואת המסדרון', 'ג׳סיקה קיבלה את המשימה לנקות את הסלון ואת המסדרון.'];
    return [request, startText];
  }
  async function start(id: string, peer = target, control?: 'pause'|'dock'|'stop') {
    if (control) activeTask();
    const [command, text] = startExchange(control);
    assert.deepEqual(await reply(id, command, 'verified', peer), { text });
    selected = sessions.at(-1)!;
    const index = await lookup(`operation:${selected.correlation.owner.operationId}`);
    assert(plain(index.result.data) && 'observation' in index.result.data && index.result.data.observation);
    selected.startAt = index.result.data.observation.observedAt;
    return selected;
  }
  const progress = (extra?: Fields) => stateFrame({ entity_id: entity, state: 'cleaning', last_updated: iso(), attributes: { has_error: false, selected_map_id: 1,
    active_segments: segments, cleaned_area: 1, cleaning_time: 1, task_status_device_observation: { value: home ? 1 : 3, source_read_at: iso() }, ...extra } });
  function progressMinute() {
    if (controls.progressFields?.task_status_device_observation) progress(controls.progressFields);
    t.mock.timers.tick(60_000);
    progress(controls.progressFields);
  }
  function terminal() {
    progressMinute();
    if (controls.resetProgress) { t.mock.timers.tick(1); progress({ cleaned_area: 0, cleaning_time: 0 }); t.mock.timers.tick(1); progress(); }
    if (controls.remapRoom) {
      const rooms = device.map!.rooms.map(room => room.id === selected.segment ? { ...room, name: 'Changed room' } : room);
      progress({ selected_map: device.map!.mapName, rooms: { [device.map!.mapName]: rooms }, shortcuts: {} });
    }
    if (controls.returningFields) { t.mock.timers.tick(1); progress({ returning: true, ...controls.returningFields }); }
    t.mock.timers.tick(120_000);
    terminalAt = iso();
    if (ha) ha.attrs.active_segments = [];
    if (controls.lockedRoute) {
      if (controls.resetRoute) route = 'standard';
      const entity_id = 'select.jesica_cleaning_route';
      frame(1, 'state_changed', { entity_id, old_state:{entity_id,state:'unavailable',last_updated:updated},
        new_state:{entity_id,state:route,last_updated:terminalAt} });
      updated = terminalAt;
    }
    device.status = { observedAt: terminalAt, sourceUpdatedAt: terminalAt, state: 'docked', activeSegments: [], currentSegment: null };
    device.taskDevice = { value: 0, sourceReadAt: terminalAt };
    device.taskStatus = { state: 'completed', observedAt: terminalAt, sourceUpdatedAt: terminalAt };
  }
  function event(requireCurrent=false) {
    expectedAt = requireCurrent ? iso() : undefined;
    nextResult = Promise.withResolvers();
    if (controls.dockFirst) { terminalAt = iso(); stateFrame(idleState(terminalAt)); }
    if (!selected.published && controls.proof) {
      if (!controls.omitTaskEvents) taskFrame('CHARGING', true, selected.segment, { cleaned_area: 1, cleaning_time: 3, ...controls.terminalFields });
      const key = Math.floor(Date.parse(selected.dispatchedAt) / 1000) + (controls.historyOffset ?? 0);
      if (controls.extraRow) writeRow(key + 60);
      if (controls.rewriteRow) {
        writeRow(key, { completed: false, interrupt_reason: 'Cancelled' }); published = iso(); stateFrame(historyState());
        t.mock.timers.tick(1000);
      }
      writeRow(key, controls.rowFields); published = iso(); selected.published = true;
      stateFrame(historyState());
    } else if (selected.published && controls.republish) {
      published = iso(); stateFrame(historyState());
    }
    if (!controls.dockFirst && !controls.omitDock) { terminalAt = iso(); stateFrame(idleState(terminalAt)); }
    return nextResult.promise;
  }
  function repeatDock() {
    const dock = idleState(terminalAt);
    t.mock.timers.tick(296);
    stateFrame({ ...dock, last_updated: iso() });
  }
  return { state:()=>createOperationState(createNativeJessicaState(api.runtime.state as unknown as OpenClawPluginApi['runtime']['state'],
      {signal:lifetime.signal,assertCurrent(){lifetime.signal.throwIfAborted();}})),
    start, reply, runs, get taskResult() { return taskResult; }, get format() { return format; }, child(value:ChildReply) { childReply=value; }, disableObserver() { observerUnavailable=true; },
    stationFrame, async stationIdle(extra:Fields={}) {
      nextResult=Promise.withResolvers();
      stationFrame('idle',true,extra); expectedAt=iso();
      return nextResult.promise;
    },
    async observation(fields:Fields) { nextResult=Promise.withResolvers(); progress(fields); return nextResult.promise; },
    progress, activeTask, dispatched, progressMinute, terminal, event, stateFrame, repeatDock, get restores() { return restores; }, retouch() { wetAt = iso(); }, sessions, taskFrame, serviceFrame, get messages() { return messages(); }, lookup, controls, publish, calls, serviceFailures,
    ha, get statusReads() { return statusReads; },
    rewriteTerminal(fields:Fields) { writeRow(Math.max(...historyRows.keys()),fields); published=iso(); },
    historyState, registry:loadRegistry(JSON.parse(readFileSync(api.resolvePath('registry.v1.json'),'utf8'))),
    // Reopen the exact SDK preimage of a process lost between grant and archive.
    async seedPreimage(key:keyof StateRecords,value:unknown) {
      const store = open(JESSICA_STATE_OPTIONS), before = await store.observe(key);
      const result = await store.compareAndApply(key,before.comparison,{operation:'update',action:'set',value});
      assert.equal(result.status,'applied');
    },
    privatePeer(peer:string) {
      for (const draft of [cfg,publishedConfig]) {
        draft.plugins.entries.whatsapp.config.expectedPeer = peer;
        draft.channels.whatsapp.allowFrom = [target,peer];
      }
    },
    async seedLegacyFault() {
      await open(JESSICA_STATE_OPTIONS).registerIfAbsent('fault:jessica-vacuum',
        {version:'1',observedAt:iso(),active:true,identity:'legacy',receipt:null});
    },
    loseState() { api.runtime.state.openKeyedStore = () => { throw Error('offline state unavailable'); }; },
    historyAvailability(available: boolean, at = iso()) {
      if (available) { published = iso(); stateFrame(historyState()); }
      else frame(1, 'state_changed', { entity_id:historyEntity,
        new_state:{ entity_id:historyEntity, state:'unavailable', attributes:{}, last_updated:at } }, at);
    },
    withdrawInPlace() { delete pluginConfig.completionAuthority!.reconcile; },
    faultEvent(active:boolean,repeated=false,fields:Fields={},state=active?'error':'cleaning') {
      noticeAt = iso();
      notice = Promise.withResolvers();
      const emit=()=>stateFrame({entity_id:entity,state,last_updated:iso(),
        attributes:{has_error:active,error:active?'Brush':'No error',started:true,running:!active,paused:active,
          active_segments:segments,cleaned_area:7,selected_map_id:1,docked:false,
          task_status_device_observation:{value:3,source_read_at:iso()},...fields}});
      emit();
      if(repeated){t.mock.timers.tick(1000);emit();}
      return notice.promise;
    },
    service, startMonitoring() { return Promise.resolve(service!.start(ctx)); },
    async restart(update?: (registry: typeof f.registry) => void) {
      service!.stop?.(ctx);
      eventBinding = undefined;
      if (update) {
        update(f.registry);
        writeFileSync(join(dir,'registry.v1.json'),JSON.stringify(f.registry));
      }
      plugin.register!(api as unknown as OpenClawPluginApi);
      await service!.start(ctx);
    },
    removeQualification() { qualified=false; },
    loseAck() { writeFileSync(join(dir, 'lose-ack'), ''); },
    recoverAck() { rmSync(join(dir, 'lose-ack')); },
    revokeChannel() { publishedConfig.channels.whatsapp.allowFrom = ['+12025550999']; },
    addOutboundHook() { registered.typedHooks.push({ hookName: 'message_sending', pluginId: 'synthetic', handler() {} }); },
    select(value: Session) { selected = value; },
    revokeNotify() { writePolicy({ ...policy, rules: policy.rules.filter(rule => rule.actionClass !== 'notify') }); } };
}

// Substitute only the station and HA transport. The executor, ownership
// fence, observed service, device stream and native delivery stay connected.
for (const [station,command,ack,notice] of [
  ['empty_dust','רוקני את מיכל האבק','התחיל ריקון מיכל האבק.','מחזור ריקון מיכל האבק הסתיים.'],
  ['wash_pads','ג׳סיקה שטפי את המטליות','התחילה שטיפת המטליות.','מחזור שטיפת המטליות הסתיים.'],
  ['start_drying','ייבשי את המטליות','התחיל ייבוש המטליות.','ייבוש המטליות הופסק לבקשתך.'],
  ['clean_tray','ג׳סיקה נקי את מגש התחנה','התחיל מחזור ניקוי מגש התחנה.','מחזור ניקוי מגש התחנה הסתיים.'],
] as const) test('directional station authority, private cycle and independent release, '+station, async t => {
  const f=await setup(t,{station});
  const answer=await f.reply('station',command,'verified');
  assert.equal(answer.text,ack);
  const owner=(await f.state().resource()).owner;
  assert(owner);
  assert.equal((await f.reply('duplicate',command,'none')).text,'לא ניתן לבצע את הפעולה בתחנה כרגע. לא שלחתי פקודה.');
  if (station==='start_drying') {
    const reply=await f.reply('stop','תעצרי את הייבוש','verified');
    assert.equal(reply.text,'ייבוש המטליות נעצר.');
    assert.deepEqual((await f.state().resource()).owner,owner);
  }
  assert.deepEqual(f.dispatched,station==='start_drying'?['start_drying','stop_drying']:[station]);
  if (station==='clean_tray') f.stationFrame('away');
  const count=f.messages.length;
  const end=await f.stationIdle();
  assert.equal(end.operation,'station_completion');
  assert.equal(f.messages.length,count+1);
  assert.equal(f.messages.at(-1).text,notice);
  assert.deepEqual(end.facts.verificationScope,['station_cycle_end']);
  assert.equal(factData(end).physicalCustodyReleased,false);
  const settled=await f.stationIdle();
  assert.equal(factData(settled).physicalCustodyReleased,true);
  assert.equal((await f.state().resource()).owner,null);
  await f.reply('spent',command,'none');
  assert.equal(f.messages.length,count+2);
  assert.equal(f.dispatched.length,station==='start_drying'?2:1);
  assert.deepEqual(f.runs,[]);
});
test('station release requires an independently idle base after settlement',async t=>{
  const f=await setup(t,{station:'empty_dust'});
  await f.reply('station','Empty the dust bin.','verified');
  const end=await f.stationIdle();
  assert.deepEqual(end.facts.verificationScope,['station_cycle_end']);
  const {get}=f.ha!.transport;
  f.ha!.transport.get=async path=>{
    const state=await get(path);
    if (state.entity_id===entity) Object.assign(state.attributes!,{dust_bag_drying:true});
    return state;
  };
  await f.stationIdle();
  assert((await f.state().resource()).owner);
});
for (const fault of ['no-grant','already-active','lost-ack','conflict','job','gap','drainage','interrupted'] as const)
test('directional station rejects or retains uncertainty, '+fault,async t=>{
  const f=await setup(t,{station:'empty_dust'});
  const noEffect=fault==='no-grant' || fault==='already-active';
  if (fault==='already-active') f.stationFrame('empty_dust');
  if (fault==='lost-ack') f.controls.loseStartAck=true;
  const response=await f.reply('station',fault==='no-grant'?'Wash the mop pads.':'Empty the dust bin.',
    noEffect ? 'none' : fault==='lost-ack' ? 'possible' : 'verified');
  if (noEffect) assert.match(response.text,/לא שלחתי/);
  else {
    if (fault==='conflict') f.serviceFrame('vacuum_station_action',{entity_id:entity,operation:'start_drying'});
    if (fault==='job') f.taskFrame('SEGMENT_CLEANING',false,1);
    if (fault==='gap') await f.restart();
    if (fault==='lost-ack') assert.match(response.text,/ייתכן/);
    for(let i=0;i<2;i++) await f.stationIdle(
      fault==='drainage' ? {draining:true} : fault==='interrupted' ? {interrupt_reason:'Cancelled'} : {});
    const state=await f.state().resource();
    assert(state.owner);
    assert(!f.messages.some(m=>m.text.includes('הסתיים')));
    await f.reply('second','Empty the dust bin.','none');
  }
  assert.deepEqual(f.dispatched,noEffect?[]:['empty_dust']);
});


const members = (fixture().policy as Policy).rules.filter(rule => rule.actionClass === 'read').map(rule => rule.subject);
for (const [i, member] of members.entries()) test('a constrained clarification needs a full new request, private slot ' + i, async t => {
  const peer = member === subject ? target : '+1202555020' + i;
  const f = await setup(t, { expectedPeer: peer });
  f.controls.dockFields = profileFixture().attrs;
  for (const [decision, parts, expected] of [
    ['clarify_room', [['directive','Clean the'],['unresolved','bathroom'],['constraint','three times.']], /חדר.*שירותי אורחים/],
    ['clarify_room', [['directive','נקה את'],['unresolved','השירותים'],['constraint','שלוש פעמים']], /חדר.*שירותי אורחים/],
    ['clarify_room', [['directive','Vacuum'],['constraint','first and then mop.']], /חדר.*מטבח/],
    ['request', [['directive','Mop the'],['room','kitchen'],['constraint','with more water.']], /רטיבות.*1.*32/],
    ['request', [['directive','שטפי את'],['room','המטבח'],['constraint','עם יותר מים']], /רטיבות.*1.*32/],
  ] as const) {
    f.child(proposal('rooms','clean',decision,...parts));
    const text = parts.map(([,span]) => span).join(' ');
    const answer = await f.reply('clarify-' + f.messages.length, text, 'none', peer);
    assert.match(answer.text, /לא שלחתי.*בקשה מלאה.*ההגדרות/);
    assert.match(answer.text, expected);
    assert.equal(f.taskResult.outcome.status, 'clarification_required');
    assert.deepEqual(f.taskResult.facts.verificationScope, []);
    const pending = f.taskResult.pendingContext;
    assert(pending && plain(pending.value));
    assert.equal(pending.binding.requesterId, peer);
    assert.equal(Date.parse(pending.expiresAt) - Date.now(), 30 * 60_000);
  }
  assert.deepEqual(f.dispatched, []);
  await assert.rejects(f.lookup('device:jessica-vacuum'), /missing native state row/);
});

test('semantic recovery cannot open a room-only continuation for unsupported cleaning constraints', async t => {
  const peer = '+12025550204';
  const f = await setup(t,{expectedPeer:peer});
  f.controls.dockFields = profileFixture().attrs;
  f.child(proposal('rooms','clean','clarify_room',['directive',"לשח את ג'סיקה לנקות את"],
    ['unresolved','השרותים'],['constraint','בשטיפה'],['constraint','22']));
  const answer = await f.reply('ambiguous-input',"לשח את ג'סיקה לנקות את השרותים בשטיפה 22",'none',peer);
  assert.equal(f.taskResult.outcome.status,'failure');
  assert.equal(f.taskResult.failures.domain?.code,'CONSTRAINT_UNSUPPORTED');
  assert.equal(f.taskResult.pendingContext,null);
  assert.match(answer.text,/התנאים.*לא שלחתי.*בקשה מלאה/);
  assert.deepEqual(f.dispatched,[]);
  assert.equal(f.runs.length,1);
  await assert.rejects(f.lookup('device:jessica-vacuum'),/missing native state row/);
});
test('a selected room clarification without history needs a new instruction and never inherits a target', async t => {
  const f = await setup(t);
  f.controls.dockFields = profileFixture().attrs;
  f.child(proposal('rooms','clean','clarify_room',['directive','נקה'],['unresolved','השירותים']));
  const question = await f.reply('unclear-room','נקה השירותים','none');
  assert.match(question.text,/בקשה מלאה.*שירותי אורחים/);
  const pending = f.taskResult.pendingContext;
  assert(pending && plain(pending.value));
  f.controls.pending = { schemaVersion:1, domain:'jessica-vacuum', binding:pending.binding,
    clarificationId:pending.value.clarificationId };
  const answer = await f.reply('selected-room',"שירותי אורחים שלח את ג'סיקה",'none');
  assert.match(answer.text,/הבקשה הקודמת.*לא שלחתי.*בקשה מלאה/);
  assert.equal(f.taskResult.executionMode,'deterministic');
  assert.equal(f.taskResult.pendingContext,null);
  assert.deepEqual(f.dispatched,[]);
  delete f.controls.pending;
  assert.equal((await f.reply('fresh-clean','נקה שירותי אורחים','verified')).text,startText);
  assert.equal(f.sessions[0]?.segment,10);
  assert.equal(f.runs.length,1);
  assert.deepEqual(f.dispatched,['clean']);
});
test('semantic recovery of a misspelled WhatsApp directive respects an existing owner', async t => {
  const f = await setup(t);
  f.controls.dockFields = profileFixture().attrs;
  const command = "שלח את ג'סיקה למקות שירותי אורחים";
  const clean = proposal('rooms','clean','request',['directive',"שלח את ג'סיקה למקות"],['room','שירותי אורחים']);
  // PR #95 incident. The child copied the supporting lookup's scope into its partial decision.
  f.child({...clean,report:view=>finalReport({...clean.report.facts,verificationScope:view.facts.verificationScope})});
  assert.equal((await f.reply('guest-input',command,'verified')).text,startText);
  const owner = (await f.lookup('device:jessica-vacuum')).resource.owner;
  assert(owner); assert.equal(f.sessions[0]?.segment,10);
  f.child(clean);
  assert.equal((await f.reply('guest-input',command,'verified')).text,startText);
  assert.deepEqual(f.dispatched,['clean']);
  f.child({...clean,extraRead:'capabilities'});
  const busy = await f.reply('another-input',command,'none');
  assert.match(busy.text,/לא פנויה.*הניקוי הקודם/);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,owner);
  assert.deepEqual(f.dispatched,['clean']); assert.equal(f.runs.length,3);
});

test('semantic recovery constrains the child proposal and still rejects conflicting evidence', async t => {
  const f = await setup(t);
  f.controls.dockFields = profileFixture().attrs;
  const command = "שלח את ג'סיקה למקות שירותי אורחים";
  const clean = proposal('rooms','clean','request',['directive',"שלח את ג'סיקה למקות"],['room','שירותי אורחים']);
  // The detached Run retained the type and UTF-8 length only.
  const conflict = finalReport({...clean.report.facts,uncertainty:['x'.repeat(57)]});
  f.child({...clean,report:conflict});
  assert.match((await f.reply('invalid-report',command,'none')).text,/לא הצלחתי לאמת.*לא שלחתי/);
  assert.deepEqual(f.dispatched,[]);
  const format = f.format;
  assert(plain(format) && format.type === 'json_schema' && plain(format.json_schema));
  const { strict, schema } = format.json_schema;
  assert(strict === true && plain(schema));
  assert(!Check(schema,conflict));
  assert(!Check(schema,finalReport({...clean.report.facts,verificationScope:['rooms_read']})));
  assert(Check(schema,proposal('rooms','clean','clarify_room',['directive','נא לנקות'],['unresolved','שירותים']).report));
  assert(Check(schema,clean.report));
  f.child(clean);
  assert.equal((await f.reply('new-request',command,'verified')).text,startText);
  assert.deepEqual(f.dispatched,['clean']);
});

test('semantic recovery retains the prior effect when the same input returns a different report or cannot launch', async t => {
  const f = await setup(t);
  f.controls.dockFields = profileFixture().attrs;
  const command = "שלח את ג'סיקה למקות שירותי אורחים";
  f.child(proposal('rooms','clean','request',['directive',"שלח את ג'סיקה למקות"],['room','שירותי אורחים']));
  assert.equal((await f.reply('same-input',command,'verified')).text,startText);
  t.mock.timers.tick(65_000);
  for (const changed of [proposal('capabilities',null,'no_action',['directive',command]), {read:'rooms',report:{}}]) {
    f.child(changed);
    assert.equal((await f.reply('same-input',command,'verified')).text,startText);
  }
  f.disableObserver();
  assert.equal((await f.reply('same-input',command,'verified')).text,startText);
  f.controls.pending = { schemaVersion: 1, domain: 'jessica-vacuum',
    binding: { requesterId: target, conversationId: sessionKey }, clarificationId: 'question' };
  assert.match((await f.reply('answer','שירותי אורחים','none')).text,/לא שלחתי פקודה/);
  assert.equal((await f.reply('same-input',command,'verified')).text,startText);
  f.controls.pending = null;
  assert.equal((await f.reply('same-input',command,'verified')).text,startText);
  f.loseState();
  assert.match((await f.reply('same-input',command,'tool-error')).text,/ייתכן/);
  delete f.controls.pending;
  assert.match((await f.reply('same-input',command,'tool-error')).text,/ייתכן/);
  assert.equal(f.runs.length,3);
  assert.deepEqual(f.dispatched,['clean']);
});

test('semantic recovery rejects an opaque directive masking a larger room, extra scope or negation', async t => {
  const f = await setup(t,{room:'kitchen'});
  f.controls.dockFields = profileFixture().attrs;
  for (const directive of ['נא לנקות את פינת הישיבה ב', 'אל תבקש מג׳סיקה לנקות את ה',
    "שלח את ג'סיקה לנקות את הסלון וגם את ה", "שלח את ג'סיקה לנקות פעמיים את ה",
    "שלח את ג'סיקה לסלון את ה", "שלח את ג'סיקה לשטיפה את ה",
    "שלח את ג'סיקה לסלון, ", "שלח את ג'סיקה לשטיפה, ", "שלח את ג'סיקה לסלון/מסדרון "]) {
    f.child(proposal('rooms','clean','request',['directive',directive],['room','מטבח']));
    const answer = await f.reply('scope-'+f.messages.length,directive+'מטבח','none');
    assert.doesNotMatch(answer.text,/התחלתי/);
  }
  assert.deepEqual(f.dispatched,[]);
  await assert.rejects(f.lookup('device:jessica-vacuum'),/missing native state row/);
});

test('semantic recovery cannot turn arbitrary text into a control of an active cleaning', async t => {
  const f = await setup(t);
  await f.start('owned-cleaning');
  f.activeTask();
  const question = 'כמה זמן נשאר עד לסיום?';
  for (const operation of ['pause','dock'] as const) {
    f.child(proposal('capabilities',operation,'request',['directive',question]));
    const answer = await f.reply('control-'+operation,question,'none');
    assert.match(answer.text,/לא שלחתי/);
  }
  assert.deepEqual(f.dispatched,['clean']);
});

test('semantic recovery cannot substitute a proposal for current start authority', async t => {
  const f = await setup(t);
  f.controls.dockFields = profileFixture().attrs;
  f.controls.duringRead = f.withdrawInPlace;
  f.child(proposal('rooms','clean','request',['directive',"שלח את ג'סיקה למקות"],['room','שירותי אורחים']));
  const answer = await f.reply('withdraw',"שלח את ג'סיקה למקות שירותי אורחים",'none');
  assert.match(answer.text,/לא שלחתי/);
  assert.equal(f.runs.length,1);
  assert.deepEqual(f.dispatched,[]);
  await assert.rejects(f.lookup('device:jessica-vacuum'),/missing native state row/);
});

test('semantic recovery cannot launch without observation and reports no dispatch', async t => {
  const f = await setup(t);
  f.disableObserver();
  f.child(proposal('rooms','clean','request',['directive','נא לנקות את'],['room','שירותי אורחים']));
  const answer = await f.reply('unavailable-child','נא לנקות את שירותי אורחים','none');
  assert.match(answer.text,/פירוש.*לא שלחתי/);
  assert.equal(f.runs.length,0);
  assert.deepEqual(f.dispatched,[]);
});

test('semantic recovery never promotes an invalid report, a partial quote or an unrelated read to a start', async t => {
  const f = await setup(t);
  f.controls.dockFields = profileFixture().attrs;
  const original = 'נא לנקות את שירותי אורחים';
  const valid = proposal('rooms','clean','request',['directive','נא לנקות את'],['room','שירותי אורחים']);
  const withFacts = (fields: Fields) => ({...valid,report:finalReport({...valid.report.facts,...fields})});
  for (const [command,reply] of [
    [original,{read:'rooms',report:{status:'success',verified:true}}],
    [original,{...valid,report:{...valid.report,authority:'forged'}}],
    [original,withFacts({verificationScope:['room_cleaning_start']})],
    [original,withFacts({verificationScope:['capabilities_read']})],
    [original,{...withFacts({verificationScope:['capabilities_read']}),extraRead:'capabilities'}],
    [original,withFacts({verificationScope:['rooms_read','rooms_read']})],
    [original,withFacts({verificationScope:['rooms_read'],verified:true})],
    [original,withFacts({verificationScope:['rooms_read'],effects:['forged']})],
    [original,{...valid,read:'status'}],
    [original,proposal('rooms','clean','request',['directive','נא לנקות את'],['room','המטבח'])],
    [original+' וגם את המטבח',valid],
    [original+' בשטיפה 22',valid],
    [original,proposal('rooms','clean','request',['directive','נא לנקות את שירותי אורחים'])],
  ] as const) {
    f.child(reply);
    const answer = await f.reply('bad-proposal-'+f.messages.length,command,'none');
    assert.match(answer.text,/לא שלחתי/);
    assert.doesNotMatch(answer.text,/התחלתי|ייתכן|docked/);
  }
  assert.deepEqual(f.dispatched,[]);
  await assert.rejects(f.lookup('device:jessica-vacuum'),/missing native state row/);
});

test('semantic recovery preserves a possible dispatch and its reconciliation fence', async t => {
  const f = await setup(t);
  f.controls.dockFields = profileFixture().attrs;
  f.controls.loseStartAck = true;
  const command = "שלח את ג'סיקה למקות שירותי אורחים";
  f.child(proposal('rooms','clean','request',['directive',"שלח את ג'סיקה למקות"],['room','שירותי אורחים']));
  const answer = await f.reply('unknown-start',command,'possible');
  assert.match(answer.text,/ייתכן.*לא א/);
  f.child({read:'rooms',report:{}});
  assert.match((await f.reply('unknown-start',command,'possible')).text,/ייתכן.*לא א/);
  assert.deepEqual(f.dispatched,['clean']);
  assert((await f.lookup('device:jessica-vacuum')).resource.owner);
});

for (const [room,command,directive,label,segment] of [
  ['kitchen','תוכלי בבקשה להעביר ניקוי במטבח','תוכלי בבקשה להעביר ניקוי ב','מטבח',12],
  ['living_room','בנסון, שהרובוטית תעשה סיבוב ניקיון בסלון','בנסון, שהרובוטית תעשה סיבוב ניקיון ב','סלון',8],
  ['kitchen',"שלצאת ג'סיקה לנקות את המטבח","שלצאת ג'סיקה לנקות את ה",'מטבח',12],
] as const) test('semantic recovery needs an independent directive before starting for '+command, async t => {
  const f = await setup(t,{room});
  f.controls.dockFields = profileFixture().attrs;
  f.child(proposal('rooms','clean','request',['directive',directive],['room',label]));
  assert.match((await f.reply('new-request',command,'none')).text,/לא שלחתי.*הוראה מפורשת/);
  assert.deepEqual(f.dispatched,[]);
  const confirmation = await f.reply('explicit-request','נקי את ה'+label,'verified');
  assert.equal(confirmation.text,'ג׳סיקה קיבלה את המשימה לנקות את ה'+label+'.');
  assert.equal(f.sessions[0]?.segment,segment);
  assert.deepEqual(f.dispatched,['clean']); assert.equal(f.runs.length,1);
});

test('semantic recovery distinguishes negation, ambiguity, repeats and a battery question', async t => {
  const f = await setup(t);
  f.controls.dockFields = {...profileFixture().attrs,battery:95};
  const negated = proposal('capabilities',null,'no_action',['directive','אל תבקש מג׳סיקה לנקות את ה'],['room','מטבח']);
  f.child({...negated,report:view=>finalReport({...negated.report.facts,verificationScope:view.facts.verificationScope})});
  assert.equal((await f.reply('negated','אל תבקש מג׳סיקה לנקות את המטבח','none')).text,'לא שלחתי פקודה לג׳סיקה.');
  f.child(proposal('rooms','clean','clarify_room',['directive','בבקשה לנקות את'],['unresolved','השירותים']));
  assert.match((await f.reply('ambiguous','בבקשה לנקות את השירותים','none')).text,/בקשה מלאה.*שירותי אורחים/);
  f.child(proposal('rooms','clean','request',['directive','תוכלי בבקשה לנקות את ה'],['room','מטבח'],['constraint','פעמיים']));
  assert.match((await f.reply('repeats','תוכלי בבקשה לנקות את המטבח פעמיים','none')).text,/התנאים.*לא שלחתי/);
  const battery = 'כמה כוח נשאר לג׳סיקה בסוללה?';
  f.child(proposal('status','status','read',['directive',battery]));
  assert.match((await f.reply('battery',battery,'verified')).text,/95%/);
  assert.deepEqual(f.dispatched,[]); assert.equal(f.runs.length,4);
});

test('private cleaning directives reach one offline WhatsApp receipt each without dropping settings', async t => {
  const f = await setup(t, { room: 'kitchen' });
  assert.equal((await f.reply('chat', 'שלום', 'chat')).text, 'שלום!');
  const reminder = await f.reply('reminders','מה התזכורות שלי?', 'reminder',target,true,
    () => [{isFallbackNotice:true,text:'model transition'},{text:'untrusted answer'}]);
  assert.equal(reminder.text,'לא נמצאו תזכורות הנגישות לך.');
  assert.match((await f.reply('unavailable', 'נקי את המטבח', 'model-error')).text, /לא הצלחתי/);
  f.controls.dockFields = profileFixture().attrs;
  for (const [directive,modifier] of [
    ['של את גסיקה לנקות את','במסלול מהיר שטיפה בלבד 15'],
    ['שלח את גסיקה לנקות את','במסלול מהיר, שטיפה בלבד, 15'],
    ['שלח את גסיקה לנקות את','בשאיבה חלה'],
  ] as const) {
    f.child(proposal('rooms','clean','request',['directive',directive],['room','המטבח'],['constraint',modifier]));
    const answer = await f.reply('modified-'+f.messages.length, directive+' המטבח '+modifier,'none');
    assert.match(answer.text,/התנאים.*לא שלחתי/);
  }
  for (const [request, expected] of [
    ['נקה שירותי אורחים, שאיבה חלשה ללא שטיפה', /לא.*זמינ/],
    ['שלח את ג׳סיקה לנקות את המטבח במסלול מהיר, שטיפה בלבד, רטיבות 15', /לא.*זמינ/],
    ['שלח את גסיקה לשאוב את הסלון שאיבה בינונית', /לא.*זמינ/],
  ] as const) {
    const answer = await f.reply('message-' + f.messages.length, request, 'none');
    assert.match(answer.text, expected);
  }
  assert.deepEqual(f.dispatched, []);
  const started = await f.reply('ordinary', 'שלח את גסיקה לנקות את המטבח', 'verified');
  assert.equal(started.text, 'ג׳סיקה קיבלה את המשימה לנקות את המטבח.');
  assert.deepEqual(f.dispatched, ['clean']);
  assert.deepEqual(f.sessions[0]?.correlation.plan.rooms.map(r => r.slug), ['kitchen']);
});

for (const [command, room, segment, settings, changes, expected, question] of [
  ['שטפי את המטבח עם רטיבות 28', 'kitchen', 12, {mode:'mopping',wetness:28}, 2, /המטבח.*שטיפה בלבד.*רטיבות 28/,
    ['request', [['directive','שטפי את'],['room','המטבח'],['constraint','עם יותר מים']]]],
  ['נקה את שירותי האורחים שלוש פעמים', 'guest_bathroom', 10, {repeats:3}, 0, /שירותי האורחים.*שלושה סבבים/,
    ['clarify_room', [['directive','נקה את'],['unresolved','השירותים'],['constraint','שלוש פעמים']]]],
  ['נקה שירותי אורחים, שאיבה חלשה ללא שטיפה', 'guest_bathroom', 10,
    { mode:'sweeping', suction:'quiet' }, 2, /האורחים.*שאיבה בלבד.*שאיבה שקטה/],
  ['שלח את ג׳סיקה לנקות את המטבח במסלול מהיר שטיפה בלבד רטיבות 15', 'kitchen', 12,
    { route:'quick', mode:'mopping', wetness:15 }, 3, /המטבח.*שטיפה בלבד.*רטיבות 15.*מסלול מהיר/],
  ['נקי מטבח עם שטיפת מטליות חסכונית במים ושטיפת מטליות כל 15 מ״ר', 'kitchen', 12,
    { washLevel:'water_saving', wash:{by:'area',area:15} }, 2, /המטבח.*שטיפת מטליות חסכונית במים כל 15 מ״ר/],
  ['שלח את גסיקה לשאוב את הסלון שאיבה בינונית', 'living_room', 8,
    { mode:'sweeping', suction:'standard' }, 1, /הסלון.*שאיבה בלבד.*שאיבה רגילה/],
] as const) test('private temporary profile reaches receipt, completion and restoration for ' + room + ' / ' + command, async t => {
  const preferences = {lifetime:'temporary' as const,...settings};
  const f = await setup(t, {room,profile:{preferences,maxDispatches:2*changes+1}});
  if (question) {
    const [decision,parts] = question;
    f.child(proposal('rooms','clean',decision,...parts));
    const first = await f.reply('question',parts.map(([,text])=>text).join(' '),'none');
    assert.match(first.text,/לא שלחתי.*בקשה מלאה/);
    assert(f.taskResult.pendingContext);
    assert.deepEqual(f.ha!.effects,[]);
  }
  const answer = await f.reply('profile',command,'verified');
  assert.equal(f.taskResult.pendingContext,null);
  assert.match(answer.text,expected);
  const session = f.sessions[0]!, ha = f.ha!;
  f.select(session);
  assert.deepEqual(session.correlation.plan.profile?.preferences,preferences);
  assert.deepEqual(ha.starts,[{entity_id:entity,segments:segment,...'repeats' in settings && {repeats:settings.repeats}}]);
  assert.equal(ha.effects.length,changes+1);
  if ('washLevel' in settings) {
    assert.equal(ha.selectors['select.jesica_mop_wash_level']![0],'water_saving');
    assert.equal(ha.selectors['number.jesica_self_clean_area']![0],'15');
    assert.equal(ha.attrs.wetness_level,ha.original.wetness_level);
  }
  assert.equal(f.restores,0);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,session.correlation.owner);
  f.terminal();
  const result = factData(await f.event());
  assert.equal(result.completion,'inferred');
  assert.equal(result.release,'released');
  assert.equal(f.messages.length,question ? 3 : 2);
  assert.equal(f.restores,changes);
  assert.equal(ha.effects.length,2*changes+1);
  if ('washLevel' in settings) {
    assert.equal(ha.selectors['select.jesica_mop_wash_level']![0],'daily');
    assert.equal(ha.selectors['number.jesica_self_clean_area']![0],'20');
  }
  assert.deepEqual(ha.attrs,ha.original);
  assert.equal(ha.selectors['select.jesica_cleaning_route']![0],'standard');
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
});
test('CleanGenius effective setting survives the launch lock and reverts after verified cleaning', async t => {
  const preferences = {lifetime:'temporary',cleangenius:'deep_cleaning'} as const;
  const f = await setup(t,{room:'kitchen',profile:{preferences,maxDispatches:3}});
  const ha = f.ha!, entity_id = 'select.jesica_cleangenius';
  const before = structuredClone(ha.selectors);
  const answer = await f.reply('smart','נקי את המטבח עם CleanGenius בניקוי עמוק','verified');
  assert.match(answer.text,/המטבח.*CleanGenius בניקוי עמוק/);
  assert.equal(ha.selectors[entity_id]![0],'deep_cleaning');
  assert.deepEqual(ha.starts,[{entity_id:entity,segments:12}]);
  f.select(f.sessions[0]!);
  const locked = ha.timestamps.get(entity_id)!;
  f.terminal();
  ha.timestamps.set(entity_id,iso());
  f.stateFrame({entity_id,state:'deep_cleaning',last_updated:iso()},{entity_id,state:'unavailable',last_updated:locked});
  const result = factData(await f.event());
  assert.equal(result.completion,'inferred');
  assert.equal(result.release,'released');
  assert.deepEqual(ha.selectors,before);
  assert.equal(ha.effects.length,3);
  assert.equal(f.messages.length,2);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
});

test('distinct maximum power, collision and obstacle switches preserve normal suction through private completion', async t => {
  const preferences = {lifetime:'temporary',mode:'sweeping',maxSuction:true,collisionAvoidance:true,obstacleAvoidance:true} as const;
  const f = await setup(t,{room:'kitchen',profile:{preferences,maxDispatches:7}});
  const ha = f.ha!;
  ha.attrs.cleaning_mode = 'Sweeping';
  ha.selectors['select.jesica_cleaning_mode']![0] = 'sweeping';
  const before = structuredClone(ha.selectors);
  const reply = await f.reply('switches','שלח את גסיקה לשאוב מטבח עם מצב שאיבה מקסימלית והימנעות מהתנגשויות והימנעות ממכשולים','verified');
  assert.match(reply.text,/מצב שאיבה מקסימלית.*מניעת התנגשויות.*הימנעות ממכשולים/);
  assert.doesNotMatch(reply.text,/טורבו/);
  for (const suffix of ['max_suction_power','collision_avoidance','obstacle_avoidance'])
    assert.equal(ha.selectors['switch.jesica_' + suffix]![0],'on');
  assert.deepEqual(ha.starts,[{entity_id:entity,segments:12}]);
  assert.equal(ha.attrs.suction_level,'Standard');
  f.select(f.sessions[0]!);
  f.terminal();
  const result = factData(await f.event());
  assert.equal(result.completion,'inferred');
  assert.equal(result.release,'released');
  assert.deepEqual(ha.selectors,before);
  assert.equal(ha.effects.length,7);
  assert.equal(f.messages.length,2);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
});

test('MopExtend keeps independent controls through one private start, completion and reversal', async t => {
  const preferences = {lifetime:'temporary',mode:'mopping',mopExtend:true,gapExtension:true,underFurniture:true,extensionFrequency:'intelligent'} as const;
  const f = await setup(t,{room:'kitchen',profile:{preferences,maxDispatches:9}});
  const ha = f.ha!, entity_id = 'select.jesica_mop_extend_frequency', furniture = 'switch.jesica_mopping_under_furnitures';
  ha.selectors[furniture]![0] = 'off';
  const before = structuredClone(ha.selectors);
  const answer = await f.reply('extend','שטפי מטבח עם הארכת מטלית ושטיפה מתחת לרהיטים ושטיפת מרווחים ותדירות הארכת מטלית חכמה','verified');
  assert.match(answer.text,/המטבח.*שטיפה בלבד.*הארכת מטלית.*חכמה.*שטיפת מרווחים.*שטיפה מתחת לרהיטים/);
  assert.deepEqual(ha.starts,[{entity_id:entity,segments:12}]);
  assert.equal(ha.selectors[entity_id]![0],'intelligent');
  assert.equal(ha.selectors[furniture]![0],'on');
  assert.equal(ha.selectors['switch.jesica_gap_cleaning_extension']![0],'on');
  assert.equal(ha.effects.length,5);
  f.select(f.sessions[0]!);
  const locked = ha.timestamps.get(entity_id)!;
  f.terminal();
  ha.timestamps.set(entity_id,iso());
  f.stateFrame({entity_id,state:'intelligent',last_updated:iso()},{entity_id,state:'unavailable',last_updated:locked});
  const result = factData(await f.event());
  assert.equal(f.messages.length,2);
  assert.equal(result.completion,'inferred');
  assert.equal(result.release,'released');
  assert.deepEqual(ha.selectors,before);
  assert.equal(ha.effects.length,9);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
});

test('a repeated frequency selection before launch cannot be overwritten by restoration', async t => {
  const preferences = {lifetime:'temporary',mode:'mopping',extensionFrequency:'intelligent'} as const;
  const f = await setup(t,{room:'kitchen',profile:{preferences,maxDispatches:5}});
  const id = 'select.jesica_mop_extend_frequency';
  f.controls.selection = {id,fault:'duplicate'};
  await f.reply('frequency','שטפי מטבח עם תדירות הארכת מטלית חכמה','possible');
  assert.equal(f.ha!.selectors[id]![0],'intelligent');
  assert.deepEqual(f.ha!.effects,['/api/services/select/select_option']);
  assert.equal(f.ha!.starts.length,0);
  assert((await f.lookup('device:jessica-vacuum')).resource.owner);
});

for (const service of ['duplicate','missing'] as const)
test('switch write requires one witness before the next mutation, service=' + service, async t => {
  const preferences = {lifetime:'temporary',mode:'sweeping',carpetBoost:true} as const;
  const f = await setup(t,{profile:{preferences,maxDispatches:5}});
  f.controls.selection = {id:'switch.jesica_carpet_boost',fault:service};
  await f.reply('switch','שאבי את שירותי האורחים עם הגברת שאיבה בשטיחים','possible');
  assert.deepEqual(f.ha!.effects,['/api/services/switch/turn_on']);
  assert.equal(f.ha!.starts.length,0);
  assert((await f.lookup('device:jessica-vacuum')).resource.owner);
});

for (const edit of ['none','boost','intensive'] as const)
test('carpet switches keep separate write and restoration authority, edit=' + edit, async t => {
  const preferences = {lifetime:'temporary',mode:'sweeping',carpetBoost:true,intensiveCarpet:true,carpetsFirst:true} as const;
  const f = await setup(t,{room:'kitchen',profile:{preferences,maxDispatches:9}});
  const ha = f.ha!, before = structuredClone(ha.selectors);
  const boost = 'switch.jesica_carpet_boost', intensive = 'switch.jesica_intensive_carpet_cleaning', first = 'switch.jesica_clean_carpets_first';
  const answer = await f.reply('carpet','שלח את גסיקה לשאוב את המטבח עם קדימות לשטיחים והגברת שאיבה בשטיחים וניקוי שטיחים אינטנסיבי','verified');
  assert.match(answer.text,/המטבח.*שאיבה בלבד.*קדימות לשטיחים.*הגברת שאיבה בשטיחים.*ניקוי שטיחים אינטנסיבי/);
  assert.deepEqual(ha.starts,[{entity_id:entity,segments:12}]);
  assert.deepEqual(ha.effects.slice(0,3),Array(3).fill('/api/services/switch/turn_on'));
  assert.equal(ha.selectors[first]![0],'on');
  assert.equal(ha.selectors[boost]![0],'on');
  assert.equal(ha.selectors[intensive]![0],'on');
  assert.equal(ha.attrs.suction_level,ha.original.suction_level);
  f.select(f.sessions[0]!);
  f.terminal();
  for (const entity_id of [intensive,first]) {
    const locked = ha.timestamps.get(entity_id)!;
    ha.timestamps.set(entity_id,iso());
    f.stateFrame({entity_id,state:'on',last_updated:iso()},{entity_id,state:'unavailable',last_updated:locked});
  }
  if (edit !== 'none') f.serviceFrame('turn_on',{entity_id:edit === 'boost' ? boost : intensive},'switch');
  const result = factData(await f.event());
  assert.equal(f.messages.length,2);
  assert.equal(result.completion,'inferred');
  const {owner} = (await f.lookup('device:jessica-vacuum')).resource;
  if (edit !== 'none') {
    assert.equal(result.release,'conflict');
    assert.equal(ha.effects.length,5);
    assert(owner);
    return;
  }
  assert.equal(result.release,'released');
  assert.deepEqual(ha.effects.slice(6),Array(3).fill('/api/services/switch/turn_off'));
  assert.deepEqual(ha.selectors,before);
  assert.equal(owner,null);
});
for (const unlock of ['observed','missing','edited','app-launch','app-restore','restart','app-restart',
  'withdrawn-restart','room-restart','option-restart','budget-restart'] as const)
test('private deep room mopping fences room restoration, unlock=' + unlock, async t => {
  const restart = unlock.endsWith('restart');
  const preferences: Preferences = restart ? {lifetime:'temporary',roomRoute:'deep'} :
    {lifetime:'temporary',mode:'mopping',roomRoute:'deep',repeats:2};
  const f = await setup(t,{room:'kitchen',profile:unlock === 'withdrawn-restart' ? 'verified' : {preferences,maxDispatches:restart ? 3 : 5}});
  const ha = f.ha!, route = 'select.jesica_room_12_cleaning_route', times = 'select.jesica_room_12_cleaning_times';
  ha.selectors['switch.jesica_customized_cleaning']![0]='on';
  ha.activeOptions.customized_cleaning = true;
  ha.selectors['select.jesica_room_12_cleaning_mode']=['mopping',{options:['sweeping','mopping','sweeping_and_mopping']}];
  ha.selectors[route]=['standard',{options:['standard','intensive','deep']}];
  ha.selectors[times]=['1x',{options:['1x','2x','3x']}];
  const before = structuredClone(ha.selectors);
  const command = restart ? 'נקי מטבח עם מסלול עמוק' : 'שטפי מטבח עם מסלול עמוק, פעמיים';
  if (unlock.startsWith('app-')) {
    const post = ha.transport.post;
    ha.transport.post = (path,input,guard) => post(path,input,{...guard, async assertMutationCurrent() {
      await guard.assertMutationCurrent();
      const launch = path.endsWith('vacuum_clean_segment');
      const restore = plain(input) && input.entity_id === route && input.option === 'standard';
      if (unlock === 'app-launch' ? !launch : !restore) return;
      t.mock.timers.tick(10);
      ha.selectors[route]![0] = 'intensive';
      ha.timestamps.set(route,iso());
      f.stateFrame({entity_id:route,state:'intensive',last_updated:iso()},{entity_id:route,state:'deep'});
    }});
    if (unlock === 'app-launch') {
      await f.reply('room-route',command,'possible');
      assert.equal(f.taskResult.failures.domain?.code,'TARGET_MISMATCH');
      assert.equal(ha.starts.length,0);
      assert.equal(ha.effects.length,2);
      assert.equal(ha.selectors[route]![0],'intensive');
      assert((await f.lookup('device:jessica-vacuum')).resource.owner);
      return;
    }
  }
  const reply = await f.reply('room-route',command,'verified');
  assert.match(reply.text,restart ? /המטבח.*מסלול שטיפה עמוק/ : /המטבח.*שטיפה בלבד.*מסלול שטיפה עמוק.*שני סבבים/);
  assert.deepEqual(ha.starts,[{entity_id:entity,segments:12}]);
  assert.deepEqual(ha.selectors,{...before,[route]:['deep',before[route]![1]],[times]:[restart?'1x':'2x',before[times]![1]]});
  const session = f.sessions[0]!;
  f.select(session);
  assert.deepEqual(session.correlation.plan.profile?.preferences,preferences);
  const locked = ha.timestamps.get(times)!;
  f.terminal();
  if (restart) {
    f.controls.ready = false;
    assert.equal(factData(await f.event()).release,'awaiting_readiness');
    assert.equal(ha.effects.length,2);
    await f.restart(registry => {
      if (unlock === 'withdrawn-restart') registry.capabilities.find(c => c.name === 'clean_profiles')!.support = 'reported';
      const trial = registry.underTest;
      if (trial?.capability !== 'clean_profiles') return;
      if (unlock === 'room-restart') trial.rooms = ['hallway'];
      if (unlock === 'option-restart') trial.preferences.roomRoute = 'intensive';
      if (unlock === 'budget-restart') trial.maxDispatches = 2;
    });
    f.controls.ready = true;
  } else {
    ha.timestamps.set(times,iso());
    if (unlock !== 'missing') f.stateFrame({entity_id:times,state:unlock === 'edited' ? '3x' : '2x',last_updated:iso()},
      {entity_id:times,state:'unavailable',last_updated:locked});
  }
  const result = factData(await f.event());
  assert.equal(f.messages.length,2);
  if (!restart) assert.equal(result.completion,'inferred');
  if (unlock !== 'observed' && unlock !== 'restart') {
    assert.equal(result.release,'conflict');
    assert.equal(ha.effects.length,restart ? 2 : unlock === 'app-restore' ? 4 : 3);
    if (unlock.startsWith('app-')) assert.equal(ha.selectors[route]![0],'intensive');
    assert((await f.lookup('device:jessica-vacuum')).resource.owner);
    return;
  }
  assert.equal(result.release,'released');
  assert.deepEqual(ha.selectors,before);
  assert.equal(ha.effects.length,restart ? 3 : 5);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
});
test('a semantic directive preserves a complete typed profile and replays only the verified action', async t => {
  const preferences = {lifetime:'temporary',mode:'mopping',route:'quick',wetness:15} as const;
  const f = await setup(t, {room:'kitchen',profile:{preferences,maxDispatches:7}});
  const directive = "שלח את ג'סיקה למקות את", room = 'המטבח', options = 'במסלול מהיר שטיפה בלבד רטיבות 15';
  const command = [directive,room,options].join(' ');
  for (const extra of [' 2', ' ואז את המסדרון',' מחר',' בלי רשות']) {
    f.child(proposal('rooms','clean','request',['directive',directive],['room',room],['constraint',options + extra]));
    await f.reply('extra-'+f.messages.length,command + extra,'none');
    assert.equal(f.taskResult.pendingContext,null);
  }
  assert.deepEqual(f.ha!.effects,[]);
  f.child(proposal('rooms','clean','request',['directive',directive],['room',room],['constraint',options]));
  const answer = await f.reply('profile-typo',command,'verified');
  assert.match(answer.text,/המטבח.*שטיפה בלבד.*15.*מסלול מהיר/);
  assert.deepEqual(f.taskResult.facts.verificationScope,['room_cleaning_start']);
  const session = f.sessions[0]!;
  assert.deepEqual(session.correlation.plan.profile?.preferences,preferences);
  f.child(proposal('capabilities',null,'no_action',['directive',command]));
  assert.equal((await f.reply('profile-typo',command,'verified')).text,answer.text);
  assert.equal(f.ha!.starts.length,1);
  assert.equal(f.ha!.effects.length,4);
});
for (const unlock of ['observed','missing','available','edited','intervened'] as const)
test('vacuum then mop verifies the lock and fences mode restoration, unlock=' + unlock, async t => {
  const preferences = {lifetime:'temporary',mode:'mopping_after_sweeping'} as const;
  const f = await setup(t,{profile:{preferences,maxDispatches:3}});
  const ha = f.ha!, entity_id = 'select.jesica_cleaning_mode';
  if (unlock === 'available') {
    const get = ha.transport.get;
    let selected = '';
    ha.transport.get = async path => {
      const row = await get(path);
      if (row.entity_id === entity_id && row.last_changed) {
        if (row.state === 'unavailable') {
          ha.timestamps.set(entity_id,selected);
          return {...row,state:preferences.mode,last_changed:selected};
        }
        selected = row.last_changed;
      }
      return row;
    };
  }
  const reply = await f.reply('two-phase','נקה את שירותי האורחים עם שטיפה אחרי שאיבה','verified');
  assert.match(reply.text,/שטיפה אחרי שאיבה|שאיבה ואחריה שטיפה/);
  const lockedAt = ha.timestamps.get(entity_id)!;
  f.select(f.sessions[0]!);
  if (unlock === 'intervened') f.serviceFrame('select_option',{entity_id,option:preferences.mode},'select');
  f.terminal();
  if (unlock === 'edited') f.stateFrame({entity_id,state:'sweeping',last_changed:iso(),last_updated:iso()},
    {entity_id,state:'unavailable',last_changed:lockedAt,last_updated:lockedAt});
  if (unlock !== 'available') ha.timestamps.set(entity_id,iso());
  if (unlock !== 'missing' && unlock !== 'available') f.stateFrame({entity_id,state:preferences.mode,last_changed:iso(),last_updated:iso()},
    {entity_id,state:'unavailable',last_changed:lockedAt,last_updated:iso()});
  const result = factData(await f.event()), restored = unlock === 'observed';
  assert.equal(result.release,restored ? 'released' : unlock === 'intervened' ? undefined : 'conflict');
  assert.equal(ha.starts.length,1);
  assert.equal(f.restores,restored ? 1 : 0);
  assert.equal(ha.selectors[entity_id]![0],restored ? 'sweeping_and_mopping' : preferences.mode);
  assert.equal(f.messages.length,unlock === 'intervened' ? 1 : 2);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner === null,restored);
});

for (const [selector,option,prior] of [['mode','sweeping',0],['route','quick',0],['mode','sweeping',1]] as const)
test('selection at the final profile fence prevents POST, ' + selector + ' after ' + prior + ' writes', async t => {
  const preferences = {lifetime:'temporary' as const, mode:'sweeping' as const, suction:'quiet' as const};
  const f = await setup(t,{profile:{preferences,maxDispatches:5}});
  const ha = f.ha!, post = ha.transport.post;
  let injected = false;
  ha.transport.post = (path,input,guard) => post(path,input,{...guard, async assertMutationCurrent() {
    await guard.assertMutationCurrent();
    if (ha.effects.length === prior && !injected) {
      injected = true;
      f.serviceFrame('select_option',{entity_id:'select.jesica_cleaning_' + selector,option},'select');
    }
  }});
  await f.reply('last-selection','נקה שירותי אורחים, שאיבה חלשה ללא שטיפה','possible');
  assert(injected);
  assert.equal(ha.effects.length,prior);
  assert.equal(ha.starts.length,0);
  assert.equal(f.restores,0);
  assert((await f.lookup('device:jessica-vacuum')).resource.owner);
});

for (const [preferences,command,entity_id,state] of [
  [{mode:'sweeping'},'שאבי את שירותי האורחים','select.jesica_cleaning_route','quick'],
  [{wetness:15},'נקי שירותי אורחים עם רטיבות 15','number.jesica_wetness_level','20'],
] as const)
test('a setting edit at the final restoration fence prevents POST, ' + entity_id, async t => {
  const f = await setup(t,{profile:{preferences:{lifetime:'temporary',...preferences},maxDispatches:3}});
  await f.reply('applied',command,'verified');
  f.select(f.sessions[0]!);
  f.terminal();
  const ha = f.ha!, post = ha.transport.post;
  ha.transport.post = (path,input,guard) => post(path,input,{...guard, async assertMutationCurrent() {
    await guard.assertMutationCurrent();
    ha.selectors[entity_id]![0] = state;
    f.stateFrame({entity_id,state,attributes:ha.selectors[entity_id]![1],last_changed:iso(),last_updated:iso()});
  }});
  assert.equal(factData(await f.event()).release,'conflict');
  assert.equal(ha.effects.length,2);
  assert.equal(ha.selectors[entity_id]![0],state);
  assert((await f.lookup('device:jessica-vacuum')).resource.owner);
});

for (const modeService of ['duplicate','missing'] as const)
test('temporary mode requires one witnessed selection before launch, service=' + modeService, async t => {
  const f = await setup(t, {profile:{preferences:{lifetime:'temporary',mode:'sweeping'},maxDispatches:3}});
  f.controls.selection = {id:'select.jesica_cleaning_mode',fault:modeService};
  const ha = f.ha!, read = ha.transport.get;
  ha.transport.get = async path => {
    const row = await read(path);
    return modeService === 'duplicate' && ha.effects.length && row.entity_id === 'select.jesica_cleaning_mode'
      ? {...row, last_updated:iso()} : row;
  };
  await f.reply('mode', 'שאבי את שירותי האורחים', 'possible');
  assert.equal(ha.effects.length,1);
  assert.equal(ha.starts.length,0);
  assert.equal(f.restores,0);
  assert.equal(f.messages.length,1);
  assert((await f.lookup('device:jessica-vacuum')).resource.owner);
});

for (const restart of [false,true])
test('an explicit mode selection after completion prevents temporary mode restoration, restart=' + restart, async t => {
  const f = await setup(t, {profile:{preferences:{lifetime:'temporary', mode:'sweeping'}, maxDispatches:3}});
  await f.reply('mode', 'שאבי את שירותי האורחים', 'verified');
  f.select(f.sessions[0]!);
  f.terminal();
  f.controls.duringRead = () => f.serviceFrame('select_option',
    {entity_id:'select.jesica_cleaning_mode',option:'sweeping'},'select');
  assert.equal(factData(await f.event()).release,'awaiting_readiness');
  assert.equal(f.restores,0);
  if (restart) await f.restart();
  t.mock.timers.tick(1000);
  assert.equal(factData(await f.event()).release,'conflict');
  assert.equal(f.restores,0);
  assert.equal(f.messages.length,2);
  assert.equal(f.ha!.effects.length,2);
  assert((await f.lookup('device:jessica-vacuum')).resource.owner);
});

test('private living room start preserves custody through out-of-scope controls and a new kitchen request', async t => {
  const f = await setup(t, { room: 'living_room' });
  const answer = await f.reply('start', 'שלח את גסיקה לנקות את הסלון', 'verified');
  assert.equal(answer.text, 'ג׳סיקה קיבלה את המשימה לנקות את הסלון.');
  f.activeTask();
  for (const command of ['עצור את גסיקה ותחזיר אותה לעמדת טעינה', 'החזר את ג׳סיקה לעמדת טעינה', 'עצור את גסיקה', "עצור את ג'סיקה", 'המשך את הניקוי'])
    assert.match((await f.reply('control-' + f.messages.length, command, 'none')).text, /לא שלחתי/);
  assert.match((await f.reply('busy', 'שלח את גסיקה לנקות את המטבח', 'none')).text, /לא פנויה.*לבדוק/);
  assert.deepEqual(f.dispatched, ['clean']);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, f.sessions[0]!.correlation.owner);
});

test('private end and dock verifies one return without a second STOP', async t => {
  const f = await setup(t);
  await f.start('clean');
  f.activeTask();
  const answer = await f.reply('return', 'עצור את גסיקה ותחזיר אותה לעמדת טעינה', 'verified');
  assert.equal(answer.text, 'ג׳סיקה חזרה לעמדת הטעינה.');
  assert.deepEqual(f.dispatched, ['clean', 'dock']);
});

test('private tool rejection preserves uncertainty when operation history is unavailable', async t => {
  const f = await setup(t);
  f.loseState();
  assert.match((await f.reply('failed', request, 'tool-error')).text, /ייתכן שהפעולה בוצעה/);
  assert.deepEqual(f.dispatched, []);
});

test('private status timeout produces one technical failure without a device command', async t => {
  const f = await setup(t);
  f.controls.sensorTimeout = true;
  const answer = await f.reply('timeout', "מה הסטטוס של ג'סיקה", 'status');
  assert.match(answer.text, /לא ניתן לאמת.*לא בוצעה פעולה/);
  assert.equal(f.statusReads, 1);
  assert.deepEqual(f.dispatched, []);
});

test('private start with a lost delivery acknowledgement retains the verified operation', async t => {
  const f = await setup(t);
  f.loseAck();
  await assert.rejects(f.reply('start', request, 'verified'), /offline delivery failed/);
  assert.deepEqual(f.dispatched, ['clean']);
  assert.deepEqual(f.messages.map(message => message.text), [startText]);
  const owner = f.sessions[0]!.correlation.owner;
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, owner);
  assert.equal((await f.lookup(`operation:${owner.operationId}`)).result.verified, true);
});

test('private Main failure after a verified start retains the result without another dispatch', async t => {
  const f = await setup(t);
  const answer = await f.reply('verified-before-error', request, 'verified', target, false);
  assert.equal(answer.text, 'לא הצלחתי להשלים את התשובה.\n\n' + startText);
  assert.deepEqual(f.dispatched, ['clean']);
});

for (const fault of ['missing','thrown'] as const)
test('private resolver failure after verified start retains ownership without replay: ' + fault, async t => {
  const f = await setup(t);
  await assert.rejects(f.reply('start',request,'verified',target,false,() => {
    if (fault === 'thrown') throw Error('resolver rejected');
    return undefined;
  }),fault === 'thrown' ? /resolver rejected/ : /main_response_terminal_candidate_required/);
  assert.deepEqual(f.dispatched,['clean']);
  assert.equal(f.messages.length,0);
  const owner = f.sessions[0]!.correlation.owner;
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,owner);
  assert.equal((await f.lookup(`operation:${owner.operationId}`)).result.verified,true);
  assert.match((await f.reply('next','נקי את המטבח','none')).text,/לא פנויה/);
  assert.deepEqual(f.dispatched,['clean']);
});

for (const dispatched of [false, true]) test('private pair stop distinguishes refusal from uncertainty, dispatch=' + dispatched, async t => {
  const f = await setup(t, { pair: true, stopTrial: true });
  const original = await f.start('pair');
  f.activeTask();
  if (dispatched) f.controls.controlFault = 'missing';
  else t.mock.timers.tick(91_000);
  const reply = await f.reply('stop', 'עצור את הניקוי', dispatched ? 'possible' : 'none');
  assert.match(reply.text, dispatched ? /ייתכן.*לא אנסה שוב/ : /לא שלחתי/);
  assert.deepEqual(f.dispatched, dispatched ? ['clean', 'stop'] : ['clean']);
  const held = await f.lookup('device:jessica-vacuum');
  assert.deepEqual(held.resource.owner, original.correlation.owner);
  assert.equal(held.resource.uncertain, dispatched);
  if (dispatched) {
    f.controls.dockFields = {battery:100};
    // Main can select either the structured status read or the original V1 text.
    for (const [id, form] of [['first-status','status'],['second-status','verified']] as const) {
      const status = await f.reply(id, "מה הסטטוס של ג'סיקה", form);
      assert.match(status.text, /docked.*100%/);
    }
    assert.equal(f.statusReads, 2);
    assert.match((await f.reply('unresolved', 'נקי את המטבח', 'none')).text, /קודמ.*בד/);
    assert.deepEqual(await f.lookup('device:jessica-vacuum'), held);
    assert.deepEqual(f.dispatched, ['clean', 'stop']);
  }
});

test('start mentions restoration only when temporary settings changed', async t => {
  for (const initialWetness of [20, 25]) await t.test('starting wetness ' + initialWetness, async t => {
    const f = await setup(t, { pair: true, profile: true, initialWetness });
    await f.start('wetness-' + initialWetness);
  });
});

test('shared ingress routes Brush once, retains the owned launch through recovery and settles separately', async t => {
  const f=await setup(t,{warnings:'notify',pair:true,profile:true});
  const original=await f.start('brush');
  t.mock.timers.tick(60000);
  const alert=await f.faultEvent(true,true);
  assert.equal(alert.effects.status,'known');
  assert.equal(f.messages.length,2);
  assert.match(f.messages[1].text,/מברשת/);
  assert.equal(f.messages[1].to,target);
  assert.equal(f.restores,0);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,original.correlation.owner);
  t.mock.timers.tick(60000);
  await f.faultEvent(false);
  f.controls.progressFields={started:true,running:true,paused:false,docked:false,error:'No error',cleaned_area:13};
  f.terminal();
  const result=await f.event();
  assert.equal(factData(result).completion,'inferred');
  assert.equal(f.messages.length,3);
  assert.equal(f.restores,1);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
  assert.deepEqual(f.calls,{sockets:1,credentials:1});
  assert.deepEqual(f.serviceFailures,[]);
});

test('a read grant cannot send a fault or turn a paused cycle into a successful completion',async t=>{
  const f=await setup(t,{warnings:'read'});
  const launch=await f.start('no-fault-grant');
  t.mock.timers.tick(60000);
  void f.faultEvent(true);
  f.terminal();
  const result=await f.event();
  assert.equal(factData(result).completion,'uncertain');
  assert.equal(f.messages.length,2);
  assert.match(f.messages[1].text,/לא ניתן לאמת/);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,launch.correlation.owner);
});

test('history availability gap blocks starts until a newer baseline and preserves the subscription', async t => {
  const f = await setup(t, { warnings:'notify' });
  t.mock.timers.tick(1000);
  f.historyAvailability(false);
  f.historyAvailability(true); // same timestamp cannot restore authority
  assert.match((await f.reply('during-gap',request,'none')).text, /לא שלחתי פקודה/);
  assert.equal(f.sessions.length, 0);
  t.mock.timers.tick(56409);
  f.historyAvailability(true);
  await f.start('after-gap');
  f.terminal();
  assert.equal(factData(await f.event()).release, 'released');
  assert.equal(f.messages.length, 3);
  assert.deepEqual(f.calls, { sockets:1, credentials:1 });
  assert.deepEqual(f.serviceFailures, []);
});

for (const progress of ['no renewed progress','cached task','stale pause sample','another pause after progress','verified renewed progress']) test(
  'guest bathroom wash pause, clear and ' + progress,{timeout:20_000}, async t=>{
  const resumed = progress === 'verified renewed progress';
  const f=await setup(t,{warnings:'notify',reviewedSet:{rooms:['guest_bathroom'],controls:false}});
  const launch=await f.start('guest-wash');
  const owner=launch.correlation.owner, runs=f.runs.length;
  assert.equal(f.ha?.starts.length,1);
  assert.equal(f.messages[0].text,startText);
  const index=await f.lookup(`operation:${owner.operationId}`);
  assert(plain(index.result.data) && 'observation' in index.result.data);
  assert.equal(index.result.data.observation?.deviceTask?.value,3);
  const paused={docked:true,running:false,paused:true,washing_paused:true,cleaned_area:0,low_water_warning:'No warning'};
  t.mock.timers.tick(8000);
  await f.faultEvent(false,true,{...paused,error:'Water tank dry'});
  const beforeClear=iso();
  t.mock.timers.tick(124_000);
  await f.faultEvent(false,true,progress === 'stale pause sample' ?
    {...paused,cleaned_area:2,task_status_device_observation:{value:3,source_read_at:beforeClear}} : paused);
  assert.equal(f.messages.length,3);
  assert.match(f.messages[1].text,/מכל המים ריק/);
  assert.match(f.messages[2].text,/עדיין מושהית/);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,owner);
  assert.deepEqual(await f.lookup(`operation:${owner.operationId}`),index);
  assert.equal(f.restores,0);
  f.controls.progressFields = progress === 'no renewed progress' ? {...paused,started:true,error:'No error'} :
    {started:true,running:true,paused:false,docked:false,error:'No error',low_water_warning:'No warning',cleaned_area:2,
      ...progress === 'cached task' ? {task_status_device_observation:{value:3,source_read_at:iso()}} : {}};
  if (progress !== 'no renewed progress') {
    t.mock.timers.tick(1000);
    await f.faultEvent(false,false,f.controls.progressFields);
    assert.equal(f.messages.length,3);
  }
  const pausedAgain = progress === 'another pause after progress';
  if (pausedAgain) {
    const earlier=iso();
    t.mock.timers.tick(31_000);
    await f.faultEvent(false,false,{...paused,cleaned_area:2,task_status_device_observation:{value:3,source_read_at:earlier}});
    t.mock.timers.tick(1000);
    await f.faultEvent(false,false,f.controls.progressFields); // running again, same area
  }
  f.terminal();
  const result=await f.event();
  assert.equal(factData(result).completion,resumed ? 'inferred' : pausedAgain ? 'unknown' : 'uncertain');
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,resumed ? null : owner);
  assert.deepEqual(f.dispatched,['clean']);
  assert.equal(f.runs.length,runs);
  assert.deepEqual(f.serviceFailures,[]);
});

test('a malformed fault flag cannot qualify a physical pause for later success',async t=>{
  const f=await setup(t,{reviewedSet:{rooms:['guest_bathroom'],controls:false}});
  const launch=await f.start('invalid-flag');
  t.mock.timers.tick(8000);
  f.stateFrame({entity_id:entity,state:'cleaning',last_updated:iso(),attributes:{error:'Water tank dry',
    started:true,docked:true,running:false,paused:true,washing_paused:true,active_segments:[10],cleaned_area:0,
    selected_map_id:1,task_status_device_observation:{value:3,source_read_at:iso()}}});
  f.controls.progressFields={started:true,running:true,paused:false,docked:false,error:'No error',cleaned_area:2};
  f.terminal();
  assert.equal(factData(await f.event()).completion,'unknown');
  assert.equal(f.messages.length,1);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,launch.correlation.owner);
});

test('back-to-back distinct warnings and continuing paused clears preserve each notification',async t=>{
  const f=await setup(t,{warnings:'notify'});
  const paused={has_error:false,running:false,paused:true};
  const emit=(error:string)=>f.stateFrame({entity_id:entity,state:'cleaning',last_updated:iso(),attributes:{...paused,error}});
  emit('Water tank dry');
  t.mock.timers.tick(100);
  await f.faultEvent(false,false,{...paused,error:'Filter blocked'});
  assert.equal(f.messages.length,2);
  assert.match(f.messages[0].text,/מים/);
  assert.match(f.messages[1].text,/מסנן/);
  t.mock.timers.tick(100);
  emit('No error');
  t.mock.timers.tick(100);
  await f.faultEvent(false,false,{...paused,low_water_warning:'No warning'});
  assert.equal(f.messages.length,3);
  assert.match(f.messages[2].text,/עדיין מושהית/);
  t.mock.timers.tick(100);
  await f.faultEvent(false,false,{...paused,error:'Water tank dry'});
  t.mock.timers.tick(100);
  emit('No error');
  t.mock.timers.tick(100);
  await f.faultEvent(false);
  assert.equal(f.messages.length,4); // Resumed before the pending pause notice.
  assert.equal((await f.lookup('fault:jessica-vacuum')).active,false);
  assert.deepEqual(f.dispatched,[]);
  assert.equal(f.runs.length,0);
  assert.deepEqual(f.serviceFailures,[]);
});

for (const edge of ['paused clear','station pending','already running','active but running'])
test('overlapping device observations: '+edge,async t=>{
  const f=await setup(t,{warnings:'notify'});
  const paused={running:false,paused:true};
  const emit=(fields:Fields)=>{
    f.stateFrame({entity_id:entity,state:'cleaning',last_updated:iso(),attributes:{has_error:false,...fields}});
    t.mock.timers.tick(100);
  };
  if (edge==='paused clear') {
    emit({...paused,error:'Water tank dry'});
    await f.faultEvent(false,false,paused);
    assert.equal(f.messages.length,1);
    assert.match(f.messages[0].text,/עדיין מושהית/);
  } else if (edge==='station pending') {
    emit({error:'Filter blocked'});
    emit({error:'No error',low_water_warning:'Low water'});
    await f.faultEvent(false);
    assert.equal(f.messages.length,2);
    assert.match(f.messages[0].text,/מסנן/);
    assert.match(f.messages[1].text,/מפלס המים/);
    assert.equal((await f.lookup('fault:jessica-vacuum')).active,true);
  } else if (edge==='already running') {
    await f.faultEvent(true);
    t.mock.timers.tick(100);
    const clear=f.faultEvent(false,false,paused);
    t.mock.timers.tick(100);
    emit({error:'Unknown',paused:false,running:true});
    await clear;
    assert.equal(f.messages.length,1);
  } else {
    emit({...paused,error:'Water tank dry'});
    await f.faultEvent(false,false,{error:'Water tank dry'});
    assert.equal(f.messages.length,1);
    assert.doesNotMatch(f.messages[0].text,/ג׳סיקה מושהית/);
  }
  assert.deepEqual(f.dispatched,[]);
  assert.equal(f.runs.length,0);
  assert.deepEqual(f.serviceFailures,[]);
});

test('an out-of-order clear before restart cannot re-arm a repeated warning',async t=>{
  const f=await setup(t,{warnings:'notify'});
  const signal={error:'Water tank dry'};
  await f.faultEvent(false,false,signal);
  t.mock.timers.tick(5000);
  const old=iso();
  t.mock.timers.tick(5000);
  f.stateFrame({entity_id:entity,state:'cleaning',last_updated:iso(),attributes:{...signal,has_error:false}});
  await f.restart();
  t.mock.timers.tick(1000);
  f.stateFrame({entity_id:entity,state:'cleaning',last_updated:old,attributes:{has_error:false,error:'No error'}});
  t.mock.timers.tick(1000);
  await f.faultEvent(false,false,signal);
  assert.equal(f.messages.length,1);
  assert.deepEqual(f.serviceFailures,[]);
});

test('device warnings remain deterministic across distinct conditions, restart, clear and a paused wash', {timeout:15_000}, async t=>{
  const f=await setup(t,{warnings:'notify'});
  const paused={docked:true,running:false,paused:true,washing_paused:true,cleaned_area:0,low_water_warning:'No warning'};
  const warning = async (error:string) => {
    t.mock.timers.tick(1000);
    return f.faultEvent(false,true,{...paused,error});
  };
  const first=await warning('Water tank dry');
  assert.equal(first.executionMode,'deterministic');
  assert.equal(first.effects.status,'known');
  assert.match(f.messages[0].text,/מים/);
  const identity=(await f.lookup('fault:jessica-vacuum')).identity;
  await f.restart();
  assert.equal((await warning('Water tank dry')).outcome.disposition,'suppressed');
  await warning('Filter blocked');
  const {receipt}=await f.lookup(`fault-history:${identity}`);
  assert(receipt && 'messageId' in receipt);
  assert.equal(receipt.messageId,f.messages[0].messageId);
  assert.match(f.messages[1].text,/מסנן/);
  t.mock.timers.tick(1000);
  f.stateFrame({entity_id:entity,state:'cleaning',last_updated:iso(),attributes:{has_error:false,error:'Unknown'}});
  assert.equal((await warning('Water tank dry')).outcome.disposition,'suppressed');
  await warning('No error');
  assert.match(f.messages[2].text,/עדיין מושהית/);
  await f.restart();
  assert.equal((await warning('No error')).outcome.disposition,'suppressed');
  await warning('Filter blocked');
  assert.equal(f.messages.length,4);
  assert(f.messages.every(m=>m.to===target));
  assert.equal(f.sessions.length,0);
  assert.equal(f.runs.length,0);
  assert.deepEqual(f.dispatched,[]);
  assert.deepEqual(f.serviceFailures,[]);
});

test('overlapping private disclosures consume each notice at most once across state readers',async t=>{
  const f=await setup(t,{warnings:'notify'});
  f.loseAck();
  await f.faultEvent(false,true,{error:'Water tank dry'});
  const first=await f.lookup('fault:jessica-vacuum');
  assert(first.version==='3' && first.notification);
  const notification=first.notification;
  const prepare=async (count:number)=>{
    const current=await f.state().deliverySummary(notification.route,false,true);
    assert(current);
    assert.equal(current.summary.count,count);
    return current.claim({...notification,identity:current.identity,content:'private history'});
  };
  const earlier=await prepare(1);
  t.mock.timers.tick(1000);
  await f.faultEvent(false,true,{error:'Filter blocked'});
  const overlap=await prepare(2);
  assert(await earlier.commit(()=>{}));
  assert.equal(await overlap.commit(()=>{}),false);
  const remaining=await prepare(1);
  assert(await remaining.commit(()=>{}));
  assert.equal(await f.state().deliverySummary(notification.route,false,true),undefined);
});

test('a lost warning receipt survives restart without replay or an invented acknowledgement',async t=>{
  const f=await setup(t,{warnings:'notify'});
  f.loseAck();
  const first=await f.faultEvent(false,true,{error:'Water tank dry'});
  assert.equal(first.effects.status,'possible');
  const prior=await f.lookup('fault:jessica-vacuum');
  assert.equal(prior.receipt,null);
  await f.restart();
  t.mock.timers.tick(1000);
  assert.equal((await f.faultEvent(false,true,{error:'Water tank dry'})).outcome.disposition,'suppressed');
  t.mock.timers.tick(1000);
  await f.faultEvent(false);
  assert.deepEqual(await f.lookup(`fault-history:${prior.identity}`),prior);
  assert.equal(f.messages.length,1);
  await f.reply('fault-recovery','מה המצב של ג׳סיקה?','status',target,true,undefined,'lost');
  assert.match(f.messages[1].text,/מסירת ההודעה הקודמת על אזהרה מהמכשיר/);
  assert.doesNotMatch(f.messages[1].text,/מכל המים/);
  await f.restart();
  await f.reply('fault-repeated','מה המצב של ג׳סיקה?','status');
  f.loseAck();
  t.mock.timers.tick(1000);
  await f.faultEvent(false,true,{error:'Filter blocked'});
  f.recoverAck();
  await f.reply('next-fault','מה המצב של ג׳סיקה?','status',target,true,undefined,true);
  assert.match(f.messages.at(-2).text,/מסירת ההודעה הקודמת על אזהרה מהמכשיר/);
  assert.deepEqual(await f.lookup(`fault-history:${prior.identity}`),prior);
  assert.equal(f.runs.length,0);
  assert.deepEqual(f.dispatched,[]);
});

test('legacy active fault remains held until verified clear, then re-arms under the new contract',async t=>{
  const f=await setup(t,{warnings:'notify'});
  await f.seedLegacyFault();
  t.mock.timers.tick(1000);
  assert.equal((await f.faultEvent(true)).outcome.disposition,'suppressed');
  t.mock.timers.tick(1000);
  assert.equal((await f.faultEvent(false,false,{low_water_warning:'Low water'})).outcome.disposition,'suppressed');
  await f.restart();
  t.mock.timers.tick(1000);
  const partial=await f.faultEvent(false,false,{running:false,paused:true});
  assert.equal(partial.outcome.disposition,'suppressed');
  assert.equal((await f.lookup('fault:jessica-vacuum')).active,true);
  assert.equal(f.messages.length,0);
  t.mock.timers.tick(1000);
  await f.faultEvent(false,false,{low_water_warning:'No warning'});
  assert.equal((await f.lookup('fault-history:legacy')).version,'1');
  t.mock.timers.tick(1000);
  await f.faultEvent(true);
  assert.equal((await f.lookup('fault:jessica-vacuum')).version,'3');
  assert.equal(f.messages.length,1);
  assert.equal(f.runs.length,0);
});

test('independent water signals need a verified clear and never echo untrusted error text',async t=>{
  const f=await setup(t,{warnings:'notify'});
  const send = (fields:Fields,active=false) => {
    t.mock.timers.tick(1000);
    return f.faultEvent(active,false,fields);
  };
  await send({low_water_warning:'Tank not installed'});
  assert.match(f.messages[0].text,/אינו מותקן/);
  assert.equal((await send({})).outcome.disposition,'suppressed');
  await send({low_water_warning:'Tank not installed'});
  assert.equal(f.messages.length,1);
  await send({low_water_warning:'No warning'});
  await send({low_water_warning:'Tank not installed',error:'Dust bag full',
    faults:{12:'Brush',invalid:'Filter blocked'}});
  assert.match(f.messages[1].text,/שקית האבק/);
  assert.match(f.messages[1].text,/אינו מותקן/);
  assert.match(f.messages[1].text,/מברשת/);
  assert.doesNotMatch(f.messages[1].text,/מסנן/);
  await send({error:'Wheel'},true);
  await send({error:'arbitrary device text'},true);
  assert.equal(f.messages.length,4);
  assert(f.messages.every(m=>!m.text.includes('arbitrary') && !m.text.includes('Wheel')));
  assert.equal(f.runs.length,0);
  assert.deepEqual(f.dispatched,[]);
  assert.deepEqual(f.serviceFailures,[]);
});

test('external Brush after unavailable with G5 enabled reaches only the device recipient',async t=>{
  const f = await setup(t,{warnings:'notify'});
  const unavailable = () => f.stateFrame({entity_id:entity,state:'unavailable',last_updated:iso(),attributes:{}});
  unavailable();
  assert.deepEqual(f.serviceFailures,[]);
  t.mock.timers.tick(1000);
  const alert = await f.faultEvent(true,true);
  const episode = await f.lookup('fault:jessica-vacuum');
  assert.equal(alert.executionMode,'deterministic');
  assert.equal(factData(alert).taskCorrelation,'unknown');
  assert.match(alert.evidence.observations[0]!.ref ?? '',/^ha-[a-f0-9]{64}$/);
  assert.deepEqual([...alert.effects.refs],[episode.identity]);
  assert(episode.receipt && 'messageId' in episode.receipt);
  assert.equal(episode.receipt.messageId,f.messages[0].messageId);
  assert.equal(f.messages[0].to,target);
  assert.equal(f.messages[0].text,'ג׳סיקה מדווחת על תקלה במברשת. יש לבדוק את המברשת.');
  unavailable();
  t.mock.timers.tick(1000);
  await f.faultEvent(false);
  t.mock.timers.tick(1000);
  await f.faultEvent(true,true);
  assert.equal(f.messages.length,2);
  assert.notEqual((await f.lookup('fault:jessica-vacuum')).identity,episode.identity);
  assert.equal(f.sessions.length,0);
  assert.deepEqual(f.serviceFailures,[]);
});

test('external fault uses its own grant and survives a restart without replay',async t=>{
  const f=await setup(t,{warnings:'notify',configure:cfg=>{delete cfg.completionAuthority;}});
  const stale = f.faultEvent(true);
  t.mock.timers.tick(1000);
  f.stateFrame({entity_id:entity,state:'cleaning',last_updated:iso(),attributes:{has_error:false,error:'No error'}});
  assert.equal((await stale).outcome.disposition,'suppressed');
  assert.equal(f.messages.length,0);
  t.mock.timers.tick(1000);
  await f.faultEvent(true);
  assert.equal(f.messages.length,1);
  assert((await f.lookup('fault:jessica-vacuum')).receipt);
  await f.restart();
  t.mock.timers.tick(1000);
  assert.equal((await f.faultEvent(true)).outcome.disposition,'suppressed');
  t.mock.timers.tick(1000);
  await f.faultEvent(false);
  t.mock.timers.tick(1000);
  await f.faultEvent(true);
  assert.equal(f.messages.length,2);
  assert.equal(f.sessions.length,0);
});

test('the shipped entry registers the completion service for an authorized configuration', async t => {
  const f = await setup(t, { useShippedEntry: true, startService: false });
  assert.equal(f.service!.id, 'benson-ha-event-ingress');
});

test('the shipped entry leaves completion inactive without an explicit grant', async t => {
  const f = await setup(t, { useShippedEntry: true, startService: false, configure: cfg => { delete cfg.completionAuthority; } });
  assert.equal(f.service, undefined);
});

test('the shipped entry rejects a subject with only read and control permissions', async t => {
  await assert.rejects(setup(t, { useShippedEntry: true, startService: false, denyNotify: true,
    configure: cfg => { cfg.completionAuthority!.subject = 'ilana'; } }), /Requester is not approved/);
});

test('the shipped entry requires distinct notification and reconciliation grants', async t => {
  await assert.rejects(setup(t, { useShippedEntry: true, startService: false,
    configure: ({ completionAuthority: auth }) => { auth!.reconcile!.authorityRef = auth!.notify.authorityRef; } }), /ha_reconciliation_grant_invalid/);
});

test('the shipped schema rejects incomplete grant terms', () => {
  const schema = shippedEntry.configSchema;
  assert.equal(schema.safeParse!({}).success, true);
  assert.equal(schema.safeParse!({ completionAuthority: { subject, sourceRef: 'offline-ha',
    notify: { authorityRef: 'offline-notify', expiresAt: Date.now() + 60_000 } } }).success, false);
});

test('an expired notification grant fails before loading a socket or reading a credential', async t => {
  const f = await setup(t, { startService: false, configure: cfg => { cfg.completionAuthority!.notify.expiresAt = Date.now() - 1; } });
  await assert.rejects(f.startMonitoring(), /ha_event_service_start_failed/);
  assert.deepEqual(f.calls, { sockets: 0, credentials: 0 });
});

test('withdrawn notification policy blocks source startup before socket and credential access', async t => {
  const f = await setup(t, { startService: false });
  f.revokeNotify();
  await assert.rejects(f.startMonitoring(), /ha_event_service_start_failed/);
  assert.deepEqual(f.calls, { sockets: 0, credentials: 0 });
});

test('a service frame during grant replacement retires its source before later frames', async t => {
  const f = await setup(t), { correlation: { owner } } = await f.start('service-authority');
  f.publish(entry => { entry.config.completionAuthority!.notify.authorityRevision = '2'; });
  f.serviceFrame('vacuum_clean_segment', { entity_id: entity, segments: 10 });
  f.publish(entry => { entry.config.completionAuthority!.notify.authorityRevision = '1'; });
  assert.deepEqual(f.serviceFailures, ['ha_event_gap_reconciliation_required']);
  assert.equal(f.calls.sockets, 1);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, owner);
  assert.deepEqual(f.messages.map(m => m.text), [startText]);
});

for (const fault of ['absent', 'notify-only', 'unsubscribed', 'different-requester', 'withdrawn', 'near-expiry', 'no-qualified-sender']) {
  test('room admission refuses ' + fault + ' completion authority before reservation', async t => {
    const peer = fault === 'different-requester' ? '+12025550201' : target;
    const f = await setup(t, { expectedPeer: peer, qualified:fault !== 'no-qualified-sender', startService: !['absent', 'unsubscribed'].includes(fault), allowRelease: fault !== 'notify-only',
      configure(cfg) {
        if (fault === 'absent') delete cfg.completionAuthority;
        if (fault === 'near-expiry') cfg.completionAuthority!.reconcile!.expiresAt = Date.now() + 60_000;
      } });
    if (fault === 'withdrawn') f.withdrawInPlace();
    const reply = await f.reply('denied', request, 'none', peer);
    assert.match(reply.text, /לא שלחתי פקודה/);
    assert.equal(f.sessions.length, 0); assert.deepEqual(f.dispatched, []);
    await assert.rejects(f.lookup('device:jessica-vacuum'), /missing native state row/);
  });
}

test('a room lookup alone, conflicting evidence or an altered final report cannot answer a request', async t => {
  const f = await setup(t);
  f.controls.dockFields = profileFixture().attrs;
  const command = 'נא לנקות את שירותי אורחים';
  const question = 'בנסון, אילו חדרים יש לג׳סיקה במפה?';
  const cases: [string, ChildReply][] = [
    [command, {read:'rooms',report:view=>view}],
    [question, {read:'rooms',extraRead:'status',report:readAnswer}],
    [question, {...proposal('rooms','rooms','read',['directive',question]),extraRead:'status'}],
    [question, {read:'rooms',report:view=>finalReport({...view.facts,data:null})}],
    [question, {read:'rooms',report:view=>finalReport({...view.facts,status:'verified',verificationScope:['rooms']})}],
  ];
  for (const [text, child] of cases) {
    f.child(child);
    const answer = await f.reply('bad-read-'+f.messages.length,text,'none');
    assert.match(answer.text,/לא הצלחתי לאמת את פירוש הבקשה.*לא שלחתי/);
  }
  const delivered = f.messages.length;
  f.child({read:'statistics',receiptWindow:'today',report:readAnswer});
  await assert.rejects(f.reply('wrong-window','כמה הספיקה גסיקה לנקות מהבוקר?','none'),/jessica_native_read_unverified/);
  assert.equal(f.messages.length,delivered);
  assert.deepEqual(f.dispatched,[]);
  await assert.rejects(f.lookup('device:jessica-vacuum'),/missing native state row/);
});

test('private status reports measured warnings without trusting provider text or clearing a fault', async t => {
  const f = await setup(t);
  f.controls.dockFields = {...profileFixture().attrs,has_error:false,error:'Water tank dry'};
  const sensor = (key:string, state:string) => ({entity_id:'sensor.jesica_' + key,state,attributes:{},last_updated:iso()});
  f.controls.sensors = [{...sensor('error','water_tank_dry'),last_updated:'2025-01-02T09:04:00Z'},
    sensor('low_water_warning','tank_not_installed')];
  const question = 'יש לג׳סיקה תקלות או התראות?';
  f.child(proposal('status','status','read',['directive',question]));
  const answer = await f.reply('warnings',question,'verified');
  assert.match(answer.text,/מכל המים ריק \(עודכן 2 בינואר 2025 בשעה 11:04\)/);
  assert.match(answer.text,/מכל המים אינו מותקן/);
  f.controls.sensors = [sensor('error','untrusted sensor text'),sensor('low_water_warning','water_tank_dry')];
  const status = await f.reply('status','מה המצב של ג׳סיקה?', 'status');
  assert.doesNotMatch(status.text,/untrusted|water_tank|מכל המים|ההתראה.*נעלמה/);
  assert.deepEqual(f.dispatched,[]);
  assert.equal(f.messages.length,2);
});

test('private maintenance preserves device conditions and ambiguous tank evidence', async t => {
  const f = await setup(t);
  f.controls.dockFields = {...profileFixture().attrs,battery:100};
  const sensor = (name:string, state:string) => ({entity_id:'sensor.jesica_' + name + '_status',state,attributes:{},last_updated:iso()});
  f.controls.sensors = [sensor('detergent','low_detergent'),sensor('dust_bag','check'),
    sensor('clean_water_tank','low_water'),sensor('dirty_water_tank','not_installed_or_full')];
  const first = await f.reply('supplies','מצב התחזוקה של ג׳סיקה','verified');
  assert.match(first.text,/חומר ניקוי — מפלס נמוך, שקית אבק — דרושה בדיקה/);
  assert.match(first.text,/מכל מים נקיים — מפלס נמוך, מכל מים מלוכלכים — אינו מותקן או מלא/);
  f.controls.sensors = [sensor('detergent','disabled'),sensor('dust_bag','low_water'),
    sensor('clean_water_tank','not_installed'),sensor('dirty_water_tank','check')];
  const question = 'מה מצב המכלים וחומר הניקוי של ג׳סיקה?';
  f.child(proposal('maintenance','maintenance','read',['directive',question]));
  const second = await f.reply('tanks',question,'verified');
  assert.match(second.text,/חומר ניקוי — מושבת, שקית אבק — לא ידוע/);
  assert.match(second.text,/מכל מים נקיים — לא מותקן, מכל מים מלוכלכים — לא ידוע/);
  assert.deepEqual(f.dispatched,[]);
  assert.equal(f.messages.length,2);
});

test('bounded statistics survive direct and semantic private responses without dispatch', async t => {
  const f = await setup(t, {readProjections:['statistics_today','statistics_recent']});
  t.mock.timers.setTime(new Date().setUTCHours(12,0,0,0) + 86400000);
  const timestamp = Date.now()/1000 - 600, at = new Date(timestamp*1000).toISOString();
  f.controls.sensors = [
    {entity_id:'sensor.jesica_cleaning_history',state:at,last_updated:iso(),attributes:{
      [at.slice(0,16).replace('T',' ')]:{timestamp,cleaned_area:'7 m²',cleaning_time:'3 min',completed:true,private_note:'private text'}}},
    {entity_id:'sensor.jesica_total_cleaned_area',state:'340',attributes:{},last_updated:iso()},
  ];
  const daily = await f.reply('daily','כמה ג׳סיקה ניקתה היום?', 'verified');
  assert.match(daily.text,/היום.*7 מ״ר.*3 דקות.*חלקית.*30 רשומות.*ניקוי פעיל/);
  assert.doesNotMatch(daily.text,/340|private text/);
  const recent = await f.reply('recent','Show recent cleaning history and lifetime totals.', 'verified');
  assert.match(recent.text,/עד 3 רשומות אחרונות.*חלקית.*עד 30 רשומות[\s\S]*הושלם.*7 מ״ר[\s\S]*סך הכול.*340 מ״ר/);
  assert.doesNotMatch(recent.text,/private text/);
  for (const [window,question,expected] of [['today','כמה הספיקה גסיקה לנקות מהבוקר?',daily],
    ['recent','אפשר את הניקויים האחרונים של ג׳סיקה ואת הסיכום הכולל?',recent]] as const) {
    f.child({read:'statistics',window,report:readAnswer});
    assert.equal((await f.reply('semantic-'+window,question,'verified')).text,expected.text);
    assert.deepEqual(f.taskResult.facts.verificationScope,['statistics_read']);
  }
  f.controls.sensors = [];
  const empty = await f.reply('empty','How much has Jessica cleaned today?', 'verified');
  assert.match(empty.text,/לא הצלחתי לאמת/);
  assert.doesNotMatch(empty.text,/0 מ״ר|סך הכול|חלקית/);
  assert.equal(f.statusReads,5);
  assert.deepEqual(f.dispatched,[]);
});

test('private Jessica room discovery advertises only available room reads and completes without dispatch', async t => {
  const f = await setup(t);
  f.controls.dockFields = profileFixture().attrs;
  f.child({ read:'rooms', deniedDetails:['map','location','backups'], report:readAnswer });
  const reply = await f.reply('rooms-live-shape','אפשר לקבל את שמות החדרים שג׳סיקה מכירה במפה?', 'verified');
  assert.match(reply.text,/החדרים המאושרים במפה הם .*שירותי אורחים/u);
  assert.deepEqual(f.taskResult.facts.verificationScope,['rooms_read']);
  assert.deepEqual(f.dispatched,[]);
  assert.equal(f.messages.length,1);
});

test('private Jessica location and map reads bind the requested detail through completion without dispatch', async t => {
  const f = await setup(t, {readProjections:['rooms_location','rooms_map']});
  f.controls.dockFields = {...profileFixture().attrs,current_segment:0,battery:100};
  const selected = await f.reply('selected-map','איזו מפה נבחרה לג׳סיקה?', 'verified');
  assert.match(selected.text,/המפה.*הבית.*Home Assistant/);
  assert.equal(f.runs.length,0);
  f.child({read:'rooms',detail:'location',report:readAnswer});
  const position = await f.reply('locate','איפה נמצאת גסיקה כרגע?', 'verified');
  assert.match(position.text,/עמדת הטעינה.*Home Assistant/);
  assert.deepEqual(f.taskResult.facts.verificationScope,['rooms_read']);
  assert.equal(f.runs.length,1);
  f.child({read:'rooms',detail:'map',receiptDetail:'location',report:readAnswer});
  await assert.rejects(f.reply('wrong-detail','מה המפה שבשימוש אצל גסיקה?', 'none'),/jessica_native_read_unverified/);
  assert.equal(f.messages.length,2);
  assert.deepEqual(f.dispatched,[]);
  await assert.rejects(f.lookup('device:jessica-vacuum'),/missing native state row/);
});

test('private Jessica schedule and backup reads bind the reported detail through completion without dispatch', async t => {
  const f = await setup(t, {readProjections:['status_schedules','rooms_backups']});
  f.controls.dockFields = { ...profileFixture().attrs, current_segment: 0, battery: 100,
    schedule: [{ time:'07:00', enabled:true, once:false, invalid:false }],
    maps: [{ id:1, name:'הבית', recovery_map:['12/16/26 07:00:00: Map1 (Backup)'] }] };
  assert.match((await f.reply('schedules','אילו תזמוני ניקוי שמורים אצל ג׳סיקה?', 'verified')).text,/07:00.*פעיל.*חלקית/);
  assert.match((await f.reply('backups','אילו גיבויים יש למפה של ג׳סיקה?', 'verified')).text,/גיבוי.*לא אומתה/);
  assert.equal(f.runs.length,0);
  const question = 'מה כבר מתוזמן לנקיון אצל גסיקה?';
  f.child({ ...proposal('status','status','read',['directive',question]), detail:'schedules' });
  assert.match((await f.reply('jobs',question, 'verified')).text,/07:00.*פעיל.*חלקית/);
  assert.deepEqual(f.taskResult.facts.verificationScope,['status_read']);
  f.child({read:'rooms',detail:'backups',report:readAnswer});
  assert.match((await f.reply('recovery','יש לגסיקה גרסאות שמורות של המפה?', 'verified')).text,/גיבוי.*לא אומתה/);
  assert.deepEqual(f.taskResult.facts.verificationScope,['rooms_read']);
  assert.equal(f.runs.length,2);
  assert.equal(f.messages.length,4);
  assert.deepEqual(f.dispatched,[]);
  await assert.rejects(f.lookup('device:jessica-vacuum'),/missing native state row/);
});

test('private Jessica inventory reads keep map, availability and lifetime limits without dispatch', async t => {
  const f = await setup(t);
  const { attrs } = profileFixture();
  f.controls.dockFields = {...attrs,battery:100};
  const sensor = (entity_id:string, state:string) => ({entity_id:'sensor.jesica_' + entity_id,state,attributes:{},last_updated:iso()});
  f.controls.sensors = [{...sensor('filter_left','16'),last_updated:'2025-01-02T09:04:00Z'},
    {...sensor('filter_time_left','24'),attributes:{unit_of_measurement:'h'}},sensor('main_brush_left','unavailable'),
    sensor('detergent_status','installed'),sensor('dust_bag_status','untrusted HA field'),
    sensor('total_cleaned_area','340'),sensor('cleaning_time','12'),
    {...sensor('cleaning_count','45'),attributes:{unit_of_measurement:'x',state_class:'total_increasing'}},
    {...sensor('total_cleaning_time','2'),attributes:{unit_of_measurement:'h'}}];
  assert.match((await f.reply('status','מה המצב של ג׳סיקה?', 'status')).text,/docked.*100%/);
  const rooms = await f.reply('rooms','אילו חדרים ג׳סיקה יכולה לנקות?', 'verified');
  assert.match(rooms.text,/מסדרון.*מטבח/);
  assert.match(rooms.text,/שירותי אורחים/);
  const clarify = proposal('rooms','clean','clarify_room',['directive','נקי את'],['unresolved','החדר']);
  f.child(clarify);
  const partial = await f.reply('ambiguous','נקי את החדר','none');
  assert.match(partial.text,/חדר הראל.*חדר טל/);
  assert.doesNotMatch(partial.text,/מטבח/);
  f.child(proposal('rooms','clean','clarify_room',['directive','Clean'],['room','hallway'],['join','and'],['unresolved','Room 17']));
  const mixed = await f.reply('unknown','Clean hallway and Room 17','none');
  assert.match(mixed.text,/בקשה מלאה.*מסדרון.*מטבח/);
  assert.doesNotMatch(mixed.text,/Room 17|התחלתי/);
  const capabilities = await f.reply('capabilities','What can Jessica do?', 'verified');
  assert.match(capabilities.text,/13 חדרים.*זמינות/);
  const life = await f.reply('maintenance','How much life is left on the filter?', 'verified');
  assert.match(life.text,/מסנן.*16% \(עודכן 2 בינואר 2025 בשעה 11:04\).*24 שעות/);
  assert.match(life.text,/מברשת ראשית — אין נתונים/);
  assert.match(life.text,/חומר ניקוי — זוהה, שקית אבק — לא ידוע/);
  assert.doesNotMatch(life.text,/untrusted HA field/);
  const totals = await f.reply('statistics','סטטיסטיקות הניקוי של גסיקה', 'verified');
  assert.match(totals.text,/^סך הכול 45 ניקויים, 340 מ״ר, זמן הניקוי לא זמין\. לפי/);
  for (const [read, question, expected] of [
    ['rooms','בנסון, אילו חדרים יש לג׳סיקה במפה?',rooms],
    ['capabilities','בנסון, מה ג׳סיקה יודעת לעשות כרגע?',capabilities],
    ['maintenance','איך מצב הפילטר של ג׳סיקה היום?',life],
    ['statistics','כמה ג׳סיקה ניקתה עד היום בסך הכול?',totals],
  ] as const) {
    f.child({read,report:readAnswer});
    const reply = await f.reply('semantic-'+read,question,'verified');
    assert.equal(reply.text,expected.text);
    f.child(proposal(read,read,'read',['directive',question]));
    assert.equal((await f.reply('proposal-'+read,question,'verified')).text,expected.text);
  }
  f.controls.dockFields = {...attrs, selected_map_id:9};
  assert.match((await f.reply('stale-map','אילו חדרים ג׳סיקה יכולה לנקות?', 'none')).text,/לא הצלחתי/);
  f.child(clarify);
  assert.doesNotMatch((await f.reply('stale-room','נקי את החדר','none')).text,/חדר טל/);
  assert.equal(f.statusReads,7); // Status plus direct and both semantic forms of maintenance and statistics.
  assert.deepEqual(f.dispatched,[]);
});

for (const edited of [false,true]) test('restoring high wetness protects the wash interval, edited=' + edited, async t => {
  const preferences: Preferences = {lifetime:'temporary',wetness:15};
  const f = await setup(t,{room:'kitchen',profile:{preferences,maxDispatches:3}});
  const ha = f.ha!;
  ha.attrs.wetness_level = 30;
  ha.selectors['number.jesica_wetness_level']![0] = '30';
  ha.selectors['select.jesica_self_clean_frequency']![0] = 'by_time';
  ha.selectors['number.jesica_self_clean_time'] = ['20',{min:10,max:20,step:5}];
  await f.reply('temporary-water','נקי את המטבח עם רטיבות 15','verified');
  assert.equal(ha.attrs.wetness_level,15);
  f.select(f.sessions[0]!);
  if (edited) ha.selectors['number.jesica_self_clean_time'] = ['25',{min:10,max:40,step:5}];
  f.terminal();
  assert.equal(factData(await f.event()).release,edited ? 'conflict' : 'released');
  assert.equal(f.restores,edited ? 0 : 1);
  assert.equal(ha.attrs.wetness_level,edited ? 15 : 30);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner === null,!edited);
});

for (const interval of [20,15]) test('frequency restore verifies the coupled wash interval, returned ' + interval, async t => {
  const preferences: Preferences = {lifetime:'temporary',wash:{by:'room'}};
  const f = await setup(t,{room:'kitchen',profile:{preferences,maxDispatches:3}});
  const ha = f.ha!, post = ha.transport.post;
  const response = await f.reply('room-wash','נקי את המטבח עם שטיפת מטליות לפי חדר','verified');
  assert.match(response.text,/שטיפת מטליות אחרי כל חדר/);
  assert.equal(ha.selectors['select.jesica_self_clean_frequency']![0],'by_room');
  ha.transport.post = async (...args) => {
    const result = await post(...args);
    ha.selectors['number.jesica_self_clean_area']![0] = String(interval);
    return result;
  };
  f.select(f.sessions[0]!);
  f.terminal();
  assert.equal(factData(await f.event()).release,interval === 20 ? 'released' : 'conflict');
  assert.equal(ha.selectors['select.jesica_self_clean_frequency']![0],'by_area');
  assert.equal(ha.effects.length,3);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner === null,interval === 20);
});

test('only an explicit save matches a persistent grant and keeps the wash interval after release', async t => {
  const command = 'Clean kitchen with wash every 15 minutes';
  const preferences: Preferences = {lifetime:'persistent',wash:{by:'time',minutes:15}};
  const f = await setup(t,{room:'kitchen',profile:{preferences,maxDispatches:3}});
  const ha = f.ha!;
  ha.selectors['number.jesica_self_clean_time'] = ['20',{min:10,max:50,step:5}];
  // The inactive time selector cannot prove a baseline while washing by area.
  assert.match((await f.reply('inactive',command + ' and save settings','none')).text,/לא שלחתי/);
  assert.deepEqual(ha.effects,[]);
  ha.selectors['select.jesica_self_clean_frequency']![0] = 'by_time';
  assert.match((await f.reply('temporary',command,'none')).text,/לא שלחתי/);
  assert.deepEqual(ha.effects,[]);
  const saved = await f.reply('save',command + ' and save settings','verified');
  assert.match(saved.text,/שטיפת מטליות כל 15 דקות.*שמרתי/);
  f.select(f.sessions[0]!);
  f.terminal();
  assert.equal(factData(await f.event()).release,'released');
  assert.equal(ha.selectors['select.jesica_self_clean_frequency']![0],'by_time');
  assert.equal(ha.selectors['number.jesica_self_clean_time']![0],'15');
  assert.equal(ha.attrs.wetness_level,ha.original.wetness_level);
  assert.deepEqual(ha.starts,[{entity_id:entity,segments:12}]);
  assert.equal(ha.effects.length,2);
  assert.equal(f.restores,0);
});

for (const controls of [false,true]) test('simulated reviewed set preserves exact scope through ' +
  (controls ? 'pause and dock' : 'natural completion'), async t => {
  const enabled = fixture().registry.rooms.filter(room => room.enabled).reverse();
  const selected = controls ? enabled.slice(0,3) : enabled;
  const rooms = selected.map(room => room.slug);
  const f = await setup(t,{reviewedSet:{rooms,controls}});
  const reply = await f.reply('set','נקי את ' + selected.map(room => room.label).join(', '),'verified');
  assert.match(reply.text,/^ג׳סיקה קיבלה את המשימה לנקות/);
  const session = f.sessions[0]!;
  f.select(session);
  assert.deepEqual(session.correlation.plan.rooms.map(room => room.slug),rooms);
  if (controls) {
    f.progressMinute();
    await f.start('pause',target,'pause');
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,session.correlation.owner);
    await f.start('dock',target,'dock');
    t.mock.timers.tick(120_000);
  } else {
    assert.deepEqual(f.ha!.starts,[{entity_id:entity,segments:selected.map(room => room.segmentId)}]);
    f.activeTask();
    assert.match((await f.reply('pause','השהי את הניקוי','none')).text,/לא שלחתי/);
    f.terminal();
  }
  const result = factData(await f.event());
  assert.equal(result.completion,controls ? 'interrupted' : 'inferred');
  assert.equal(result.release,'released');
  assert.deepEqual(f.dispatched,controls ? ['clean','pause','dock'] : ['clean']);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
});

test('ordinary cleaning of the home binds reviewed exclusions, task 1 and one native history cycle', async t => {
  const f = await setup(t, {home:true});
  const run = await f.start('full-home');
  f.terminal();
  assert.equal(factData(await f.event()).release,'released');
  const archive = await f.lookup(`operation:${run.correlation.owner.operationId}`);
  assert(archive.version === '7');
  const proof = archive.ownedCompletion.notification.proof;
  assert(proof.version === '4');
  assert.equal(proof.start.geometry,run.correlation.plan.homeGeometrySha256);
  assert.deepEqual(proof.segments,[]);
});

test('Dreame restores Standard at task completion, only wetness needs a write', async t => {
  const f = await setup(t,{profile:true});
  f.controls.lockedRoute = f.controls.resetRoute = true;
  await f.start('automatic-standard');
  f.terminal();
  assert.equal(factData(await f.event()).release,'released');
  assert.equal(f.restores,1);
});

for (const edited of ['none','during','between']) test('Dreame unlocks the same route after cleaning, intervening edit=' + edited, async t => {
  const f = await setup(t,{profile:true});
  f.controls.lockedRoute = true;
  await f.start('locked-route');
  if (edited === 'during') f.controls.progressFields = { cleaning_route:'Standard' };
  if (edited === 'between') f.controls.editBetweenWrites = true;
  f.terminal();
  assert.equal(factData(await f.event()).release,edited === 'none' ? 'released' : 'conflict');
  assert.equal(f.restores,edited === 'none' ? 2 : edited === 'between' ? 1 : 0);
});

for (const home of [false,true]) test('owned interruption verified stop retains custody away from dock, home ' + home, async t => {
  const f = await setup(t, {pair:!home,home,stopTrial:true});
  const clean = await f.start('original');
  if (!home) f.controls.duringStop = () => {
    // Recorder order: scope clears while task 3 is still sampled, then task 0 and STANDBY.
    const sample = (value:number) => f.stateFrame({entity_id:entity,state:'cleaning',last_updated:iso(),
      attributes:{active_segments:value ? [] : null,task_status_device_observation:{value,source_read_at:iso()}}});
    const cleared = {active_segments:undefined,active_cruise_points:{}};
    sample(3);
    t.mock.timers.tick(1);
    f.taskFrame('SEGMENT_CLEANING',false,0,cleared);
    sample(0);
    f.taskFrame('STANDBY',true,0,cleared);
    f.taskFrame('STANDBY',true,0,cleared);
  };
  await f.start('stop',target,'stop');
  const held = await f.lookup('device:jessica-vacuum');
  assert.equal(held.version,'9');
  assert.deepEqual(held.resource.owner,clean.correlation.owner);
  assert.equal(f.messages.length,2);
  if (!home) f.controls.terminalFields = { status: 'PAUSED' };
  f.terminal(); f.controls.ready = false;
  const stopped = factData(await f.event());
  assert.equal(stopped.completion,'interrupted');
  assert.equal(stopped.release,'awaiting_readiness');
  if (!home) {
    // A stop has no witnessed return-to-base. PAUSED cannot clear its barrier.
    f.controls.ready = true;
    assert.equal(factData(await f.event()).release,'awaiting_readiness');
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,clean.correlation.owner);
  }
  assert.equal(f.messages.length,3);
  assert.equal(f.messages[2].text, 'הניקוי הופסק לבקשתך.');
});

for (const replacement of ['scoped start','activity after STANDBY'])
test('stop loses its witness on ' + replacement,async t=>{
  const f = await setup(t,{pair:true,stopTrial:true});
  const clean = await f.start('original');
  f.controls.duringStop = () => {
    if (replacement === 'scoped start') return f.taskFrame('SEGMENT_CLEANING',false,0);
    const cleared = {active_segments:undefined,active_cruise_points:{}};
    f.taskFrame('STANDBY',true,0,cleared);
    t.mock.timers.tick(1);
    f.stateFrame({entity_id:entity,state:'cleaning',last_updated:iso(),
      attributes:{active_segments:[],task_status_device_observation:{value:3,source_read_at:iso()}}});
    f.taskFrame('SEGMENT_CLEANING',false,0,cleared);
  };
  f.activeTask();
  const answer = await f.reply('stop','עצור את הניקוי','possible');
  assert.match(answer.text,/ייתכן.*לא אנסה שוב/);
  assert.deepEqual(f.dispatched,['clean','stop']);
  const held = await f.lookup('device:jessica-vacuum');
  assert.equal(held.resource.uncertain,true);
  assert.deepEqual(held.resource.owner,clean.correlation.owner);
});

for (const fault of ['restart','expire','missing','replacement'] as const)
  test('owned interruption rejects ' + fault, { timeout: 55_000 }, async t => {
    const f = await setup(t, { profile:fault === 'expire' });
    await f.start('original');
    const original = await f.lookup('device:jessica-vacuum');
    if (fault === 'restart') await f.restart();
    else f.controls.controlFault = fault;
    f.activeTask();
    const denied = fault === 'restart' || fault === 'expire';
    const answer = await f.reply('pause','השהי את הניקוי',denied ? 'none' : 'possible');
    assert.match(answer.text,denied ? /לא שלחתי/ : /ייתכן.*לא אנסה שוב/);
    assert.equal(f.dispatched.filter(step => step === 'pause').length,denied ? 0 : 1);
    const held = await f.lookup('device:jessica-vacuum');
    if (denied) assert.deepEqual(held,original);
    else {
      assert.equal(held.version,'9');
      assert.equal(held.resource.uncertain,true);
      assert.deepEqual(held.resource.owner,original.resource.owner);
    }
    assert.equal(f.messages.length,2);
  });

for (const profile of [false,true]) test('owned interruption suppresses completion, restores only temporary settings and releases after readiness ' + profile, async t => {
  const f = await setup(t,{profile});
  const clean = await f.start('original');
  f.progressMinute();
  await f.start('second',target,'pause');
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,clean.correlation.owner);
  if (profile) {
    // Generations 19–21 ended with PAUSED and no subsequent CHARGING/BACK_HOME task event.
    f.controls.duringDock = () => f.taskFrame('PAUSED', true, clean.segment);
    f.controls.omitTaskEvents = true;
    f.controls.rowFields = { completed: false, cleaning_time:'1 min' };
  }
  await f.start('third',target,'dock');
  assert.equal(f.restores,0);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,clean.correlation.owner);
  t.mock.timers.tick(120_000); f.controls.ready = false;
  const waiting = factData(await f.event());
  assert.equal(waiting.completion,'interrupted');
  assert.equal(waiting.release,'awaiting_readiness');
  assert.equal(f.restores,0);
  f.controls.ready = true;
  if (profile) {
    // A fresh dock event cannot make an old device task sample current.
    f.controls.duringRead = () => {
      f.controls.dockFields = { task_status_device_observation: { value: 0, source_read_at: clean.dispatchedAt } };
    };
    assert.equal(factData(await f.event()).release,'awaiting_readiness');
    delete f.controls.dockFields;
    assert.equal(f.restores,0);
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,clean.correlation.owner);
    f.controls.duringRead = f.repeatDock;
  }
  const ended = factData(await f.event());
  assert.equal(ended.completion,'interrupted');
  assert.equal(ended.release,'released');
  assert.equal(f.restores,profile ? 2 : 0);
  assert.equal(f.messages.length,4); assert.equal(f.messages[3].text, 'הניקוי הופסק לבקשתך.');
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
});

for (const interrupted of [false,true]) test('temporary suction returns to Quiet after ' + (interrupted ? 'owned dock' : 'natural completion'), async t => {
  const f = await setup(t,{profile:'suction'});
  const clean = await f.start('clean');
  f.controls.omitTaskEvents = true;
  if (interrupted) {
    f.progressMinute();
    await f.start('pause',target,'pause');
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,clean.correlation.owner);
    // Generation 23 task events arrived between return_to_base and physical dock verification.
    f.controls.duringDock = () => {
      f.taskFrame('PAUSED',true,clean.segment);
      for (const completed of [false,true]) {
        t.mock.timers.tick(completed ? 1468 : 2740);
        f.taskFrame('BACK_HOME',completed,clean.segment,{active_segments:undefined,active_cruise_points:{}});
      }
    };
    await f.start('dock',target,'dock');
    f.controls.rowFields = {completed:false,cleaning_time:'1 min'};
  } else {
    // Generation 22 returned naturally without a control command.
    f.terminal();
    f.taskFrame('CHARGING',true,clean.segment);
    f.controls.rowFields = {completed:true,cleaning_time:'2 min'};
  }
  assert.equal(f.restores,0);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,clean.correlation.owner);
  t.mock.timers.tick(1000);
  const outcome = factData(await f.event());
  assert.equal(outcome.completion,interrupted ? 'interrupted' : 'inferred');
  assert.equal(outcome.release,'released');
  assert.equal(f.restores,1);
  assert.equal(f.messages.length,interrupted ? 4 : 2);
  assert.equal(f.messages.at(-1).text,interrupted ? 'הניקוי הופסק לבקשתך.' : 'לפי היסטוריית המכשיר, מחזור הניקוי שביקשת הסתיים.');
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
  const archive = await f.lookup(`operation:${clean.correlation.owner.operationId}`);
  assert(archive.version === '7' && archive.ownedCompletion.notification.proof.version === (interrupted ? '5' : '4'));
});

for (const outcome of ['failed','interrupted','uncertain'] as const) test('terminal outcome before restoration: ' + outcome, async t => {
  const f = await setup(t,{pair:true,profile:true});
  const original = await f.start('clean');
  // Exercise both paths against the same immutable launch. The stopped
  // projection reads a copy before the live-event fixture claims delivery.
  if (outcome === 'failed') await t.test('stopped blocked rooms require exact original owner, failed cycle, revision and post-restore readiness',
    () => checkStoppedRecovery(f,original.correlation));
  f.controls.ready = false;
  f.controls.omitDock = true;
  f.controls.historyOffset = 131;
  f.controls.rowFields = { completed:false, cleaned_area:'0 m²', cleaning_time:'3 min',
    ...(outcome === 'failed' ? {mop_pad:'Installed', blocked_rooms:{7:'Blocked by detected carpet',10:'Blocked by detected carpet'},
      cleanup_method:'Default mode',multiple_cleaning_time:Math.floor(Date.now()/1000)+400,pet:false} : {}),
    ...(outcome === 'interrupted' ? {interrupt_reason:'Cancelled'} : {}) };
  f.controls.progressFields = {cleaned_area:0};
  f.terminal();
  t.mock.timers.tick(190_000);
  if (outcome === 'failed') f.stateFrame({entity_id:entity,state:'error',last_updated:iso(),attributes:{
    has_error:true,error:'Route',returning:true,docked:false,active_segments:null,selected_map_id:1,
    task_status_device_observation:{value:0,source_read_at:iso()} }});
  t.mock.timers.tick(35_000);
  if (outcome === 'failed') {
    f.controls.proof=false; f.controls.omitDock=false;
    f.taskFrame('CHARGING',true,10);
    await f.event();
    assert.equal(f.messages.length,1);
    f.controls.proof=true; f.controls.omitDock=true; f.controls.omitTaskEvents=true;
    t.mock.timers.tick(7_000);
  }
  const result = await f.event();
  assert.equal(factData(result).completion,outcome);
  assert.notEqual(result.outcome.status,'success');
  assert.equal(f.messages.length,2);
  assert.equal(f.messages[1].to,target);
  assert.match(f.messages[1].text, {failed:/נכשל/,interrupted:/^הניקוי שביקשת הופסק לפני שהושלם\.$/u,uncertain:/לא ניתן לאמת/}[outcome]);
  assert.equal(f.restores,0);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,original.correlation.owner);
  const archive = await f.lookup(('operation:'+original.correlation.owner.operationId) as `operation:${string}`);
  assert.equal(archive.version,'7');
  assert.equal(archive.ownedCompletion.notification.proof.terminal.successful,false);
  f.controls.omitDock = false;
  await f.event();
  assert.equal(f.messages.length,2);
  assert.equal(f.restores,0);
  f.controls.ready = true;
  const final = factData(await f.event());
  assert.equal(final.completion,outcome);
  assert.equal(final.release,outcome==='uncertain'?'conflict':'released');
  assert.equal(f.restores,outcome==='uncertain'?0:1);
  assert.equal(f.messages.length,2);
});

test('terminal outcome with lost send acknowledgement retains the grant across restart', {timeout:20_000}, async t => {
  const f = await setup(t,{home:true,warnings:'notify'});
  const original = await f.start('home');
  f.terminal();
  f.controls.rowFields = {completed:false,cleaned_area:'0 m²'};
  f.loseAck();
  const first = await f.event();
  assert.equal(factData(first).delivery,'unknown');
  assert.equal(first.effects.reconciliation.required,true);
  f.recoverAck();
  t.mock.timers.tick(1000);
  await f.faultEvent(true);
  assert.match(f.messages.at(-1).text,/מברשת/);
  assert.equal(f.calls.sockets,1);
  await f.restart();
  const result = await f.event();
  assert.equal(factData(result).delivery,'unknown');
  assert.equal(factData(result).completion,'uncertain');
  assert.equal(f.messages.length,3);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,original.correlation.owner);
});

async function checkStoppedRecovery(f: Awaited<ReturnType<typeof setup>>, {owner,plan}: Session['correlation']) {
  const keys = ['device:jessica-vacuum','operation:'+owner.operationId,'request:'+owner.requestKey,'under-test:'+plan.underTestId] as (keyof StateRecords)[];
  const rows = await Promise.all(keys.map(async key => ({key,value:await f.lookup(key)})));
  const prior = structuredClone(rows);
  const base = fixture('.',()=>new Date()),registry = loadRegistry(base.registry), profile = plan.profile!;
  const at = Date.now(), stamp = (s:number)=>new Date(at+s*1000).toISOString();
  const priorHead = Math.floor(at/1000)-3600;
  const row = {timestamp:Math.floor(at/1000)+130,completed:false,status:'Room cleaning',cleaning_time:'3 min',
    cleaned_area:'0 m²',blocked_rooms:{7:'Blocked by detected carpet',10:'Blocked by detected carpet'}};
  const history = {entity_id:COMPLETION_HISTORY_ENTITY,state:new Date(row.timestamp*1000).toISOString(),last_updated:stamp(406),
    attributes:{'12-14 19:58':row,'12-14 17:00':{timestamp:priorHead}}};
  const snapshot = (restored:boolean) => {
    const observedAt=stamp(restored?422:418);
    return {...base.evidence,map:{...base.evidence.map!,observedAt},status:{...base.evidence.status,observedAt,sourceUpdatedAt:observedAt},
      taskStatus:{state:'completed',observedAt,sourceUpdatedAt:stamp(364)},
      profile:{...profile,fields:profile.fields.map(field=>field.key!=='wetness'?field:
        {...field,previous:restored?25:20,updatedAt:restored?stamp(420):stamp(-0.01)})}};
  };
  const readiness = {deviceEntity:registry.mapBinding.deviceEntity,observedAt:stamp(423),sourceReadAt:stamp(423),
    state:'docked',task:0,charging:'charging',hasError:false,pendingTask:false,stationIdle:true};
  const beforeRestore=snapshot(false),restored=snapshot(true);
  const index = await f.lookup(('operation:'+owner.operationId) as `operation:${string}`);
  const start = index.result.data;
  assert(start && 'observation' in start && start.observation?.profileUpdatedAt);
  beforeRestore.profile.fields.at(-1)!.updatedAt=start.observation.profileUpdatedAt.at(-1)!;
  const evidence = {kind:'blocked-rooms' as const,registry,history,priorHead,readiness,beforeRestore,restored,now:at+423000};
  const release = planStoppedJessicaRelease;
  assert.throws(()=>release(rows));
  assert.deepEqual(release(rows,undefined,{...evidence,restored:null}),[]);
  for (const changed of [{completed:true},{blocked_rooms:{7:'Blocked'}},{blocked_rooms:{7:'Blocked',12:'Foreign'}},
    {cleaned_area:'2 m²'},{interrupt_reason:'Cancelled'},{saved_map_id:2}]) {
    assert.throws(()=>release(rows,undefined,{...evidence,history:{...history,attributes:{...history.attributes,'12-14 19:58':{...row,...changed}}}}));
  }
  const premature = {...beforeRestore.taskStatus,sourceUpdatedAt:stamp(60)};
  assert.throws(()=>release(rows,undefined,{...evidence,beforeRestore:{...beforeRestore,taskStatus:premature},restored:{...restored,taskStatus:premature}}));
  const edited = structuredClone(beforeRestore);edited.profile.fields.at(-1)!.updatedAt=stamp(410);
  for (const change of [{beforeRestore:edited},{restored:beforeRestore},{readiness:{...readiness,stationIdle:false}},{priorHead:0}])
    assert.throws(()=>release(rows,undefined,{...evidence,...change}));
  assert.throws(()=>release(rows.slice(0,3),undefined,evidence));
  assert.throws(()=>release(rows,{},evidence));
  const writes = release(rows,undefined,evidence);
  assert.deepEqual(writes.map(w=>w.key),['device:jessica-vacuum']);
  const released = writes[0]!.after;
  assert('resource' in released && released.resource.owner===null && released.resource.generation===owner.generation);
  assert.deepEqual(rows,prior);
}

for (const conflict of ['none','interrupt','blocked','foreign']) test('dock before history preserves terminal outcome, conflict ' + conflict, async t => {
  const f = await setup(t);
  const run = await f.start('late-history');
  if (conflict==='blocked' || conflict==='foreign')
    f.controls.dockFields = {blocked_rooms:{[conflict==='blocked'?run.segment:12]:'Blocked by detected carpet'}};
  f.terminal(); f.controls.proof = false;
  f.taskFrame('CHARGING',true,run.segment);
  await f.event();
  assert.equal(f.messages.length,conflict==='foreign'?2:1);
  if (conflict==='foreign') assert.match(f.messages[1].text,/לא ניתן לאמת/);
  t.mock.timers.tick(7_000);
  f.controls.proof=true; f.controls.omitDock=true; f.controls.omitTaskEvents=true;
  if (conflict==='interrupt') f.controls.rowFields = {completed:true,interrupt_reason:'Cancelled'};
  const report = factData(await f.event());
  assert.equal(report.completion,conflict==='none'?'inferred':conflict==='foreign'?'unknown':'uncertain');
  assert.equal(f.messages.length,2);
  if (conflict!=='none') {
    if (conflict!=='foreign') assert.match(f.messages[1].text,/לא ניתן לאמת/);
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,run.correlation.owner);
  }
});

test('a witnessed end without history holds until a separate verified resolution', async t => {
  const f = await setup(t), run = await f.start('missing-outcome');
  f.terminal(); f.controls.proof = false;
  f.controls.ready=false;
  f.taskFrame('CHARGING', true, run.segment);
  await f.event();
  assert.equal(f.messages.length,1);
  t.mock.timers.tick(60_000);
  f.controls.ready=true;
  const report = await f.event();
  assert.equal(factData(report).advisory,'unverified');
  assert.equal(f.messages.length,2);
  assert.match(f.messages[1].text,/לא ניתן לאמת/);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,run.correlation.owner);
  f.controls.proof = true;
  const resolution = await f.event();
  assert.equal(factData(resolution).completion,'inferred');
  assert.equal(factData(resolution).release,'released');
  assert.deepEqual(f.messages.map(m=>m.text).slice(2),[endText]);
});

test('profile restoration after unconfirmed delivery still requires independent readiness and readback', async t => {
  const f = await setup(t, { profile:true });
  await f.start('quick-route');
  f.terminal(); f.controls.ready = false; f.loseAck();
  const result = factData(await f.event());
  assert.equal(result.delivery,'unknown');
  assert.equal(result.release,'awaiting_readiness');
  assert.equal(f.restores,0);
  await f.restart(); f.controls.ready = true;
  f.controls.dockFields = {active_areas:[[1,2,3,4]]};
  assert.equal(factData(await f.event()).release,'awaiting_readiness');
  assert.equal(f.restores,0);
  delete f.controls.dockFields;
  assert.equal(factData(await f.event()).release,'released');
  assert.equal(f.restores,2);
  assert.equal(f.messages.length,2);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
});

for (const fault of ['newer-value','service-race']) test('profile restoration refuses ' + fault, async t => {
  const f = await setup(t, {profile:true});
  await f.start('external-edit');
  f.terminal();
  if (fault === 'newer-value') f.retouch();
  else f.controls.editDuringRestore = true;
  assert.equal(factData(await f.event()).release,'conflict');
  assert.equal(f.restores,0);
  assert.equal(f.messages.length,2);
});

for (const home of [true,false]) test('ordinary cleaning refuses contradictory task kind for home=' + home, async t => {
  const f = await setup(t,{home});
  await f.start('task-scope-change');
  f.controls.progressFields = {task_status_device_observation:{value:home ? 3 : 1,source_read_at:iso()}};
  f.terminal();
  assert.equal((await f.event()).outcome.disposition,'unresolved');
  assert.equal(f.messages.length,1);
});

test('profile restoration with a lost ACK retains custody without another write or delivery', async t => {
  const f = await setup(t, {profile:true});
  const run = await f.start('lost-restore');
  f.terminal(); f.controls.loseRestoreAck = true;
  for (let n = 0; n < 2; n++) {
    assert.equal(factData(await f.event()).release,'conflict');
    assert.equal(f.restores,1);
    assert.equal(f.messages.length,2);
    const held = await f.lookup('device:jessica-vacuum');
    assert(held.version === '8');
    assert.equal(held.restoration,'claimed');
    assert.deepEqual(held.resource.owner,run.correlation.owner);
  }
});

test('family grant binds multi-room evidence, notification and release to the original private requester', async t => {
  const peer = '+12025550201';
  const f = await setup(t, { pair: true, expectedPeer: peer, configure(cfg) {
    const auth = cfg.completionAuthority!;
    auth.family = [{ subject: 'ilana', notify: { ...auth.notify, authorityRef: 'member-notify' },
      reconcile: { ...auth.reconcile!, authorityRef: 'member-release' } }];
  } });
  const run = await f.start('family-clean', peer);
  assert.equal(run.correlation.owner.requesterId, 'ilana');
  f.terminal();
  const result = await f.event();
  assert.equal(factData(result).release, 'released');
  const archive = await f.lookup(`operation:${run.correlation.owner.operationId}`);
  assert(archive.version === '7');
  const grant = archive.ownedCompletion.notification;
  assert.equal(grant.authority.ref, 'member-notify');
  assert.equal(grant.notification.route.target, peer);
  assert.deepEqual(f.messages.map(m => m.to), [peer, peer]);
  assert.equal(grant.proof.version, '4');
  assert.deepEqual(grant.proof.segments, [8,7]);
  assert.equal(f.messages.length, 2);
});

test('two consecutive private room requests, verified start, authorized completion, archive and guarded release', { timeout: 20_000 }, async t => {
  const f = await setup(t), archives = [];
  for (const n of [1, 2]) {
    const run = await f.start('incoming-' + n), owner = run.correlation.owner;
    if (n === 2) f.controls.terminalFields = { active_segments: [] };
    assert.equal(owner.generation, n); assert.equal(run.correlation.origin.messageId, 'incoming-' + n);
    const key = `operation:${owner.operationId}` as const;
    const original = await f.lookup(key), history = await f.lookup(`request:${owner.requestKey}`);
    f.terminal();
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, owner);
    assert.equal(f.messages.length, 2 * n - 1);
    const completed = await f.event();
    assert.equal(completed.facts.verified, true);
    assert.equal(factData(completed).completion, 'inferred'); assert.equal(factData(completed).successDependentActions, false);
    assert.deepEqual(completed.facts.verificationScope, ['inferred_room_cleaning_completion']);
    assert.equal(factData(completed).release, 'released'); assert.equal(factData(completed).delivery, 'confirmed');
    const archive = await f.lookup(key);
    assert(archive.version === '7'); assert.deepEqual(archive.result, original.result);
    assert.deepEqual(archive.correlation, run.correlation); assert.deepEqual(await f.lookup(`request:${owner.requestKey}`), history);
    const grant = archive.ownedCompletion.notification!;
    assert.equal(grant.proof.version, '3'); assert.equal(grant.proof.identity.kind, 'inferred-room-history');
    assert.equal(grant.authority.subject, subject); assert.equal(grant.proof.ownerGeneration, n);
    assert(archive.nativeDelivery && 'messageId' in archive.nativeDelivery && !('intentId' in archive.nativeDelivery));
    assert.equal(grant.notification.content, endText); assert.equal(archive.nativeDelivery.identity, grant.notification.identity);
    assert.equal(archive.nativeDelivery.messageId, f.messages.at(-1).messageId);
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource, { generation: n, owner: null, inFlight: null, uncertain: false });
    archives.push({ key, archive:{...archive,nativeDelivery:archive.nativeDelivery} }); assert.equal(f.messages.length, n * 2);
  }
  assert.equal(f.sessions.length, 2); assert.notEqual(archives[0]!.key, archives[1]!.key);
  assert.notEqual(archives[0]!.archive.nativeDelivery.messageId, archives[1]!.archive.nativeDelivery.messageId);
  assert.notEqual(archives[0]!.archive.nativeDelivery.identity, archives[1]!.archive.nativeDelivery.identity);
  for (const { key, archive } of archives) assert.deepEqual(await f.lookup(key), archive);
  assert.deepEqual(f.messages.map(m => m.text), [startText, endText, startText, endText]);
  assert.equal(new Set(f.messages.map(m => m.messageId)).size, 4);
});

test('reopen the archived first operation, reject missing and previous same-room proof for the second', { timeout: 20_000 }, async t => {
  const f = await setup(t), first = await f.start('first');
  f.terminal(); f.controls.ready = false; await f.event();
  assert.equal((await f.lookup(`operation:${first.correlation.owner.operationId}`)).version, '7');
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, first.correlation.owner);
  await f.restart(); f.controls.ready = true; const resumed = await f.event();
  assert.equal(resumed.facts.verified, true); assert.equal(factData(resumed).delivery, 'confirmed');
  assert.equal(factData(resumed).release, 'released'); assert.equal(resumed.content, null);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner, null);
  await f.event(); assert.equal(f.messages.length, 2);
  const second = await f.start('second'); f.terminal(); f.controls.proof = false;
  assert.equal((await f.event()).outcome.disposition, 'unresolved');
  f.controls.proof = true; f.select(first);
  assert.equal((await f.event()).outcome.disposition, 'unresolved');
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, second.correlation.owner);
  assert.equal(f.messages.length, 3);
});

test('a pause after conflicting activity cannot recover the original task binding',{timeout:15000},async t=>{
  const f=await setup(t,{warnings:'notify'}), {correlation:{owner}}=await f.start('pause-wrong-task');
  t.mock.timers.tick(1000);
  f.progress({active_segments:[12],started:true,running:true,paused:false,docked:false});
  const paused={started:true,running:false,paused:true,docked:true,washing_paused:true,error:'No error',low_water_warning:'No warning'};
  t.mock.timers.tick(1000);
  await f.faultEvent(false,false,paused);
  t.mock.timers.tick(123000);
  const event=await f.observation(paused);
  assert.equal(factData(event).advisory,undefined);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,owner);
  assert.deepEqual(f.messages.map(m=>m.text),[startText]);
});

test('a persistent unexpected pause and a conflicting terminal each produce one separate notice',async t=>{
  const f = await setup(t,{warnings:'notify'}), run = await f.start('pause-gap');
  const paused = {started:true,running:false,paused:true,docked:true,washing_paused:true,error:'No error',low_water_warning:'No warning'};
  t.mock.timers.tick(1000);
  assert.equal((await f.faultEvent(false,false,paused)).effects.status,'none');
  t.mock.timers.tick(123000);
  const pause = await f.observation(paused);
  assert.equal(factData(pause).advisory,'pause');
  assert.equal(pause.executionMode,'deterministic');
  assert.match(f.messages[1].text,/עדיין מושהה/);
  t.mock.timers.tick(1000);
  assert.equal((await f.observation(paused)).outcome.disposition,'suppressed');
  t.mock.timers.tick(1000);
  f.progress({...paused,washing:true});
  t.mock.timers.tick(1000);
  f.progress(paused);
  t.mock.timers.tick(31_000);
  assert.equal((await f.observation(paused)).outcome.disposition,'suppressed');
  assert.equal(f.messages.length,2);
  f.controls.progressFields={...paused,docked:false,washing_paused:false,paused:false,running:true,cleaned_area:2};
  t.mock.timers.tick(1000);
  await f.faultEvent(false,false,f.controls.progressFields);
  f.controls.extraRow=true;
  f.terminal();
  const gap = await f.event();
  assert.equal(factData(gap).advisory,'unverified');
  assert.equal(gap.facts.verified,false);
  await f.restart();
  await f.event();
  assert.equal(f.messages.length,3);
  assert.match(f.messages[2].text,/לא ניתן לאמת/);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,run.correlation.owner);
  assert.deepEqual(f.dispatched,['clean']);
  assert.equal(f.runs.length,0);
});

test('verified room end releases independently of unknown coverage and delivery', {timeout:25000}, async t=>{
  const f=await setup(t,{warnings:'notify'});
  f.controls.dockFields={...profileFixture().attrs,battery:100};
  f.child(proposal('rooms','clean','request',['directive',"שלח את ג'סיקה למקות"],['room','שירותי אורחים']));
  assert.equal((await f.reply('room-end',"שלח את ג'סיקה למקות שירותי אורחים",'verified')).text,startText);
  const run=f.sessions.at(-1)!;
  f.select(run);
  const key=`operation:${run.correlation.owner.operationId}` as const;
  const start=await f.lookup(key);
  assert.equal(start.version,'3');
  assert.equal(f.runs.length,1);
  await returnWithFault(t,f,run.segment);
  f.loseAck();
  const send=outbound.sendText!;
  outbound.sendText=async args=>{
    t.mock.timers.tick(1056);
    f.stateFrame(dockState(iso(),f.controls));
    return send(args);
  };
  t.after(()=>{outbound.sendText=send;});
  const result=await f.event();
  outbound.sendText=send;
  assert.equal(factData(result).release,'released');
  assert.equal(factData(result).completion,'uncertain');
  assert.equal(factData(result).delivery,'unknown');
  assert.equal(factData(result).physicalCustodyReleased,true);
  assert.notEqual(result.outcome.status,'success');
  assert.equal(result.facts.verified,false);
  assert.equal(result.effects.reconciliation.required,true);
  assert.deepEqual(result.facts.verificationScope,[]);
  const archive=await f.lookup(key);
  assert.equal(archive.version,'7');
  assert.deepEqual(archive.result,start.result);
  assert.equal(archive.nativeDelivery,null);
  const proof=archive.ownedCompletion.notification.proof;
  assert.equal(proof.identity.kind,'verified-room-end');
  assert.equal(proof.identity.corroboration,'segment-docking-paused');
  assert.equal(proof.terminal.successful,false);
  assert.equal(proof.terminal.historyRef,null);
  assert.equal(proof.ownerGeneration,run.correlation.owner.generation);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
  assert.equal(f.messages.length,4);
  assert.match(f.messages[3]!.text,/המשימה של ג׳סיקה הסתיימה\. לא ניתן לאמת/);
  assert.notEqual(f.messages[3]!.text,endText);
  f.recoverAck();
  await f.restart(); await f.event();
  assert.equal(f.messages.length,4);
  assert.equal(f.runs.length,1);
  assert.deepEqual(f.dispatched,['clean']);
  assert.equal(f.restores,0);
  await f.reply('room-end-recovery','מה המצב של ג׳סיקה?','status',target,true,undefined,true);
  assert.match(f.messages[4]!.text,/לא ניתן לאמת את מסירת ההודעה הקודמת/);
  assert.doesNotMatch(f.messages[4]!.text,/סיום ניקוי לפי היסטוריית/);
  assert.deepEqual(await f.lookup(key),archive);
  assert.deepEqual(f.serviceFailures,[]);
});

async function roomReturn(t:TestContext,f:Awaited<ReturnType<typeof setup>>) {
  const scope={started:true,docked:false,cleaned_area:1,cleaning_time:4,low_water_warning:'No warning'};
  t.mock.timers.tick(240_000);
  await f.faultEvent(false,false,{...scope,running:true,returning:true,paused:false},'returning');
  f.controls.proof=false;
  return scope;
}

async function returnWithFault(t:TestContext,f:Awaited<ReturnType<typeof setup>>,segment:number,gap?:string) {
  const scope=await roomReturn(t,f);
  t.mock.timers.tick(56_000);
  const fault={...scope,running:false,paused:true,returning_paused:true,error:'Mop removed'};
  const faultAt=iso();
  await f.faultEvent(true,false,fault);
  t.mock.timers.tick(1700);
  const task={value:17,source_read_at:gap==='conflicting-sample'?faultAt:iso()};
  f.stateFrame({entity_id:entity,state:'error',last_updated:iso(),attributes:{...fault,has_error:true,
    active_segments:[segment],selected_map_id:1,task_status_device_observation:task}});
  t.mock.timers.tick(38_000);
  await f.faultEvent(false,false,{...fault,error:'No error',task_status_device_observation:task},'paused');
  assert.match(f.messages[1]!.text,/מטלית/);
  assert.match(f.messages[2]!.text,/מושהית/);
  // At the dock the return flag cleared while HA still carried the
  // previous 17. Two native charging events then bracketed a direct zero.
  t.mock.timers.tick(6000);
  f.stateFrame({entity_id:entity,state:'paused',last_updated:iso(),attributes:{...fault,has_error:false,
    error:'No error',docked:true,returning_paused:false,active_segments:[segment],selected_map_id:1,task_status_device_observation:task}});
  t.mock.timers.tick(2200);
  f.stateFrame({...dockState(iso(),f.controls),state:'paused'});
  const terminal=gap==='foreign-device'?{did:'other'}:gap==='changed-map'?{map_id:2}:{};
  t.mock.timers.tick(2000);
  f.taskFrame('CHARGING',true,segment,{cleaned_area:1,cleaning_time:4,...terminal});
  t.mock.timers.tick(2);
  f.stateFrame({...dockState(iso(),f.controls),state:'paused'});
  t.mock.timers.tick(1970);
  f.taskFrame('CHARGING',true,segment,{cleaned_area:1,cleaning_time:4,...terminal});
  t.mock.timers.tick(1180);
}

test('verified room end waits for observed station work to finish when ordinary history is absent',async t=>{
  const f=await setup(t,{warnings:'notify'}), run=await f.start('station-end');
  await roomReturn(t,f);
  t.mock.timers.tick(2000);
  f.taskFrame('CHARGING',true,run.segment);
  t.mock.timers.tick(3000);
  await f.event();
  f.controls.ready=false;
  t.mock.timers.tick(1000);
  await f.event();
  assert.equal(f.messages.length,1);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,run.correlation.owner);
  t.mock.timers.tick(60000);
  f.controls.ready=true;
  const result=factData(await f.event());
  assert.equal(result.release,'released');
  assert.equal(result.completion,'uncertain');
  const archive=await f.lookup(`operation:${run.correlation.owner.operationId}`);
  assert(archive.version==='7' && archive.nativeDelivery && 'messageId' in archive.nativeDelivery);
  const {identity}=archive.ownedCompletion.notification.proof;
  assert.equal(identity.kind,'verified-room-end');
  assert.equal(identity.corroboration,'station-work');
  assert.equal(archive.nativeDelivery.messageId,f.messages[1]!.messageId);
  assert.equal(f.messages.length,2);
  assert.deepEqual(f.dispatched,['clean']);
  assert.equal(f.runs.length,0);
});

for (const gap of ['foreign-device','changed-map','conflicting-sample','pre-service-task','history-gap','restart','replacement'])
test('verified room end requires uninterrupted launch identity, '+gap,async t=>{
  const f=await setup(t,{warnings:'notify'});
  f.controls.preServiceTask=gap==='pre-service-task';
  const run=await f.start('identity');
  await returnWithFault(t,f,run.segment,gap);
  if (gap==='restart') await f.restart();
  if (gap==='replacement') f.serviceFrame('vacuum_clean_segment',{entity_id:entity,segments:run.segment});
  if (gap==='history-gap') {
    f.historyAvailability(false);
    t.mock.timers.tick(1000);
    f.historyAvailability(true);
  }
  await f.event();
  t.mock.timers.tick(1000);
  await f.event(true);
  assert.equal((await f.lookup(`operation:${run.correlation.owner.operationId}`)).version,'3');
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,run.correlation.owner);
  assert.equal(f.messages.length,4);
  assert.match(f.messages[3]!.text,/לא ניתן לאמת/);
  assert.doesNotMatch(f.messages[3]!.text,/המשימה של ג׳סיקה הסתיימה/);
  assert.deepEqual(f.dispatched,['clean']);
  assert.equal(f.runs.length,0);
});

for (const gate of ['authority','stale','changed-history','command-at-read','map-at-read'])
test('verified room end archive retains custody across release gate, '+gate,async t=>{
  const f=await setup(t,{warnings:'notify'}), run=await f.start('guard');
  await returnWithFault(t,f,run.segment);
  if (gate==='command-at-read') f.controls.duringRead=()=>f.serviceFrame('vacuum_clean_segment',{entity_id:entity,segments:run.segment});
  else if (gate==='map-at-read') f.controls.duringRead=()=>{f.controls.dockFields={selected_map:'different'};};
  else f.controls.ready='stale';
  if (gate==='command-at-read') await assert.rejects(f.event(),/reconciliation_required/);
  else {
    const result=factData(await f.event());
    assert.equal(result.release,'awaiting_readiness');
    assert.equal(result.delivery,'confirmed');
    assert.equal(result.completion,'uncertain');
  }
  const key=`operation:${run.correlation.owner.operationId}` as const;
  const archive=await f.lookup(key);
  assert.equal(archive.version,'7');
  assert.equal(archive.ownedCompletion.notification.proof.identity.kind,'verified-room-end');
  assert(archive.nativeDelivery && 'messageId' in archive.nativeDelivery);
  assert.equal(archive.nativeDelivery.messageId,f.messages[3]!.messageId);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,run.correlation.owner);
  if (gate!=='command-at-read') {
    t.mock.timers.tick(1000);
    if (gate==='changed-history') f.rewriteTerminal({completed:false,interrupt_reason:'Cancelled'});
    if (gate==='authority') f.publish(entry=>{delete entry.config.completionAuthority!.reconcile;});
    await f.restart();
    f.controls.ready=true;
    const recovered=factData(await f.event());
    assert.equal(recovered.release,gate==='authority'?'awaiting_authority':gate==='stale'?'released':'awaiting_readiness');
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,gate==='stale'?null:run.correlation.owner);
    assert.deepEqual(await f.lookup(key),archive);
  }
  assert.equal(f.messages.length,4);
  assert.deepEqual(f.dispatched,['clean']);
  assert.equal(f.restores,0);
  assert.equal(f.runs.length,0);
});

for (const interrupted of [false,true])
test('unverified outcome during a dock refresh, intervening pause '+interrupted, {timeout:15000}, async t=>{
  const f=await setup(t,{warnings:'notify'}), run=await f.start('return-fault');
  const progress={started:true,docked:false,cleaned_area:1,cleaning_time:4,low_water_warning:'No warning'};
  t.mock.timers.tick(240_000);
  f.progress({...progress,running:false,returning:true,paused:false,error:'No error'});
  t.mock.timers.tick(1000);
  const fault={...progress,running:false,paused:true,returning_paused:true,error:'Mop removed'};
  await f.faultEvent(true,false,fault);
  t.mock.timers.tick(1000);
  const task={value:17,source_read_at:iso()};
  f.stateFrame({entity_id:entity,state:'error',last_updated:iso(),attributes:{...fault,has_error:true,
    active_segments:[run.segment],selected_map_id:1,task_status_device_observation:task}});
  t.mock.timers.tick(30_000);
  await f.faultEvent(false,false,{...fault,error:'No error',task_status_device_observation:task},'paused');
  assert.equal(f.messages.length,3);
  assert.match(f.messages[1]!.text,/מטלית/);
  assert.match(f.messages[2]!.text,/מושהית/);
  f.controls.proof=false;
  t.mock.timers.tick(8000);
  f.taskFrame('CHARGING',true,run.segment,{cleaned_area:1,cleaning_time:4});
  t.mock.timers.tick(3000);
  const send=outbound.sendText!;
  let attempts=0;
  outbound.sendText=async args=>{
    attempts++;
    t.mock.timers.tick(1056);
    if (interrupted) {
      f.stateFrame({...dockState(iso(),f.controls),state:'paused'});
      t.mock.timers.tick(1000);
    }
    f.stateFrame(dockState(iso(),f.controls));
    return send(args);
  };
  t.after(()=>{outbound.sendText=send;});
  const report=await f.event();
  assert.equal(factData(report).advisory,'unverified');
  assert.equal(factData(report).delivery,interrupted?'unknown':'confirmed');
  assert.equal(report.facts.verified,false);
  t.mock.timers.tick(1000);
  await f.event(true);
  assert.equal(attempts,1);
  assert.equal(f.messages.length,interrupted?3:4);
  if (!interrupted) assert.match(f.messages[3]!.text,/לא ניתן לאמת/);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,run.correlation.owner);
  assert.deepEqual(f.dispatched,['clean']);
  assert.equal(f.runs.length,0);
  assert.deepEqual(f.serviceFailures,[]);
});

test('channel withdrawal after a committed claim denies the socket without replay',{timeout:15000},async t=>{
  const f=await setup(t), {correlation:{owner}}=await f.start('revoke-socket');
  f.terminal();
  const send=outbound.sendText!;
  let attempts=0;
  outbound.sendText=async args=>{
    attempts++;
    f.revokeChannel();
    return send(args);
  };
  t.after(()=>{outbound.sendText=send;});
  await assert.rejects(f.event(),/reconciliation_required/);
  const record=await f.lookup(`operation:${owner.operationId}`);
  assert(record.version==='7' && record.nativeDelivery===null);
  assert.equal(attempts,1);
  assert.deepEqual(f.messages.map(m=>m.text),[startText]);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,owner);
});

test('a foreign destination receipt consumes the claim and blocks release across restart',{timeout:15000},async t=>{
  const send=outbound.sendText!;
  outbound.sendText=async args=>({...await send(args),toJid:'other@s.whatsapp.net'});
  t.after(()=>{outbound.sendText=send;});
  const f=await setup(t), {correlation:{owner}}=await f.start('wrong-jid');
  f.terminal();
  await assert.rejects(f.event(),/reconciliation_required/);
  const key=`operation:${owner.operationId}` as const;
  const record=await f.lookup(key);
  assert(record.version==='7' && record.nativeDelivery && 'conflict' in record.nativeDelivery);
  assert.equal(record.nativeDelivery.conflict,'destination');
  await f.restart();
  await assert.rejects(f.event(),/reconciliation_required/);
  assert.deepEqual(await f.lookup(key),record);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,owner);
  assert.equal(f.messages.length,2);
});

for (const restart of [false,true]) {
  test('a rewritten terminal after a lost receipt retains custody '+(restart?'across restart':'before readiness'),async t=>{
    const f=await setup(t,{profile:restart}), {correlation:{owner}}=await f.start('rewrite-held');
    f.terminal(); f.controls.ready=false; f.loseAck();
    assert.equal(factData(await f.event()).release,'awaiting_readiness');
    const key=`operation:${owner.operationId}` as const, archived=await f.lookup(key);
    assert(archived.version==='7' && archived.nativeDelivery===null);
    f.recoverAck(); t.mock.timers.tick(1000);
    f.rewriteTerminal({completed:false,interrupt_reason:'Cancelled'});
    if (restart) await f.restart();
    else f.controls.republish=true;
    f.controls.ready=true;
    assert.equal(factData(await f.event()).release,'awaiting_readiness');
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,owner);
    assert.deepEqual(await f.lookup(key),archived);
    assert.equal(f.restores,0);
    assert.equal(f.messages.length,2);
  });
}

for (const kind of ['fault','advisory']) {
  test('a private query excludes an in-flight '+kind+' until its receipt settles',{timeout:15000},async t=>{
    const f=await setup(t,{warnings:'notify'});
    const paused={started:true,running:false,paused:true,docked:true,washing_paused:true,error:'No error',low_water_warning:'No warning'};
    if (kind==='advisory') {
      await f.start('pause-pending');
      t.mock.timers.tick(1000); await f.faultEvent(false,false,paused);
      t.mock.timers.tick(123000);
    }
    const send=outbound.sendText!, entered=Promise.withResolvers<void>(), finish=Promise.withResolvers<void>();
    outbound.sendText=async args=>{
      const result=await send(args);
      outbound.sendText=send;
      entered.resolve(); await finish.promise;
      return result;
    };
    t.after(()=>{outbound.sendText=send;});
    const event=kind==='fault' ? f.faultEvent(true) : f.observation(paused);
    await entered.promise;
    try { await f.reply('query-during','מה המצב של ג׳סיקה?','status'); }
    finally { finish.resolve(); await event; }
    await f.reply('query-after','מה המצב של ג׳סיקה?','status');
    assert.deepEqual(f.serviceFailures,[]);
  });
}

test('a lost completion receipt is archived before independent release and never retried',async t=>{
  const f = await setup(t), run = await f.start('lost-ack'), owner = run.correlation.owner;
  f.terminal();
  f.loseAck();
  const first = await f.event();
  assert.equal(first.facts.verified,true);
  assert.equal(factData(first).delivery,'unknown');
  assert.equal(factData(first).release,'released');
  assert.equal(first.effects.reconciliation.required,true);
  const key = `operation:${owner.operationId}` as const;
  const archive = await f.lookup(key);
  assert.equal(archive.version,'7');
  assert.equal(archive.nativeDelivery,null);
  assert.deepEqual(archive.correlation,run.correlation);
  assert.equal((await f.lookup('device:jessica-vacuum')).resource.owner,null);
  f.recoverAck();
  await f.restart();
  await f.event();
  assert.equal(f.messages.length,2);
  assert.deepEqual(await f.lookup(key),archive);
  await f.reply('private-recovery','מה המצב של ג׳סיקה?','status',target,true,undefined,true);
  assert.match(f.messages[2].text,/לא ניתן לאמת את מסירת ההודעה הקודמת על סיום ניקוי/);
  assert(!f.messages[2].text.includes(endText));
  assert.deepEqual(await f.lookup(key),archive);
  await f.restart();
  await f.reply('private-repeated','מה המצב של ג׳סיקה?','status');
  assert.deepEqual(f.serviceFailures,[]);
  assert.equal(f.runs.length,0);
});

test('settled uncertainty cannot release custody with an unverified archived start', async t => {
  const f = await setup(t), {correlation:{owner}} = await f.start('invalid-start');
  f.terminal(); f.controls.ready = false; f.loseAck();
  assert.equal(factData(await f.event()).release,'awaiting_readiness');
  const key = `operation:${owner.operationId}` as const;
  const request = `request:${owner.requestKey}` as const;
  const index = await f.lookup(key), prior = await f.lookup(request);
  assert(index.version === '7' && index.nativeDelivery === null);
  const result = {...index.result, verified:false};
  await f.seedPreimage(key,{...index,result});
  await f.seedPreimage(request,{...prior,result});
  f.controls.ready = true;
  await assert.rejects(f.event(),/reconciliation_required/);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner,owner);
  assert.equal(f.messages.length,2);
});

test('private uncertainty is withheld from a family peer and after grant withdrawal during the turn',async t=>{
  const f=await setup(t,{configure(cfg) {
    const auth=cfg.completionAuthority!;
    auth.family=[{subject:'ilana',notify:{...auth.notify,authorityRef:'other-notify'},
      reconcile:{...auth.reconcile!,authorityRef:'other-reconcile'}}];
  }});
  await f.start('private-only'); f.loseAck(); f.terminal();
  assert.equal(factData(await f.event()).delivery,'unknown');
  f.recoverAck();
  const peer='+12025550201';
  f.privatePeer(peer);
  await f.reply('family-private','מה המצב של ג׳סיקה?','status',peer);
  f.privatePeer(target);
  f.revokeChannel();
  await f.reply('withdrawn-route','מה המצב של ג׳סיקה?','status');
  f.privatePeer(target);
  await f.reply('expired-private','מה המצב של ג׳סיקה?','status',target,true,()=>{
    f.publish(entry=>{ entry.config.completionAuthority!.notify.expiresAt=Date.now()-100; });
    return {text:'untrusted'};
  });
  assert.equal(f.messages.length,5);
  assert.deepEqual(f.dispatched,['clean']);
});

test('a confirmed legacy history receipt stays readable without automatic restoration or release',async t=>{
  const f=await setup(t,{profile:true}), {correlation:{owner}}=await f.start('legacy-held');
  f.terminal(); f.controls.ready=false;
  assert.equal(factData(await f.event()).release,'awaiting_readiness');
  const key=`operation:${owner.operationId}` as const, device='device:jessica-vacuum';
  const index=await f.lookup(key), held=await f.lookup(device);
  assert(held.version==='8' && index.version==='7' && index.nativeDelivery && 'messageId' in index.nativeDelivery);
  held.notification.preparation={contract:DURABLE_COMPLETION_CONTRACT};
  const archive={...index,version:'6',nativeDelivery:{...index.nativeDelivery,intentId:'native-legacy'},
    ownedCompletion:{...index.ownedCompletion,notification:held.notification}};
  await f.seedPreimage(device,held); await f.seedPreimage(key,archive);
  t.mock.timers.tick(1000);
  f.rewriteTerminal({completed:false,interrupt_reason:'Cancelled'});
  await f.restart(); f.controls.ready=true;
  const result=factData(await f.event());
  assert.equal(result.delivery,'confirmed');
  assert.equal(result.release,'awaiting_authority');
  assert.deepEqual(await f.lookup(key),archive);
  assert.deepEqual(await f.lookup(device),held);
  assert.equal(f.restores,0); assert.equal(f.messages.length,2);
});

for (const legacy of [false,true]) test('interrupted archive with '+(legacy?'prior queued':'live')+' grant never replays',async t=>{
  const f=await setup(t);
  const {correlation:{owner}}=await f.start('crash');
  const key=`operation:${owner.operationId}` as const, prior=await f.lookup(key);
  assert.equal(prior.version,'3');
  f.terminal(); f.controls.ready=false; f.loseAck();
  assert.equal(factData(await f.event()).release,'awaiting_readiness');
  const device='device:jessica-vacuum', held=await f.lookup(device);
  assert(held.version==='8');
  await f.seedPreimage(key,prior);
  if(legacy) {
    held.notification.preparation={contract:DURABLE_COMPLETION_CONTRACT};
    await f.seedPreimage(device,held);
  }
  f.recoverAck(); await f.restart(); f.controls.ready=true;
  const recovered=factData(await f.event());
  assert.equal(recovered.delivery,'unknown');
  assert.equal(recovered.release,legacy?'awaiting_receipt':'released');
  assert.deepEqual(f.dispatched,['clean']); assert.equal(f.messages.length,2);
  const index=await f.lookup(key);
  if (!legacy) {
    assert(index.version==='7');
    assert.equal(index.nativeDelivery,null);
    assert.deepEqual(index.ownedCompletion.notification,held.notification);
    assert.equal((await f.lookup(device)).resource.owner,null);
    return;
  }
  assert.deepEqual(await f.lookup(device),held); assert.deepEqual(index,prior);
  const request=`request:${owner.requestKey}` as const;
  const rows=[{key:device,value:held},{key,value:prior},{key:request,value:await f.lookup(request)}];
  const at=iso(), readiness={deviceEntity:f.registry.mapBinding.deviceEntity,observedAt:at,sourceReadAt:at,
    state:'docked',task:0,charging:'charging',hasError:false,pendingTask:false,stationIdle:true};
  const recovery={kind:'delivery-unknown' as const,nativeRecovery:'retired' as const,expectedGrant:held.notification,
    registry:f.registry,history:f.historyState(),readiness,now:Date.now()};
  const project=planStoppedJessicaRelease;
  assert.throws(()=>project(rows,null)); assert.throws(()=>project(rows,{},recovery));
  for(const change of [{expectedGrant:{}},{readiness:{...readiness,pendingTask:true}},
      {readiness:{...readiness,stationIdle:false}},{now:Date.now()+121_000},{history:{}}])
    assert.throws(()=>project(rows,undefined,{...recovery,...change}));
  const writes=project(rows,undefined,recovery);
  assert.deepEqual(writes.map(w=>w.phase),['archive','release']);
  const archive=writes[0]!.after;
  assert(archive.version==='7' && archive.nativeDelivery===null);
  assert.deepEqual(archive.ownedCompletion.notification,held.notification);
  await f.seedPreimage(key,archive);
  assert.equal(factData(await f.event()).release,'awaiting_authority');
  assert.deepEqual(await f.lookup(device),held); assert.equal(f.messages.length,2);
  assert.deepEqual(project(rows.map(r=>r.key===key?{key,value:archive}:r),undefined,recovery),writes.slice(1));
  assert.deepEqual((await f.lookup(device)).resource.owner,owner);
});

for (const fault of ['revoked-channel', 'revoked-notify', 'mutable-outbound', 'unqualified-gateway', 'unqualified-direct', 'stale-readiness']) {
  test('retain exact ownership on ' + fault, { timeout: 15_000 }, async t => {
    const f = await setup(t), { correlation: { owner } } = await f.start('fault'); f.terminal();
    if (fault === 'revoked-notify') f.revokeNotify();
    if (fault === 'stale-readiness') f.controls.ready = 'stale';
    if (fault === 'revoked-channel') f.revokeChannel();
    if (fault === 'mutable-outbound') f.addOutboundHook();
    if (fault === 'unqualified-direct' || fault === 'unqualified-gateway') f.removeQualification();
    if (fault === 'unqualified-direct') {
      const mode = outbound.deliveryMode;
      outbound.deliveryMode = 'direct';
      t.after(() => { outbound.deliveryMode = mode; });
    }
    if (fault === 'stale-readiness') await f.event();
    else await assert.rejects(f.event(), /reconciliation_required/);
    const held = await f.lookup('device:jessica-vacuum'), index = await f.lookup(`operation:${owner.operationId}`);
    assert.deepEqual(held.resource.owner, owner);
    assert.equal(held.version, fault === 'stale-readiness' ? '8' : '5');
    assert.equal(index.version, fault === 'stale-readiness' ? '7' : '3');
    assert.equal(f.sessions.length, 1); assert.equal(f.messages.length, fault === 'stale-readiness' ? 2 : 1);
  });
}

for (const restart of [false, true]) {
  test(restart ? 'notify-only restart cannot release an archived delivery' : 'independent release permission revoked during readiness read', async t => {
    const f = await setup(t), { correlation: { owner } } = await f.start('authority');
    f.terminal();
    if (restart) {
      f.controls.ready = false;
      assert.equal(factData(await f.event()).release, 'awaiting_readiness');
      f.publish(entry => { delete entry.config.completionAuthority!.reconcile; });
      await f.restart(); f.controls.ready = true;
      assert.equal(factData(await f.event()).release, 'awaiting_authority');
    } else {
      f.controls.ready = 'revoke-during-read';
      await assert.rejects(f.event(), /reconciliation_required/);
    }
    assert.equal((await f.lookup(`operation:${owner.operationId}`)).version, '7');
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, owner); assert.equal(f.messages.length, 2);
  });
}

test('a replacement notification revision cannot complete an existing operation', async t => {
  const f = await setup(t), { correlation: { owner } } = await f.start('revised-authority');
  f.terminal(); f.publish(entry => { entry.config.completionAuthority!.notify.authorityRevision = '2'; });
  await assert.rejects(f.event(), /reconciliation_required/);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, owner);
  assert.deepEqual(f.messages.map(m => m.text), [startText]);
});

test('an expired reconciliation grant preserves the delivered archive and ownership', async t => {
  const f = await setup(t, { configure: cfg => { cfg.completionAuthority!.reconcile!.expiresAt = Date.now() + 300_000; } });
  const { correlation: { owner } } = await f.start('expired-release');
  t.mock.timers.tick(121_000);
  f.terminal(); await assert.rejects(f.event(), /reconciliation_required/);
  assert.equal((await f.lookup(`operation:${owner.operationId}`)).version, '7');
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, owner);
  assert.deepEqual(f.messages.map(m => m.text), [startText, endText]);
});

test('a verified room start and a unique history record notify before dock readiness without progress or task events', async t => {
  const f = await setup(t);
  f.controls.omitTaskEvents = true;
  const run = await f.start('ordinary-room');
  t.mock.timers.tick(180_000);
  f.controls.omitDock = true;
  f.controls.ready = false;
  f.controls.rowFields = { cleaned_area: undefined, cleaning_time: undefined };
  const result = await f.event();
  assert.equal(factData(result).completion, 'inferred');
  assert.equal(factData(result).release, 'awaiting_readiness');
  const archive = await f.lookup(`operation:${run.correlation.owner.operationId}`);
  assert(archive.version === '7' && archive.ownedCompletion.notification.proof.version === '3');
  assert.deepEqual(archive.ownedCompletion.notification.proof.start.segments, [run.segment]);
  assert.equal(archive.ownedCompletion.notification.proof.identity.historySegment, null);
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, run.correlation.owner);
  assert.deepEqual(f.messages.map(message => message.text), [startText, endText]);
  f.controls.ready = true; f.controls.omitDock = false;
  assert.equal(factData((await f.event())).release, 'released');
  assert.equal(f.messages.length, 2);
});

test('counter resets, return transitions and cleared terminal scope allow the matching history', async t => {
  const f = await setup(t), run = await f.start('room-hist');
  f.controls.resetProgress = true;
  f.controls.returningFields = { cleaned_area: 0, cleaning_time: 0 };
  f.terminal();
  f.taskFrame('BACK_HOME', false, run.segment);
  f.controls.terminalFields = { active_segments: [], cleaned_area: 0, cleaning_time: 0 };
  f.controls.rowFields = { active_segments: [run.segment], cleaned_area: '4 m²', cleaning_time: '2 min' };
  const result = await f.event();
  assert.equal(factData(result).completion, 'inferred');
  assert.equal(factData(result).release, 'released');
});

test('repeated dock publications preserve a readiness witness until a real transition', async () => {
  const registry = loadRegistry(JSON.parse(readFileSync('agents/jessica-vacuum/config/registry.v1.json', 'utf8')));
  const at = '2026-12-16T11:09:34Z', sample = '2026-12-16T11:09:38.496515Z';
  let now = Date.parse(at);
  const history = { entity_id: COMPLETION_HISTORY_ENTITY, state: at, last_updated: at,
    attributes: { '12-16 11:09': { timestamp: now / 1000 } } };
  const dock = dockState(sample, {ready:true});
  const source = createJessicaCompositeSource(registry, subject, () => now, async id =>
    id === COMPLETION_HISTORY_ENTITY ? history : id === entity ? dock : {entity_id:id, state:'charging', last_updated:at});
  await source.onSubscribed(new AbortController().signal, () => {});
  function publish(updated: string, fields: Fields = {}) {
    now = Date.parse(updated);
    const state = { ...dock, last_updated: updated, attributes: { ...dock.attributes, ...fields } };
    assert(source.prepareRequest({type:'event',event:{event_type:'state_changed',time_fired:updated,
      data:{entity_id:entity,new_state:state}}}));
  }
  publish('2026-12-16T11:09:38.619214Z');
  const witness = await source.readReadiness();
  assert(witness);
  const observation = decode(JessicaCompletionReadinessSchema, witness.observation, "invalid_test_readiness");
  const fence = source.restorationFence('original',false);
  publish('2026-12-16T11:09:38.915433Z');
  publish('2026-12-16T11:09:39Z');
  witness.assertCurrent(observation);
  fence();
  publish('2026-12-16T11:09:39.500Z', {battery:95});
  witness.assertCurrent(observation);
  assert.throws(fence, /jessica_restoration_source_changed/);
  const beforeWash = source.restorationFence('original',false);
  // The task sample and dock label stay the same. A busy station invalidates even after it returns to idle.
  publish('2026-12-16T11:09:40Z', {battery:95, washing:true});
  publish('2026-12-16T11:09:41Z');
  assert.throws(() => witness.assertCurrent(observation), /jessica_readiness_changed/);
  assert.throws(beforeWash, /jessica_restoration_source_changed/);
});

test('a subscription gap permanently retires the original completion source', async () => {
  const registry = loadRegistry(JSON.parse(readFileSync('agents/jessica-vacuum/config/registry.v1.json', 'utf8')));
  const at = '2026-01-01T00:00:00Z', now = Date.parse(at);
  const history = { entity_id: COMPLETION_HISTORY_ENTITY, state: at, last_updated: at,
    attributes: { '01-01 00:00': { timestamp: now / 1000 } } };
  const source = createJessicaCompositeSource(registry, subject, () => now, async () => history);
  const original = new AbortController();
  await source.onSubscribed(original.signal, () => original.signal.throwIfAborted());
  original.abort();
  await assert.rejects(source.onSubscribed(new AbortController().signal, () => {}), /source_already_bound/);
});

for (const fault of ['two-new-rows', 'changed-room', 'running-other-room-without-task-sample', 'history-room', 'foreign blocked room', 'current-room-pause', 'foreign-return', 'occupied cruise points',
  'rewritten-history', 'history-gap', 'late-history-gap', 'duration-exceeds-window', 'late-history-start', 'republished-impossible-duration', 'room-map-change',
  'malformed-reported-duration', 'same-room-replacement', 'replacement-after-terminal', 'restart-before-terminal']) {
  test('composite retains custody on ' + fault, { timeout: 20_000 }, async t => {
    const f = await setup(t), run = await f.start('contradiction');
    if (fault === 'replacement-after-terminal') {
      t.mock.timers.tick(60000);
      void f.faultEvent(true);
      t.mock.timers.tick(1000);
      f.taskFrame('CHARGING',true,run.segment);
      t.mock.timers.tick(1000);
      f.taskFrame('SEGMENT_CLEANING',false,run.segment);
      f.controls.progressFields={started:true,running:true,paused:false,docked:false,error:'No error',cleaned_area:13};
    }
    if (fault === 'same-room-replacement') f.serviceFrame('vacuum_clean_segment', { entity_id: entity, segments: run.segment });
    if (fault === 'restart-before-terminal') await f.restart();
    if (fault === 'rewritten-history') f.controls.rewriteRow = true;
    if (fault === 'history-gap' || fault === 'late-history-gap') {
      const lostAt = iso();
      if (fault === 'history-gap') f.historyAvailability(false, lostAt);
      t.mock.timers.tick(56409);
      f.historyAvailability(true);
      if (fault === 'late-history-gap') f.historyAvailability(false, lostAt);
    }
    if (fault === 'current-room-pause') f.controls.progressFields = { paused: true, cleaning_paused: 0 };
    if (fault === 'room-map-change') f.controls.remapRoom = true;
    if (fault === 'republished-impossible-duration') {
      f.controls.omitDock = true;
      f.controls.republish = true;
      f.controls.rowFields = { cleaning_time: '5 min' };
    }
    if (fault === 'two-new-rows') f.controls.extraRow = true;
    if (fault === 'changed-room') f.controls.terminalFields = { active_segments: [12] };
    if (fault === 'running-other-room-without-task-sample') {
      f.controls.progressFields = { active_segments: [12], running: true, task_status_device_observation: undefined };
    }
    if (fault === 'history-room') f.controls.rowFields = { active_segments: [12] };
    if (fault === 'foreign blocked room') f.controls.rowFields = { completed:false, blocked_rooms:{12:'Blocked by detected carpet'} };
    if (fault === 'late-history-start') { f.controls.historyOffset = 241; t.mock.timers.tick(300_000); }
    if (fault === 'duration-exceeds-window') f.controls.rowFields = { cleaning_time: '40 min' };
    if (fault === 'malformed-reported-duration') f.controls.rowFields = { cleaning_time: '-40 min' };
    f.terminal();
    if (fault === 'occupied cruise points')
      f.taskFrame('BACK_HOME',false,run.segment,{active_segments:undefined,active_cruise_points:{1:{x:1,y:2}}});
    if (fault === 'foreign-return') f.taskFrame('BACK_HOME', false, 12);
    const outcome = await f.event();
    if (fault === 'republished-impossible-duration') {
      t.mock.timers.tick(180_000);
      assert.equal((await f.event()).outcome.disposition, 'unresolved');
    }
    assert.equal(outcome.facts.verified, false);
    if (fault === 'republished-impossible-duration') assert.equal(f.messages.length,1);
    else {
      // History and dock can be separate admissions. Cross a fresh event
      // barrier before asserting the notice and duplicate suppression.
      t.mock.timers.tick(1000);
      const duplicate = await f.event(true);
      assert.equal(duplicate.facts.verified,false);
      assert.equal(f.messages.length,2);
      assert.match(f.messages[1].text,/לא ניתן לאמת/);
    }
    assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, run.correlation.owner);
    assert.equal((await f.lookup(`operation:${run.correlation.owner.operationId}`)).version, '3');
  });
}

test('terminal task and history from different HA entities arrive during the pending dock admission', async t => {
  const f = await setup(t), run = await f.start('concurrent-events'); f.terminal(); f.controls.dockFirst = true;
  const outcome = await f.event();
  assert.equal(factData(outcome).completion, 'inferred'); assert.equal(factData(outcome).release, 'released');
  assert.equal(f.messages.length, 2);
  assert.equal((await f.lookup(`operation:${run.correlation.owner.operationId}`)).version, '7');
});

test('archived release after restart fences a competing command and requires fresh readiness after the new task ends', async t => {
  const f = await setup(t), run = await f.start('release-race'); f.terminal(); f.controls.ready = false;
  await f.event(); await f.restart(); f.controls.ready = true;
  f.controls.duringRead = () => f.serviceFrame('vacuum_clean_segment', { entity_id: entity, segments: run.segment });
  assert.equal(factData((await f.event())).release, 'awaiting_readiness');
  assert.equal(factData((await f.event())).release, 'awaiting_readiness');
  assert.deepEqual((await f.lookup('device:jessica-vacuum')).resource.owner, run.correlation.owner);
  t.mock.timers.tick(1000);
  f.taskFrame('SEGMENT_CLEANING', false, run.segment);
  t.mock.timers.tick(180_000); f.taskFrame('CHARGING', true, run.segment, { cleaning_time: 3, cleaned_area: 1 });
  assert.equal(factData((await f.event())).release, 'released'); assert.equal(f.messages.length, 2);
});
