import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { plain } from '../../../benson-routing/core/value.js';
import type { OpenClawPluginToolContext } from 'openclaw/plugin-sdk/plugin-entry';
import { createJessicaTaskToolFactory, createJessicaReadToolFactory, resolveJessicaRequesterDelegation } from '../src/tool.js';
import { fixture as domainFixture } from './fixtures/domain-state.js';
import { Compile } from 'typebox/compile';
import { loadPolicy } from '../../../../../agents/jessica-vacuum/lib/policy.js';
import { validateResult } from '../../../../../agents/jessica-vacuum/lib/results.js';
import { validateDomainResult, readDomainFactsData } from '../../../benson-routing/core/domain-result.js';
import { createJessicaExecuteToolFactory } from '../src/execute-tool.js';
import { createCompletionAuthority, acceptAgentCompletion } from '../../../benson-routing/core/completion.js';
import { normalizeLegacyTaskResult } from '../../../benson-routing/core/legacy-response.js';
import { cleaningControl, isJessicaRoomActionRequest, resolveJessicaRoomAction, executeJessicaRoomTask } from '../../../../../agents/jessica-vacuum/lib/task.js';
import { createJessicaExecutor } from '../../../../../agents/jessica-vacuum/lib/executor.js';
import { ingressInputId, ingressTextHash, type NativeCurrentInputEvidence, type CurrentRequestEvidence, type ConversationCutoff } from '../../../benson-routing/core/conversation-context.js';
import { renderJessicaDomainResult, renderJessicaStartText, startRoomLabels } from '../../../../../agents/jessica-vacuum/lib/presentation.js';
import { createMainResponseDelivery } from '../../../benson-routing/core/response-control.js';
import { createResponseV4Envelope } from '../../../benson-routing/core/legacy-response.js';

function roomActionFixture() {
  const f = domainFixture(); let effects = 0, live = true, unknown = false, mismatch = false;
  let beforeMutation = () => {}, afterDispatch = () => {};
  const source: { -readonly [K in keyof CurrentRequestEvidence]: CurrentRequestEvidence[K] } & { cutoff: ConversationCutoff } = {
    request: 'Clean the living room',
    binding: { conversationRef: 'original-conversation', channel: 'whatsapp', accountId: 'fixture-account', kind: 'direct',
      peerId: 'tal-route', threadId: null, requesterId: 'tal-route' },
    cutoff: { sessionId: 'original-session', generation: 'original-generation', entryId: 'original-input', effectiveParentId: null },
    currentTurn() { return { entryId: this.cutoff.entryId, role: 'user', text: this.request,
      sender: { source: 'canonical_peer_binding', id: 'tal-route', channel: 'whatsapp', accountId: 'fixture-account' },
      inputProvenance: { kind: 'external_user' } }; },
    assertCurrent() { assert(live, 'source retired'); f.authority.assertCurrent(); },
    assertAuthorized() { assert(live, 'source unauthorized'); },
  };
  let lost: 'prepare' | 'verified' | undefined;
  Object.assign(f.store, {
    compareAndSetAuthorized(key: string, observed: Parameters<typeof f.store.compareAndSet>[1], value: unknown, current: () => void) {
      current(); return f.store.compareAndSet(key, observed, value);
    },
  });
  const executor = createJessicaExecutor({ registryConfig: f.registry, policyConfig: f.policy, store: f.store,
    assertControlCurrent(_active, phase) { assert.notEqual(lost, phase); },
    clock: f.clock, wait: async () => {}, pollCounts: { clean: 1, pause: 1, stop: 1, dock: 1 },
    driver: { async read() { const evidence = structuredClone(f.evidence); evidence.status.observedAt = f.clock().toISOString(); return evidence; },
      async dispatch(step, guard) {
        beforeMutation(); await guard.assertMutationCurrent(); guard.assertCurrent();
        assert.equal(step.kind, 'command'); effects++; f.tick();
        if (!unknown && step.operation !== 'clean') {
          const at = f.clock().toISOString(), paused = step.operation === 'pause', dock = step.operation === 'dock';
          f.evidence.status = { observedAt:at, sourceUpdatedAt:at, state: paused ? 'paused' : dock ? 'docked' : 'idle',
            activeSegments: paused ? step.segments : [], currentSegment:null };
          f.evidence.taskStatus = { observedAt:at, sourceUpdatedAt:at, state: paused ? 'room_cleaning_paused' : 'completed' };
          f.evidence.taskDevice = { value:paused ? 8 : 0, sourceReadAt:at };
          if (dock) f.evidence.chargingStatus = { observedAt:at, sourceUpdatedAt:at, value:'charging' };
        } else if (!unknown) {
          const at = f.clock().toISOString();
          f.evidence.status = { observedAt: at, sourceUpdatedAt: at, state: 'cleaning', activeSegments: mismatch ? [999] : step.segments, currentSegment: null };
          f.evidence.taskStatus = { observedAt: at, sourceUpdatedAt: at, state: 'room_cleaning' };
          f.evidence.taskDevice = { value: 3, sourceReadAt: at };
        }
        afterDispatch();
        if (unknown) throw new Error('fixture transport outcome unknown');
        return { accepted: true };
      } } });
  const deps = { source, executor, registryConfig: f.registry, policyConfig: f.policy, clock: f.clock, authority: f.authority,
    roster: { accountId: 'fixture-account', approvedIds: [...new Set(loadPolicy(f.policy).rules.map(rule => rule.subject))],
      subjectForRoute: (route: string) => route === 'tal-route' ? 'tal' : null } };
  return { ...f, source, deps, executor, lose: (phase: 'prepare' | 'verified') => { lost = phase; }, effects: () => effects, retire: () => { live = false; },
    unknown: () => { unknown = true; }, mismatch: () => { mismatch = true; },
    beforeMutation: (fn: () => void) => { beforeMutation = fn; }, afterDispatch: (fn: () => void) => { afterDispatch = fn; },
    run: (request: unknown = { kind: 'benson.self-contained-request', version: 1, request: source.request }) => executeJessicaRoomTask(request, deps) };
}
test('interactive controls consume one explicit directive, never a negation, a question or a compound start', () => {
  for (const [command, operation] of [['עצור את גסיקה ותחזיר אותה לעמדת טעינה','dock'], ['החזר את ג׳סיקה לעמדת טעינה','dock'],
    ['עצור את גסיקה','stop'], ["עצור את ג'סיקה",'stop'], ['השהי את הניקוי','pause'], ['המשך את הניקוי','resume'],
    ['Continue the same cleaning.','resume'],['Return to the dock.','dock'],['חזרי לעמדת הטעינה','dock']] as const)
    assert.equal(cleaningControl(command), operation);
  for (const command of ['גסיקה, השהי את הניקוי', 'עצור את גסיקה', 'המשך את הניקוי', 'גסיקה, חזרי לעמדה',
    'Pause Jessica', 'stop cleaning', 'resume cleaning', 'terminate cleaning and return to the dock']) assert(isJessicaRoomActionRequest(command));
  for (const command of ['stop','pause','עצור','השהי','dock','אל תעצור', 'גסיקה בהשהיה?', 'stop and clean kitchen', 'stop cleaning?', 'pause Reminder', 'המשך מחר',
    'continue', 'return to the dock?', 'do not return to the dock', 'חזרי לעמדת הטעינה ואז נקי את המטבח'])
    assert(!isJessicaRoomActionRequest(command));
});

test('an already active vacuum blocks a new clean before reservation', async () => {
  const f = roomActionFixture();
  f.evidence.status.state = 'cleaning';
  const result = await f.run();
  assert.equal(result.effects.status, 'none');
  assert(result.content?.state === 'usable');
  assert.match(result.content.text, /לא פנויה.*לא שלחתי.*לבדוק/);
  assert.equal(f.effects(), 0);
  assert.equal(f.store.writes, 0);
});

async function controlFixture() {
  const f = roomActionFixture();
  f.source.request = 'Clean the guest bathroom';
  assert.equal((await f.run()).outcome.status, 'success');
  const owner = await f.executor.state.resource(), task = f.evidence.taskStatus!;
  const original = await f.executor.state.completionCandidate(); assert(original);
  f.tick();
  const at = f.clock().toISOString();
  f.evidence.currentArea = { value: 2, observedAt: at, sourceUpdatedAt: at };
  f.evidence.status.sourceUpdatedAt = at;
  f.evidence.taskDevice = { value: 3, sourceReadAt: at };
  f.source.cutoff = { ...f.source.cutoff, entryId: 'pause-input' };
  f.source.request = 'גסיקה, השהי את הניקוי';
  return { f, owner, task, original, at };
}

for (const loss of ['prepare','scope','verified'] as const) test('interactive control evidence loss at ' + loss, async () => {
  const { f, original, owner } = await controlFixture();
  f.beforeMutation(() => {
    if (loss === 'scope') f.evidence.status.activeSegments = [999];
    else f.lose(loss);
  });
  assert.notEqual((await f.run()).outcome.status, 'success');
  assert.equal(f.effects(), loss === 'verified' ? 2 : 1);
  assert.deepEqual(await f.executor.state.completionCandidate(), loss === 'verified' ? null : original);
  assert.deepEqual((await f.executor.state.resource()).owner, owner.owner);
});

test('interactive control binds a new input to the owned clean, preserves the generation and suppresses completion', async () => {
  const { f, owner, task, original, at } = await controlFixture();
  const result = validateDomainResult(await f.run());
  assert.equal(result.operation, 'pause'); assert.equal(result.outcome.status, 'success');
  assert.deepEqual(result.facts.verificationScope, ['paused']);
  assert.equal(renderJessicaDomainResult(result, { language:'he' }).kind, 'rendered');
  assert.deepEqual(await f.executor.state.resource(), owner);
  assert.equal(await f.executor.state.completionCandidate(), null);
  assert.equal(await f.executor.state.claimCompletion(original.correlation, { evidenceRef:'late', sourceRef:'fixture', observedAt:at }), 'changed');
  assert.deepEqual(await f.run(), result); assert.equal(f.effects(), 2);
  f.source.cutoff = { ...f.source.cutoff, entryId: 'resume-input' };
  f.source.request = 'Resume cleaning';
  assert.equal((await f.run()).outcome.status, 'failure');
  assert.equal(f.effects(), 2); assert.notEqual(task.state, f.evidence.taskStatus!.state);
});

test('source-bound room action: Tal original input to verified start and Response preparation without a Run or send', async () => {
  const f = roomActionFixture(), result = validateDomainResult(await f.run());
  assert.equal(result.executionMode, 'deterministic'); assert.equal(result.outcome.status, 'success');
  assert.deepEqual(result.facts.verificationScope, ['room_cleaning_start']);
  assert.equal(result.effects.status, 'known'); assert.equal(result.effects.reconciliation.required, false);
  assert.equal(result.content?.state, 'usable');
  assert(result.content?.state === 'usable'); assert.equal(result.content.text, 'ג׳סיקה קיבלה את המשימה לנקות את הסלון.');
  assert(plain(result.facts.data) && typeof result.facts.data.operationId === 'string');
  const retained = await f.executor.state.correlation(result.facts.data.operationId); assert(retained);
  assert.equal(retained.owner.requesterId, 'tal'); assert.equal(retained.owner.requestEpoch, 'original-input');
  assert.deepEqual(retained.origin, { binding: f.source.binding, cutoff: f.source.cutoff });
  assert.equal(retained.plan.rooms[0]?.slug, 'living_room'); assert.equal(retained.plan.settings, null);
  assert(await f.executor.state.resource().then(resource => resource.owner !== null));
  assert.equal(f.effects(), 1); assert.deepEqual(await f.run(), result); assert.equal(f.effects(), 1);
  // The fixture injects only an inert device adapter. No Run/LLM/delivery port exists.
  assert.equal(result.pendingContext, null); assert.equal(result.operation, 'clean');
});
test('source-bound room action: Hebrew command resolves only an exact accepted alias', async () => {
  const f = roomActionFixture(); f.source.request = 'נקה את הסלון';
  const result = await f.run(); assert.equal(result.outcome.status, 'success');
  assert(plain(result.facts.data)); assert.deepEqual(result.facts.data.rooms, ['living_room']); assert.equal(f.effects(), 1);
});
test('Hebrew send-to-clean imperatives enter the action path with the complete original scope', () => {
  const registry = loadRegistry(domainFixture().registry);
  const parse = (text: string) => resolveJessicaRoomAction(registry, text).request;
  for (const [text, equivalent] of [
    ['שלח את גסיקה לנקות שירותי אורחים', 'נקי את שירותי האורחים'],
    ['שלחי את ג׳סיקה לשירותי אורחים לשטיפה בלבד', 'שטפי את שירותי האורחים'],
    ['שלח את גסיקה לנקות את המטבח ואת שירותי האורחים עם שאיבה ושטיפה, עוצמת שאיבה חזקה, רטיבות 20, מסלול רגיל',
      'נקי את המטבח ואת שירותי האורחים עם שאיבה ושטיפה, עוצמת שאיבה חזקה, רטיבות 20, מסלול רגיל'],
  ] as const) {
    assert(isJessicaRoomActionRequest(text));
    assert.deepEqual(parse(text), parse(equivalent));
  }
  for (const text of ['שלו את גסיקה לשירותי אורחים לשטיפה בלבד', 'למה גסיקה לא מנקה', 'אל תשלח את גסיקה לנקות את המטבח',
    'שלח את גסיקה לשירותי אורחים', 'שלח את גסיקה לנקות את המטבח בלי לשטוף', 'שלח את גסיקה לנקות את המטבח?'])
    assert.throws(() => parse(text));
});
test('cleaning start names verified targets, requested settings and only actual temporary restoration', () => {
  const registry = loadRegistry(domainFixture().registry);
  const render = (command: string, changes: import('../../../../../agents/jessica-vacuum/lib/results.js').ActionData['profileChanges'], legacy=false) => {
    const { request, rooms } = resolveJessicaRoomAction(registry,command);
    const at = '2026-12-16T07:55:26.154Z';
    return renderJessicaStartText({schemaVersion:'1',domain:'jessica-vacuum',operation:'clean',status:'success',
      verified:true,warnings:[],error:null,pendingContext:null,data:{operationId:'start',rooms:rooms.map(r=>r.slug),
        outcome:'started',dispatch:'accepted',appliedSettings:{},requestedProfile:request.preferences!,
        profileChanges:changes!,observation:{state:'cleaning',observedAt:at,sourceUpdatedAt:at,
          ...legacy ? {} : {deviceTask:{value:3,sourceReadAt:at}},
          activeSegments:rooms.map(r=>r.segmentId),currentSegment:null}}}, startRoomLabels(rooms));
  };
  const command = 'נקי את שירותי האורחים עם עוצמת שאיבה רגילה';
  const start = 'ג׳סיקה קיבלה את המשימה לנקות את שירותי האורחים בעוצמת שאיבה רגילה.';
  assert.equal(render(command,[],true),'שלחתי לג׳סיקה בקשה לנקות את שירותי האורחים בעוצמת שאיבה רגילה.');
  assert.equal(render(command,[{key:'suction',segment:null,value:'standard',status:'verified'}]),
    start + ' בסיום אחזיר את עוצמת השאיבה להגדרה הקודמת.');
  assert.equal(render(command,[]),start);
  assert.equal(render('Clean kitchen with wash every 15 minutes and save settings',[]),
    'ג׳סיקה קיבלה את המשימה לנקות את המטבח עם שטיפת מטליות כל 15 דקות. שמרתי את ההגדרות.');
  assert.equal(render('Clean kitchen: quiet suction then hallway: twice with strong suction',[]),
    'ג׳סיקה קיבלה את המשימה לנקות את המטבח בעוצמת שאיבה שקטה ואז את המסדרון בעוצמת שאיבה חזקה ובשני סבבים.');
});
test('natural cleaning requests keep exact modes, lifetimes, ranges and ordered profiles', () => {
  const registry = loadRegistry(domainFixture().registry);
  const parse = (input: string) => resolveJessicaRoomAction(registry, input).request;
  for (const [label, mode] of Object.entries({'vacuum only':'sweeping','mop only':'mopping',
    'vacuum and mop':'sweeping_and_mopping','mop after vacuum':'mopping_after_sweeping'}))
    assert.equal(parse('Clean kitchen with ' + label).preferences?.mode, mode);
  for (const [label, level] of Object.entries({quiet:'quiet',standard:'standard',intense:'strong',max:'turbo'}))
    assert.equal(parse('Clean kitchen with '+ label +' suction').preferences?.suction, level);
  for (const [label, suction] of Object.entries({קלה:'quiet', בינונית:'standard', חזקה:'strong', טורבו:'turbo'}))
    assert.deepEqual(parse('שלח את גסיקה לשאוב את הסלון שאיבה ' + label).preferences,
      { lifetime:'temporary', mode:'sweeping', suction });
  for (let wetness = 1; wetness <= 32; wetness++)
    assert.equal(parse('נקי את המטבח עם רטיבות '+wetness).preferences?.wetness, wetness);
  for (const n of [1,2,3]) assert.equal(parse('Clean kitchen with '+n+'x').preferences?.repeats, n);
  for (const value of ['wetness 0','wetness 33','wetness 1.5','1','repeat 4','twice, twice','mop only, vacuum only'])
    assert.throws(() => parse('Clean kitchen with '+value));
  assert.deepEqual(parse('נקי את המטבח עם CleanGenius בניקוי עמוק').preferences,
    { lifetime:'temporary',cleangenius:'deep_cleaning' });
  assert.deepEqual(parse('Clean kitchen with CleanGenius routine cleaning and save settings').preferences,
    { lifetime:'persistent',cleangenius:'routine_cleaning' });
  for (const request of ['Vacuum kitchen with CleanGenius deep cleaning','נקי מטבח עם CleanGenius עמוק ורטיבות 12',
    'Clean kitchen twice with CleanGenius routine cleaning','Clean kitchen then hallway with CleanGenius deep cleaning'])
    assert.throws(() => parse(request),{code:'SETTING_UNCLEAR'});
  assert.deepEqual(parse('שאבי מטבח עם מצב שאיבה מקסימלית ומניעת התנגשויות והימנעות ממכשולים').preferences,
    { lifetime:'temporary',mode:'sweeping',maxSuction:true,collisionAvoidance:true,obstacleAvoidance:true });
  assert.deepEqual(parse('Vacuum kitchen with maximum suction mode off and save settings').preferences,
    { lifetime:'persistent',mode:'sweeping',maxSuction:false });
  assert.throws(() => parse('Clean kitchen: collision avoidance, hallway'));
  assert.throws(() => parse('Clean kitchen with obstacle avoidance, obstacle avoidance'));
  assert.deepEqual(parse('נקי את כל הבית').target,{kind:'home'});
  assert.deepEqual(parse('נקי את המטבח פעמיים').preferences,{lifetime:'temporary',repeats:2});
  assert.deepEqual(parse('שלח את גסיקה לשאוב את הסלון פעמיים שאיבה חזקה').preferences,
    {lifetime:'temporary',mode:'sweeping',repeats:2,suction:'strong'});
  assert.throws(() => parse('Vacuum kitchen twice with strong suction, once'));
  assert.deepEqual(parse('Clean kitchen with wash every 15 minutes and save settings').preferences,
    {lifetime:'persistent',wash:{by:'time',minutes:15}});
  assert.deepEqual(parse('שאבי מטבח עם קדימות לשטיחים והגברת שאיבה בשטיחים כבויה וניקוי שטיחים אינטנסיבי ושמרי כברירת מחדל').preferences,
    {lifetime:'persistent',mode:'sweeping',carpetBoost:false,intensiveCarpet:true,carpetsFirst:true});
  assert.deepEqual(parse('Vacuum kitchen with carpet boost, intensive carpet cleaning off, carpets first off').preferences,
    {lifetime:'temporary',mode:'sweeping',carpetBoost:true,intensiveCarpet:false,carpetsFirst:false});
  for (const text of ['Clean the carpets more strongly', 'Vacuum kitchen with carpet boost, carpet boost off',
    'Clean kitchen: carpet boost off, hallway']) assert.throws(() => parse(text));
  assert.deepEqual(parse('Mop kitchen with MopExtend, gap extension off, standard mop extension frequency and save settings').preferences,
    {lifetime:'persistent',mode:'mopping',mopExtend:true,gapExtension:false,extensionFrequency:'standard'});
  assert.throws(() => parse('Clean kitchen: MopExtend off, hallway'));
  for (const [label, washLevel] of Object.entries({'water-saving':'water_saving', daily:'daily', deep:'deep'}))
    assert.deepEqual(parse('Clean kitchen with ' + label + ' mop washing').preferences, {lifetime:'temporary',washLevel});
  assert.throws(() => parse('Clean kitchen with deep mop washing, daily mop washing'));
  assert.throws(() => parse('Clean kitchen: deep mop washing, hallway'));
  for (const by of ['room', 'area', 'time'])
    assert.deepEqual(parse('Clean kitchen with wash by ' + by).preferences?.wash, {by});
  assert.deepEqual(parse('Clean the living room, kitchen and hallway').target,
    {kind:'rooms',rooms:['living_room','kitchen','hallway']});
  assert.throws(() => parse('Clean kitchen and the balcony'));
  assert.throws(() => parse('Clean living room and salon'));
});
test('Hebrew setting groups preserve every named constraint, regardless of punctuation', () => {
  const registry = loadRegistry(domainFixture().registry);
  const parse = (text: string) => resolveJessicaRoomAction(registry, text).request;
  for (const [text, equivalent] of [
    ['נקה שירותי אורחים, שאיבה חלשה ללא שטיפה', 'Vacuum guest bathroom with quiet suction'],
    ['שלח את ג׳סיקה לנקות את המטבח במסלול מהיר שטיפה בלבד רטיבות 15', 'Mop kitchen with quick route, wetness 15'],
    ['נקי את הסלון עם שאיבה ושטיפה רטיבות 21 מסלול רגיל עוצמת שאיבה טורבו', 'Vacuum and mop living room with wetness 21, standard route, turbo suction'],
    ['נקי את המטבח, עם רטיבות 12 ללא שאיבה', 'Mop kitchen with wetness 12'],
    ['נקה מטבח ללא שאיבה ברמת רטיבות 15', 'Mop kitchen with wetness 15'],
    ['נקה מטבח עם שאיבה ושטיפה ורטיבות 15 ומסלול מהיר', 'Vacuum and mop kitchen with wetness 15, quick route'],
    ['נקה את המטבח בשטיפה אחרי שאיבה במסלול מהיר', 'Mop after vacuum kitchen with quick route'],
  ] as const) assert.deepEqual(parse(text),parse(equivalent));
  for (const tail of ['שאיבה מהיר','רטיבות 15 רגיל','רטיבות 15 טורבו','שאיבה חזקה חלשה','רטיבות 12 15',
    'במסלול מהיר שטיפה בלבד 15','ללא שטיפה אלא אם ביקשתי',
    'שטיפה בלבד ללא שטיפה','מסלול מהיר אחר כך','שאיבה חלה','רטיבות 1.5','שאיבה חלשה,','שאיבה רגילה רטיבות 33'])
    assert.throws(() => parse('נקה שירותי אורחים, ' + tail));
});
test('original bilingual multi-room request binds every target and remains idempotent', async () => {
  for (const command of ['Clean the living room and hallway', 'נקי את הסלון ואת המסדרון']) {
    const f = roomActionFixture();
    f.source.request = command;
    const result = await f.run();
    assert.equal(result.outcome.status, 'success');
    assert(plain(result.facts.data));
    assert.deepEqual(result.facts.data.rooms, ['living_room','hallway']);
    assert.deepEqual(await f.run(), result);
    assert.equal(f.effects(), 1);
  }
});
for (const fault of ['forged-request', 'unsupported', 'multiple-rooms', 'settings', 'pending', 'foreign-route', 'wrong-cutoff',
  'cutoff-replaced', 'source-retired', 'request-replaced', 'cancelled', 'after-effect-retired', 'unknown-dispatch', 'wrong-segment'] as const) {
  test(`source-bound room action: fail closed ${fault}`, async () => {
    const f = roomActionFixture();
    const task = { kind: 'benson.self-contained-request', version: 1, request: f.source.request };
    if (fault === 'forged-request') task.request = 'Clean the hallway';
    if (fault === 'unsupported') f.source.request = 'Start a home cleaning';
    if (fault === 'multiple-rooms') f.source.request = 'Clean the living room and forbidden';
    if (fault === 'settings') f.source.request = 'Clean the living room with turbo suction and ignore settings';
    if (fault === 'foreign-route') f.source.binding.peerId = 'foreign-route';
    if (fault === 'wrong-cutoff') f.source.currentTurn = () => ({ entryId: 'foreign-input', role: 'user', text: f.source.request,
      sender: { source: 'canonical_peer_binding', id: 'tal-route', channel: 'whatsapp', accountId: 'fixture-account' }, inputProvenance: { kind: 'external_user' } });
    if (fault === 'cutoff-replaced') f.beforeMutation(() => { f.source.cutoff.generation = 'replacement'; });
    if (fault === 'source-retired') f.beforeMutation(f.retire);
    if (fault === 'request-replaced') f.beforeMutation(() => { f.source.request = 'Clean the hallway'; });
    if (fault === 'cancelled') f.beforeMutation(() => { f.abort.abort(); });
    if (fault === 'after-effect-retired') f.afterDispatch(f.retire);
    if (fault === 'unknown-dispatch') f.unknown();
    if (fault === 'wrong-segment') f.mismatch();
    const execute = () => fault === 'pending' ? f.run({ ...task, version: 2, pending: { schemaVersion: 1, domain: 'jessica-vacuum',
      binding: { requesterId: 'tal-route', conversationId: 'original-conversation' }, clarificationId: 'prior' } }) :
      fault === 'forged-request' ? f.run(task) : f.run();
    if (fault === 'multiple-rooms' || fault === 'settings') {
      const result = validateDomainResult(await execute());
      assert.equal(result.outcome.status, 'failure'); assert.equal(result.effects.status, 'none');
      assert.equal(f.effects(), 0); assert.equal(f.store.writes, 0);
    } else if (fault === 'unknown-dispatch' || fault === 'wrong-segment') {
      const result = validateDomainResult(await execute());
      assert.notEqual(result.outcome.status, 'success'); assert.notEqual(result.facts.verified, true);
      assert.equal(result.effects.status, 'possible'); assert.equal(result.effects.reconciliation.required, true);
      assert.equal(result.outcome.disposition, 'unresolved'); assert.equal(f.effects(), 1);
      const duplicate = await execute(); assert.notEqual(duplicate.outcome.status, 'success'); assert.equal(f.effects(), 1);
    } else { await assert.rejects(execute); assert.equal(f.effects(), fault === 'after-effect-retired' ? 1 : 0); }
  });
}

function nativeRoomActionFixture() {
  const f = roomActionFixture();
  const state = { live: true, sources: 0, reads: 0, retireOnSerialize: false,
    records: [] as ReturnType<typeof validateDomainResult>[], guards: [] as (() => void)[] };
  const context: OpenClawPluginToolContext<2> = { agentId: 'main', sessionKey: f.source.binding.conversationRef,
    sessionId: f.source.cutoff.sessionId, requesterSenderId: 'tal-route',
    deliveryContext: { channel: 'whatsapp', accountId: 'fixture-account', to: 'tal-route' },
    assertInvocationCurrent() { assert(state.live, 'native invocation retired'); } };
  const options = { roster: f.deps.roster, policy: loadPolicy(f.policy), clock: f.clock,
    async read() { state.reads++; throw new Error('No read fallback in the room action assembly'); },
    roomAction: { registryConfig: f.registry, executor: f.executor,
      async source() { state.sources++; return f.source; } },
    jsonResult(value: Parameters<Parameters<typeof createJessicaTaskToolFactory>[0]['jsonResult']>[0], _callId: string,
      assertCurrent?: () => void) {
      assert(assertCurrent); assertCurrent();
      const result = validateDomainResult(value); state.records.push(result); state.guards.push(assertCurrent);
      if (state.retireOnSerialize) state.live = false;
      return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: value };
    } };
  const make = () => { const tool = createJessicaTaskToolFactory(options)(context); assert(tool && !Array.isArray(tool)); return tool; };
  const tool = make();
  const run = (selected = tool) => selected.execute('native-action-call',
    { kind: 'benson.self-contained-request', version: 1, request: f.source.request }, f.abort.signal, undefined);
  return { ...f, state, context, options, make, tool, run };
}

test('native room action: Tal input through existing factory, executor and retained Response preparation; no Run/send', async () => {
  const f = nativeRoomActionFixture(); const serialized = await f.run();
  const result = validateDomainResult(serialized.details);
  assert(f.tool.outputSchema);
  assert.equal(Compile(f.tool.outputSchema).Check(result), true);
  assert.equal(result.operation, 'clean'); assert.equal(result.executionMode, 'deterministic');
  assert.equal(result.outcome.status, 'success'); assert.deepEqual(result.facts.verificationScope, ['room_cleaning_start']);
  assert.equal(result.content?.state === 'usable' ? result.content.text : '', 'ג׳סיקה קיבלה את המשימה לנקות את הסלון.');
  assert.equal(f.state.records.length, 1); f.state.guards[0]!();
  assert.equal(f.state.reads, 0); assert.equal(f.effects(), 1);
  assert(plain(result.facts.data) && typeof result.facts.data.operationId === 'string');
  const owned = await f.executor.state.correlation(result.facts.data.operationId); assert(owned);
  assert.deepEqual(owned.origin, { binding: f.source.binding, cutoff: f.source.cutoff });
  assert.equal(owned.owner.requesterId, 'tal'); assert.equal(owned.plan.settings, null);
  assert.equal((await f.executor.state.resource()).owner?.operationId, result.facts.data.operationId);
  await assert.rejects(() => f.run(), /already_started/);
  const reconstructed = validateDomainResult((await f.run(f.make())).details);
  assert.deepEqual(reconstructed, result); assert.equal(f.effects(), 1);
  f.source.cutoff.generation = 'replacement'; assert.throws(f.state.guards[0]!);
});

for (const fault of ['foreign-caller', 'foreign-route', 'missing-cutoff', 'source-retired', 'cancelled', 'permission-denied',
  'caller-changed-before-effect', 'retired-after-effect', 'unknown-dispatch', 'retired-at-serialization', 'unsupported', 'settings'] as const) {
  test(`native room action: fail closed ${fault}`, async () => {
    const f = nativeRoomActionFixture();
    if (fault === 'foreign-caller') f.context.sessionId = 'foreign-session';
    if (fault === 'foreign-route') f.context.requesterSenderId = 'foreign-route';
    if (fault === 'missing-cutoff') Reflect.deleteProperty(f.source, 'cutoff');
    if (fault === 'source-retired') f.retire();
    if (fault === 'cancelled') f.abort.abort();
    if (fault === 'permission-denied') f.options.policy = loadPolicy({ ...f.options.policy,
      rules: f.options.policy.rules.map(rule => rule.subject === 'tal' && rule.actionClass === 'control' ? { ...rule, decision: 'deny' } : rule) });
    if (fault === 'caller-changed-before-effect') f.beforeMutation(() => { f.context.sessionKey = 'replaced-session'; });
    if (fault === 'retired-after-effect') f.afterDispatch(() => { f.state.live = false; });
    if (fault === 'unknown-dispatch') f.unknown();
    if (fault === 'retired-at-serialization') f.state.retireOnSerialize = true;
    if (fault === 'unsupported') f.source.request = 'Clean the living room and the living room';
    if (fault === 'settings') f.source.request = 'Clean the living room with turbo suction';
    // Reconstruct to apply any host policy change before construction.
    if (fault === 'permission-denied') { assert.throws(f.make, /policy.*roster/i); assert.equal(f.effects(), 0); return; }
    const tool = f.make();
    if (fault === 'settings' || fault === 'unsupported') {
      const result = validateDomainResult((await f.run(tool)).details);
      assert.equal(result.outcome.status, 'failure');
      assert.equal(result.effects.status, 'none'); assert.equal(f.effects(), 0);
    } else if (fault === 'unknown-dispatch') {
      const result = validateDomainResult((await f.run(tool)).details);
      assert.notEqual(result.outcome.status, 'success'); assert.equal(result.facts.verified, false);
      assert.equal(result.effects.status, 'possible'); assert.equal(result.effects.reconciliation.required, true);
      assert.equal(result.outcome.disposition, 'unresolved'); f.state.guards[0]!();
      await f.run(f.make()); assert.equal(f.effects(), 1);
    } else {
      await assert.rejects(() => f.run(tool));
      assert.equal(f.effects(), fault === 'retired-after-effect' || fault === 'retired-at-serialization' ? 1 : 0);
      for (const guard of f.state.guards) assert.throws(guard);
    }
    assert.equal(f.state.reads, 0);
  });
}

test('private inventory rejects a substituted question and a source retired during the read', async () => {
  const f = nativeRoomActionFixture(), question = 'What can Jessica do?';
  const make = () => {
    const tool = createJessicaTaskToolFactory({ ...f.options, async read() {
      f.state.reads++;
      f.retire();
      return validateResult({schemaVersion:'1', domain:'jessica-vacuum', operation:'capabilities', status:'success',
        verified:true, data:{kind:'capabilities',observedAt:f.clock().toISOString(), sourceUpdatedAt:null, freshness:'fresh',
          inventoryScope:'accepted_registry_only',liveAvailability:'not_checked',capabilities:f.registry.capabilities},
        warnings:[], error:null, pendingContext:null},null,f.clock());
    } })(f.context);
    assert(tool && !Array.isArray(tool));
    return tool;
  };
  await assert.rejects(() => make().execute('inventory', {kind:'benson.self-contained-request',version:1,request:question},
    f.abort.signal,undefined),/original_request_mismatch/);
  assert.equal(f.state.reads,0);
  f.source.request = question;
  await assert.rejects(() => f.run(make()));
  assert.equal(f.state.reads,1);
  assert.equal(f.effects(),0);
  assert.deepEqual(f.state.records,[]);
});

test('an unresolved delegation requires reasoning before choosing any business capability', async () => {
  for (const request of ["לשח את ג'סיקה לנקות את השרותים בשטיפה 22", "שלח את ג'סיקה למקות שירותי אורחים",
    "שלצאת ג'סיקה לנקות את המטבח", 'נקי את הסלון בלי להזיז את הכיסאות', 'אפשר בבקשה לטפל בסלון?']) {
    const f = nativeRoomActionFixture();
    f.source.request = request;
    let runs = 0;
    const tool = createJessicaTaskToolFactory({ ...f.options, task: { source: () => f.source,
      async run(task, work) {
        runs++;
        assert.equal(task.request, request);
        assert.equal(work.source.context.current.text, request);
        assert.equal(work.reasoning.disposition, 'reasoning-required');
        assert.equal(work.reasoning.admission.callId, work.callId);
        assert.equal(work.reasoning.effects.status, 'none');
        throw new Error('isolated native launch boundary');
      } } })(f.context);
    assert(tool && !Array.isArray(tool));
    await assert.rejects(f.run(tool), /isolated native launch boundary/);
    assert.equal(runs, 1);
    assert.equal(f.effects(), 0);
    assert.equal(f.state.reads, 0);
  }
});

test('native room action: existing reasoning assembly coexists without shadowing exact room actions', async () => {
  const f = nativeRoomActionFixture(); let runs = 0;
  const tool = createJessicaTaskToolFactory({ ...f.options, task: { source: () => f.source,
    async run() { runs++; throw new Error('No Run permitted for this exact action'); } } })(f.context);
  assert(tool && !Array.isArray(tool));
  const result = await f.run(tool); assert.equal(result.details && typeof result.details === 'object' && 'operation' in result.details ? result.details.operation : null, 'clean');
  assert.equal(runs, 0); assert.equal(f.effects(), 1);
});

function nativeActionResponse(f: ReturnType<typeof nativeRoomActionFixture>, result: ReturnType<typeof validateDomainResult>) {
  const current = f.state.guards[0]!;
  return createMainResponseDelivery({ mode: 'native-resolver', requestId: 'original-input', agentId: 'main',
    runId: () => 'fixture-main-run', assertCurrent: current,
    responseFor: () => createResponseV4Envelope({ messageCandidate: null }, { requestId: 'original-input',
      source: { type: 'main', agentId: 'main', runId: 'fixture-main-run' }, results: [result],
      lifecycle: { domainExecution: 'attempted', failure: null },
      responsePolicy: { preferredMode: 'deterministic', allowedModes: ['deterministic'] } }),
    presentation: { language: 'he', timezone: 'Asia/Jerusalem', now: f.clock().toISOString(),
      assertResponseCurrent: current, renderDomainResult: renderJessicaDomainResult } });
}

test('a room name that cannot be presented fails before dispatch', async () => {
  const f = roomActionFixture();
  f.room.label = 'Living Room';
  await assert.rejects(f.run(), /jessica_completion_room_label_invalid/);
  assert.equal(f.effects(), 0);
});

test('native room action: native Response owner prepares only the verified start and rechecks retained custody', async () => {
  const f = nativeRoomActionFixture();
  // Only the selected registry knows the reviewed spelling. The captured plugin
  // may have no adjacent config directory at all.
  f.room.aliases = f.room.aliases.filter(alias => alias !== 'הסלון');
  const result = validateDomainResult((await f.run()).details);
  assert.equal(result.content?.state === 'usable' && result.content.text, 'ג׳סיקה קיבלה את המשימה לנקות את סלון.');
  const response = nativeActionResponse(f, result);
  const prepared = response.prepare({ text: 'Untrusted completion claim from Main' });
  assert.equal(prepared.text, 'ג׳סיקה קיבלה את המשימה לנקות את סלון.');
  assert(plain(result.facts.data));
  assert.equal(renderJessicaDomainResult({ ...result, facts: { ...result.facts,
    data: { ...result.facts.data, roomLabels: [{ slug: f.room.slug, segmentId: 999, label: f.room.label }] } } },
    { language: 'he' }).kind, 'unsupported');
  assert.equal(response.snapshot().outcome, 'prepared');
  assert.equal(renderJessicaDomainResult({ ...result, facts: { ...result.facts,
    verificationScope: ['room_cleaning_completion'] } }, { language: 'he' }).kind, 'unsupported');
  f.source.cutoff.generation = 'replaced-input';
  assert.equal(response.beforeNativeDeliver(prepared, { kind: 'final' }), null);
  assert.equal(f.effects(), 1);
});

test('native room action: native Response preserves uncertain effects without an optimistic start or completion claim', async () => {
  const f = nativeRoomActionFixture(); f.unknown();
  const result = validateDomainResult((await f.run()).details);
  const prepared = nativeActionResponse(f, result).prepare({ text: 'Cleaning completed successfully' });
  assert.equal(prepared.text, 'לא הצלחתי לאמת את תחילת הניקוי. ייתכן שהפעולה בוצעה; לא אבצע אותה שוב אוטומטית.');
  assert.equal(result.effects.status, 'possible'); assert.equal(result.effects.reconciliation.required, true);
  assert.equal(f.effects(), 1);
});

function fixture() {
  const state = { live: true, reads: 0, revokeRead: false, revokeSerialize: false };
  const context: OpenClawPluginToolContext<2> = { agentId: 'main', requesterSenderId: 'fixture-private',
    deliveryContext: { channel: 'whatsapp', accountId: 'fixture-account', to: 'fixture-private' },
    assertInvocationCurrent() { assert(state.live, 'invocation retired'); } };
  const abort = new AbortController();
  const policy = loadPolicy({ version: '1', defaultDecision: 'deny', rules: ['read', 'control'].map(actionClass => ({ subject: 'reader', actionClass,
    deviceScope: 'jessica-vacuum', decision: 'allow' })) });
  const factory = createJessicaTaskToolFactory({ roster: { accountId: 'fixture-account', approvedIds: ['reader'],
    subjectForRoute: route => route === 'fixture-private' ? 'reader' : null }, policy,
    clock: () => new Date('2026-10-26T08:00:00Z'),
    async read(request, identity, authority) {
      assert.deepEqual(request, { operation: 'status' }); assert(identity); authority.assertCurrent(); state.reads++;
      if (state.revokeRead) state.live = false;
      return validateResult({ schemaVersion: '1', status: 'success', domain: 'jessica-vacuum', operation: 'status', verified: true,
        data: { kind: 'status', observedAt: '2026-10-26T08:00:00Z', sourceUpdatedAt: '2026-10-26T07:59:00Z', freshness: 'fresh',
          state: 'docked', batteryLevel: 90, activeSegments: [], currentSegment: null }, warnings: [], error: null, pendingContext: null }, null,
        new Date('2026-10-26T08:00:00Z'));
    }, jsonResult(value) { if (state.revokeSerialize) state.live = false;
      return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }; } });
  const tool = factory(context); assert(tool && !Array.isArray(tool)); return { state, context, abort, factory, tool };
}

for (const fault of ['none', 'forged-intent', 'foreign-source', 'foreign-caller', 'missing-caller', 'changed-source',
  'changed-caller', 'cancelled', 'retired-after-effect', 'changed-at-serialization', 'duplicate',
  'pending', 'pending-possible-effects', 'pending-multiple', 'pending-wrong-target', 'pending-v1', 'pending-null', 'pending-stale', 'pending-expired',
  'pending-replayed', 'pending-missing-history', 'pending-restatement'] as const) {
  test(`Main intent entry retains original Jessica mutation custody: ${fault}`, async () => {
    const f = domainFixture(); let changed = false, effects = 0, taskLive = true;
    let retainedCompletion: (() => void) | undefined;
    const pendingCase = fault.startsWith('pending');
    const text = pendingCase ? 'The living room' : 'Clean the living room';
    const reference = { schemaVersion: 1 as const, domain: 'jessica-vacuum' as const,
      binding: { requesterId: 'fixture-private', conversationId: 'original-conversation' }, clarificationId: 'original-question' };
    const expiresAt = new Date(f.clock().getTime() + (fault === 'pending-expired' ? -1 : 600_000)).toISOString();
    const prior = validateDomainResult({ schemaVersion: 2, kind: 'benson.domain-result', domain: 'jessica-vacuum',
      domainSchemaVersion: '1', executionMode: 'agentic', operation: 'clean', outcome: { disposition: 'handled', status: 'clarification_required' },
      facts: { verified: false, verificationScope: [], data: { question: 'Which room did you mean?',
        ...(fault === 'pending-restatement' ? { restate: 'target' } : {}), candidates: [
        { room: fault === 'pending-wrong-target' ? 'hallway' : 'living_room', label: 'Living room' }] } },
      evidence: { observations: [], gaps: [] }, warnings: [], failures: { domain: null, handling: null },
      effects: fault === 'pending-possible-effects' ? { status: 'possible', refs: [], details: [], reconciliation: { required: true, reason: 'UNRESOLVED_DISPATCH' } } : { status: 'none', refs: [], details: [], reconciliation: { required: false, reason: null } }, uncertainty: fault === 'pending-possible-effects' ? [{ code: 'UNRESOLVED_DISPATCH' }] : [],
      pendingContext: { schemaVersion: 1, binding: reference.binding, expiresAt,
        value: { version: '1', clarificationId: reference.clarificationId, expiresAt } },
      content: { state: 'unavailable', reason: { code: 'DOMAIN_RENDERING_REQUIRED', detail: 'Render question' } } });
    const context: OpenClawPluginToolContext<2> = { agentId: 'main', sessionKey: 'actual-main', sessionId: 'actual-main-id',
      requesterSenderId: 'fixture-private', deliveryContext: { channel: 'whatsapp', accountId: 'fixture-account', to: 'fixture-private' },
      assertInvocationCurrent() { assert(taskLive, 'Task invocation retired'); f.authority.assertCurrent(); } };
    if (fault === 'missing-caller') delete context.sessionId;
    const create = createJessicaTaskToolFactory({ roster: { accountId: 'fixture-account', approvedIds: [...new Set(loadPolicy(f.policy).rules.map(rule => rule.subject))],
      subjectForRoute: route => route === 'fixture-private' ? 'oren' : null }, policy: loadPolicy(f.policy),
      read: async () => { throw new Error('Intent cannot use the status path'); },
      clock: f.clock,
      jsonResult(value, callId, assertCompletion) {
        assert.equal(callId, 'original-call'); assert.equal(typeof assertCompletion, 'function'); retainedCompletion = assertCompletion;
        if (fault === 'changed-at-serialization') changed = true;
        return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }; },
      task: {
        ...pendingCase && fault !== 'pending-missing-history' ? { async history() {
          return { results: Array.from({ length: fault === 'pending-multiple' ? 5 : 1 }, (_, i) => ({
            input: { entryId: 'persisted-question-' + i }, requestId: fault === 'pending-replayed' ? 'original-input' : 'question-input-' + i, entryId: 'question-result-' + i,
            result: i === 0 ? prior : validateDomainResult({ ...prior, pendingContext: { ...prior.pendingContext!,
              value: { ...prior.pendingContext!.value, clarificationId: 'other-' + i } } }) })),
            assertCurrent() { f.authority.assertCurrent(); }, assertRetainedCurrent() { f.authority.assertCurrent(); } };
        } } : {},
        source: () => ({ request: text,
          binding: { conversationRef: 'original-conversation', channel: 'whatsapp', accountId: fault === 'foreign-source' ? 'foreign' : 'fixture-account',
            kind: 'direct', peerId: 'fixture-private', threadId: null, requesterId: 'fixture-private' },
          currentTurn: () => ({ entryId: changed ? 'replacement' : 'original-input', role: 'user', text,
            sender: { source: 'canonical_peer_binding', id: 'fixture-private', channel: 'whatsapp', accountId: 'fixture-account' }, inputProvenance: { kind: 'external_user' } }),
          assertCurrent() { f.authority.assertCurrent(); }, assertAuthorized() { f.authority.assertCurrent(); } }),
        async run(_request, work) {
          assert.equal(work.execution.requestEpoch, 'original-input'); assert.deepEqual(work.execution.identity, f.identity);
          if (fault === 'pending') assert.throws(() => work.pending!.assertRequest({
            ...f.request, preferences: { lifetime: 'temporary', repeats: 2 } }), /jessica_pending_request_mismatch/);
          if (fault === 'changed-source') changed = true;
          if (fault === 'changed-caller') context.sessionId = 'replacement';
          if (fault === 'cancelled') f.abort.abort();
          const rawFactory = createJessicaExecuteToolFactory({ registryConfig: f.registry, policyConfig: f.policy,
            roster: { accountId: 'fixture-account', approvedIds: [...new Set(loadPolicy(f.policy).rules.map(rule => rule.subject))], subjectForRoute: () => null },
            source: work.execution, store: f.store, clock: f.clock, wait: async () => {}, pollCounts: { clean: 1 },
            ...work.pending ? { pending: work.pending } : {},
            driver: { async read() { return structuredClone(f.evidence); }, async dispatch(_step, guard) {
              await guard.assertMutationCurrent(); guard.assertCurrent(); effects++; f.tick(); const at = f.clock().toISOString();
              f.evidence.status = { observedAt: at, sourceUpdatedAt: at, state: 'cleaning', activeSegments: [f.room.segmentId], currentSegment: null };
              f.evidence.taskStatus = { observedAt: at, sourceUpdatedAt: at, state: 'room_cleaning' };
              f.evidence.taskDevice = { value: 3, sourceReadAt: at };
              if (fault === 'retired-after-effect') f.retire();
              return { accepted: true };
            } }, jsonResult: (value, verify, callId) => {
              assert.equal(callId, 'actual-child-call'); assert.equal(typeof verify, 'function');
              return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }; } });
          const raw = rawFactory({ agentId: 'jessica-vacuum', sessionKey: 'agent:jessica-vacuum:subagent:actual',
            assertInvocationCurrent: work.execution.authority.assertCurrent }); assert(raw && !Array.isArray(raw));
          const value = normalizeLegacyTaskResult((await raw.execute('actual-child-call', f.request)).details,
            { taskId: work.callId, pendingBinding: null, pendingExpiresAt: null });
          assert(plain(value.data) && typeof value.data.operationId === 'string');
          const details = [{ kind: 'jessica-dispatch', operationId: value.data.operationId, verified: true }];
          const facts = { domain: value.domain, domainSchemaVersion: value.domainSchemaVersion, operation: value.operation,
            status: value.status, verified: value.verified, verificationScope: ['room_cleaning'], data: value.data,
            warnings: value.warnings, error: value.error, pendingContext: null, effects: details, uncertainty: [] };
          const binding = { inputId: 'original-input', admissionId: 'original-input', conversationId: 'original-conversation',
            runId: 'actual-child', agentId: 'jessica-vacuum', sessionKey: 'agent:jessica-vacuum:subagent:actual', sessionId: 'actual-child-id',
            domain: 'jessica-vacuum', taskId: work.callId, caller: { runId: 'main-run', agentId: 'main', sessionKey: 'actual-main',
              sessionId: fault === 'foreign-caller' ? 'foreign' : 'actual-main-id' }, completionTarget: 'CALLER', authorizationId: 'original-input',
            parentContinuation: { eligible: true, reason: null }, deliveryPolicy: { eligible: false, reason: null } };
          const authority = createCompletionAuthority({ schemaVersion: 6, kind: 'domain-task', binding, knownFacts: facts,
            results: [], coverage: 'complete', gaps: [], origin: 'agent' }, { assertCurrent: f.authority.assertCurrent });
          const completion = acceptAgentCompletion({ schemaVersion: 6, kind: 'domain-task', facts,
            userResponse: { state: 'unavailable', reason: { code: 'DOMAIN_RENDERING_REQUIRED', detail: 'Use verified domain facts' } } }, authority);
          return { completion, authority, effects: { status: 'known', refs: ['isolated-dispatch'], details, reconciliation: { required: false, reason: null } } };
        },
      } });
    const tool = create(context); assert(tool && !Array.isArray(tool));
    const request = { kind: 'benson.self-contained-request', version: pendingCase && fault !== 'pending-v1' ? 2 : 1,
      request: fault === 'forged-intent' ? 'replacement' : text,
      ...pendingCase && fault !== 'pending-v1' ? { pending: fault === 'pending-null' ? null : {
        ...reference, clarificationId: fault === 'pending-stale' ? 'stale' : reference.clarificationId } } : {} };
    const output = tool.execute('original-call', request, f.abort.signal);
    if (fault === 'none' || fault === 'duplicate' || fault === 'pending' || fault === 'pending-multiple') {
      const result = validateDomainResult((await output).details); assert.equal(result.executionMode, 'agentic');
      assert.equal(result.facts.verified, true); assert.equal(result.effects.status, 'known'); assert.equal(effects, 1);
      if (pendingCase) assert.deepEqual(JSON.parse(JSON.stringify(readDomainFactsData(result.facts.data).consumedPending)), reference);
      if (fault === 'duplicate') { await assert.rejects(tool.execute('retry', request), /already_started/); assert.equal(effects, 1); }
      assert(retainedCompletion); taskLive = false; retainedCompletion();
      await assert.rejects(tool.execute('after-retirement', request), /Task invocation retired/);
      f.retire(); assert.throws(retainedCompletion);
    } else { await assert.rejects(output); assert.equal(effects, ['foreign-caller', 'retired-after-effect', 'changed-at-serialization'].includes(fault) ? 1 : 0); }
  });
}
test('Main status adapter returns lossless domain facts and prepared content without a child Run', async () => {
  const f = fixture(), output = await f.tool.execute('fixture-call', { operation: 'status' }, f.abort.signal);
  const result = validateDomainResult(output.details), content = output.content[0]; assert(content?.type === 'text');
  assert.deepEqual(JSON.parse(content.text), JSON.parse(JSON.stringify(result))); assert.equal(result.executionMode, 'deterministic');
  assert.equal(result.facts.verified, true); assert.equal(result.effects.status, 'none');
  assert(plain(result.facts.data)); assert.equal(result.facts.data.batteryLevel, 90); assert(result.content?.state === 'usable'); assert.equal(f.state.reads, 1);
});
for (const mode of ['foreign-account', 'missing-route', 'missing-group-sender', 'foreign-group-sender', 'private-mismatch',
  'forged-params', 'mutation', 'closed', 'aborted', 'async-assertion', 'revoke-read', 'revoke-serialize'] as const) {
  test(`Main status refuses ${mode}`, async () => {
    const f = fixture(); let request: unknown = { operation: 'status' };
    if (mode === 'foreign-account') f.context.deliveryContext = { channel: 'whatsapp', accountId: 'foreign', to: 'fixture-private' };
    if (mode === 'missing-route') delete f.context.deliveryContext;
    if (mode === 'missing-group-sender' || mode === 'foreign-group-sender') {
      f.context.deliveryContext = { channel: 'whatsapp', accountId: 'fixture-account', to: 'fixture-group@g.us' };
      f.context.requesterSenderId = mode === 'missing-group-sender' ? '' : 'foreign';
    }
    if (mode === 'private-mismatch') f.context.requesterSenderId = 'foreign';
    if (mode === 'forged-params') request = { operation: 'status', senderId: 'foreign' };
    if (mode === 'mutation') request = { operation: 'clean', target: { kind: 'home' } };
    if (mode === 'closed') f.state.live = false;
    if (mode === 'aborted') f.abort.abort();
    if (mode === 'async-assertion') f.context.assertInvocationCurrent = async () => {};
    if (mode === 'revoke-read') f.state.revokeRead = true;
    if (mode === 'revoke-serialize') f.state.revokeSerialize = true;
    await assert.rejects(f.tool.execute('negative-call', request, f.abort.signal));
    assert.equal(f.state.reads, mode === 'revoke-read' || mode === 'revoke-serialize' ? 1 : 0);
  });
}
test('authorized group sender and optional signal preserve the existing read scope', async () => {
  const f = fixture(); f.context.deliveryContext = { channel: 'whatsapp', accountId: 'fixture-account', to: 'fixture-group@g.us' };
  await f.tool.execute('group-call', { operation: 'status' }); assert.equal(f.state.reads, 1);
  assert.equal(f.factory({ ...f.context, agentId: 'jessica-vacuum' }), null);
  f.state.live = false; await assert.rejects(f.tool.execute('retired-call', { operation: 'status' }));
});
for (const mode of ['success', 'foreign-agent', 'foreign-route', 'forged-input', 'disabled-operation', 'retired-after-read', 'retired-at-serialization', 'foreign-result',
  'missing-route', 'source-without-route', 'retired-source', 'cancelled-source', 'async-native-authority'] as const) {
  test(`domain raw read adapter preserves its existing boundary: ${mode}`, async () => {
    const f = domainFixture(); let live = true, reads = 0;
    let retainedCompletion: ((args: unknown, value: unknown) => void) | undefined;
    const sourceAbort = new AbortController();
    if (mode === 'cancelled-source') sourceAbort.abort();
    const policy = loadPolicy(f.policy);
    const create = createJessicaReadToolFactory({ registryConfig: f.registry, policy, clock: f.clock,
      roster: { accountId: 'fixture-account', approvedIds: [...new Set(policy.rules.map(rule => rule.subject))],
        subjectForRoute: route => route === 'fixture-private' ? 'oren' : null },
      ...(['source-without-route', 'retired-source', 'cancelled-source'].includes(mode) ? {
        source: { identity: f.identity, authority: { signal: sourceAbort.signal,
          assertCurrent() { assert(mode !== 'retired-source', 'original source retired'); } } },
      } : {}),
      async read(request, identity, authority) {
        assert.deepEqual(request, { operation: 'status' }); assert.deepEqual(identity, f.identity); authority.assertCurrent(); reads++;
        await Promise.resolve(); if (mode === 'retired-after-read') live = false;
        return validateResult({ schemaVersion: '1', status: 'success', domain: 'jessica-vacuum', operation: mode === 'foreign-result' ? 'capabilities' : 'status', verified: true,
          data: mode === 'foreign-result' ? { kind: 'capabilities', observedAt: f.clock().toISOString(), sourceUpdatedAt: null, freshness: 'fresh', capabilities: [], inventoryScope: 'accepted_registry_only', liveAvailability: 'not_checked' }
            : { kind: 'status', observedAt: f.clock().toISOString(), sourceUpdatedAt: null, freshness: 'fresh', state: 'docked', batteryLevel: 90, activeSegments: [], currentSegment: null },
          warnings: [], error: null, pendingContext: null }, null, f.clock());
      },
      jsonResult(value, callId, assertCompletion) {
        assert.equal(callId, 'raw-read'); assert.equal(typeof assertCompletion, 'function'); retainedCompletion = assertCompletion;
        assertCompletion({ operation: 'status' }, value);
        if (mode === 'retired-at-serialization') live = false;
        return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }; },
    });
    const ctx: OpenClawPluginToolContext<2> = { agentId: mode === 'foreign-agent' ? 'main' : 'jessica-vacuum', requesterSenderId: 'fixture-private',
      deliveryContext: { channel: 'whatsapp', accountId: mode === 'foreign-route' ? 'foreign' : 'fixture-account', to: 'fixture-private' },
      assertInvocationCurrent() { assert(live); } };
    if (['missing-route', 'source-without-route', 'retired-source', 'cancelled-source'].includes(mode)) delete ctx.deliveryContext;
    if (mode === 'async-native-authority') ctx.assertInvocationCurrent = async () => {};
    const tool = create(ctx);
    if (mode === 'foreign-agent') { assert.equal(tool, null); assert.equal(reads, 0); return; }
    assert(tool && !Array.isArray(tool)); const schema = Compile(tool.parameters);
    assert(schema.Check({ operation: 'status' })); assert(!schema.Check({ operation: 'room_settings', room: 'living_room' }));
    const request = mode === 'forged-input' ? { operation: 'status', requesterId: 'oren' } : mode === 'disabled-operation' ? { operation: 'room_settings', room: 'living_room' } : { operation: 'status' };
    const output = tool.execute('raw-read', request);
    if (mode !== 'success' && mode !== 'source-without-route') { await assert.rejects(output); assert.equal(reads, ['retired-after-read', 'retired-at-serialization', 'foreign-result'].includes(mode) ? 1 : 0); return; }
    const released = await output;
    const result = validateResult(released.details, null, f.clock());
    assert.equal(result.schemaVersion, '1'); assert.equal(result.operation, 'status'); assert.equal(result.verified, true); assert.equal(reads, 1);
    const text = released.content[0]; assert(text?.type === 'text' && typeof text.text === 'string');
    const view: unknown = JSON.parse(text.text);
    assert(plain(view) && plain(view.facts));
    assert.deepEqual(Object.keys(view).sort(), ['facts', 'schemaVersion']); assert.equal(view.schemaVersion, 2);
    assert.deepEqual(view.facts.verificationScope, ['status_read']); assert.deepEqual(view.facts.uncertainty, []);
    assert.equal(view.facts.domainSchemaVersion, result.schemaVersion); assert.deepEqual(view.facts.data, result.data);
    assert(!Object.hasOwn(view.facts, 'binding')); assert(!Object.hasOwn(result, 'facts'));
    assert(retainedCompletion); retainedCompletion(request, result);
    assert.throws(() => retainedCompletion!({ operation: 'rooms' }, result), /jessica_read_evidence_mismatch/);
    assert.throws(() => retainedCompletion!(request, { ...result, verified: false }), /jessica_read_evidence_mismatch/);
    live = false;
    if (mode === 'source-without-route') {
      retainedCompletion(request, result); sourceAbort.abort(); assert.throws(() => retainedCompletion!(request, result));
    } else assert.throws(() => retainedCompletion!(request, result));
    assert.equal(reads, 1);
  });
}

test('read receipts retain v1 and only clean inventory successes expose v2 facts', async () => {
  for (const scenario of ['inventory', 'warning', 'failure'] as const) {
    const operation = scenario === 'failure' ? 'status' : 'capabilities';
    const f = domainFixture(), policy = loadPolicy(f.policy);
    const raw = validateResult({ schemaVersion: '1', domain: 'jessica-vacuum', operation,
      status: operation === 'status' ? 'failure' : 'success', verified: operation !== 'status',
      data: operation === 'status' ? null : { kind: 'capabilities', observedAt: f.clock().toISOString(), sourceUpdatedAt: null,
        freshness: 'fresh', capabilities: [], inventoryScope: 'accepted_registry_only', liveAvailability: 'not_checked' },
      warnings: scenario === 'warning' ? [{code:'LIMITED',message:'Incomplete inventory'}] : [],
      error: operation === 'status' ? { code: 'SOURCE_UNAVAILABLE', stage: 'verification', retryable: false,
        retryMode: 'none', sideEffects: 'none', message: 'Synthetic read failure' } : null, pendingContext: null }, null, f.clock());
    const create = createJessicaReadToolFactory({ registryConfig: f.registry, policy, clock: f.clock,
      roster: { accountId: 'fixture-account', approvedIds: [...new Set(policy.rules.map(rule => rule.subject))],
        subjectForRoute: route => route === 'fixture-private' ? 'oren' : null },
      async read() { return raw; }, jsonResult(value) { return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value }; } });
    const tool = create({ agentId: 'jessica-vacuum', requesterSenderId: 'fixture-private',
      deliveryContext: { channel: 'whatsapp', accountId: 'fixture-account', to: 'fixture-private' }, assertInvocationCurrent() {} });
    assert(tool && !Array.isArray(tool)); const result = await tool.execute('read', { operation });
    const text = result.content[0]; assert(text?.type === 'text' && typeof text.text === 'string');
    const view = JSON.parse(text.text);
    assert.deepEqual(result.details, raw);
    if (scenario === 'inventory') {
      assert.equal(view.schemaVersion, 2);
      assert.deepEqual(view.facts.data, raw.data);
      assert.deepEqual(view.facts.verificationScope, ['capabilities_read']);
    } else assert.deepEqual(view, raw);
  }
});

for (const mode of ['success', 'missing-log', 'throwing-log', 'retired', 'cancelled', 'invalid-request',
  'invalid-result', 'entry-logger-revocation', 'logger-revocation'] as const) {
  test(`delegated read diagnostic preserves privacy and live guards (unit mock): ${mode}`, async () => {
    const f = domainFixture(), abort = new AbortController(), messages: string[] = [];
    let live = true, reads = 0;
    const current = () => assert(live, 'mock native scope retired');
    const context = { agentId: 'jessica-vacuum', sessionKey: 'actual-child-key', sessionId: 'actual-child-session',
      assertInvocationCurrent: current,
      delegatedRequester: { contract: 'openclaw.requester-delegation.v1' as const,
        parent: { agentId: 'main', sessionKey: 'actual-parent-key', sessionId: 'actual-parent-session',
          runId: 'actual-parent-run', toolName: 'jessica_task', toolCallId: 'actual-parent-call' },
        child: { agentId: 'jessica-vacuum', sessionKey: 'actual-child-key', sessionId: 'actual-child-session', runId: 'actual-child-run' },
        requester: { senderId: 'fixture-private', deliveryContext: { channel: 'whatsapp', accountId: 'fixture-account', to: 'fixture-private' } },
        signal: abort.signal, assertCurrent: current } };
    const roster = { accountId: 'fixture-account', approvedIds: [...new Set(loadPolicy(f.policy).rules.map(rule => rule.subject))],
      subjectForRoute: (route: string) => route === 'fixture-private' ? 'oren' : null };
    const source = resolveJessicaRequesterDelegation(context, roster, mode === 'missing-log' ? undefined : message => {
      if (mode === 'throwing-log') throw Error('sensitive logger failure must not escape');
      messages.push(message);
      if (mode === 'entry-logger-revocation' || mode === 'logger-revocation' && messages.length === 2) live = false;
    });
    assert(source);
    const tool = createJessicaReadToolFactory({ roster, source, registryConfig: f.registry, policy: loadPolicy(f.policy), clock: f.clock,
      async read(_request, _identity, authority) {
        authority.assertCurrent(); reads++;
        const at = f.clock().toISOString();
        return validateResult({ schemaVersion: '1', domain: 'jessica-vacuum', operation: 'status', status: 'success', verified: true,
          data: { kind: 'status', observedAt: at, sourceUpdatedAt: at, freshness: 'fresh', state: 'docked', batteryLevel: 90,
            activeSegments: [], currentSegment: null }, warnings: [], error: null, pendingContext: null }, null, f.clock());
      }, jsonResult(value) {
        if (mode === 'invalid-result') throw Error('serialization refused');
        return { content: [{ type: 'text', text: JSON.stringify(value) }], details: value };
      } })(context);
    assert(tool && !Array.isArray(tool));
    if (mode === 'retired') live = false;
    if (mode === 'cancelled') abort.abort();
    const output = tool.execute('actual-child-call', { operation: mode === 'invalid-request' ? 'invalid-read' : 'status' });
    if (['retired', 'cancelled', 'invalid-request', 'invalid-result', 'entry-logger-revocation', 'logger-revocation'].includes(mode))
      await assert.rejects(output);
    else assert.equal(validateResult((await output).details, null, f.clock()).status, 'success');
    assert.equal(reads, ['retired', 'cancelled', 'invalid-request', 'entry-logger-revocation'].includes(mode) ? 0 : 1);
    const expectedPhases = ['success', 'logger-revocation'].includes(mode) ? ['read_admitted', 'read_validated']
      : ['invalid-result', 'entry-logger-revocation'].includes(mode) ? ['read_admitted'] : [];
    assert.deepEqual(messages.map(line => {
      for (const sensitive of ['fixture-private', 'fixture-account', 'actual-parent', 'actual-child', 'batteryLevel', 'docked', 'assertCurrent', 'signal'])
        assert(!line.includes(sensitive), 'no raw identifiers, result content or handles');
      const observation: unknown = JSON.parse(line.slice('benson.jessica_g1b '.length));
      assert(plain(observation) && plain(observation.parent) && plain(observation.child));
      const hash = (v: string) => createHash('sha256').update(v).digest('hex');
      assert.equal(observation.parent.toolCallIdSha256, hash('actual-parent-call'));
      assert.equal(observation.child.runIdSha256, hash('actual-child-run'));
      assert.deepEqual(observation.read, observation.phase === 'read_admitted' ? { operation: 'status' }
        : { operation: 'status', status: 'success', verified: true });
      return observation.phase;
    }), expectedPhases);
    live = false;
    const count = messages.length;
    source.observeRead?.('retired-projection', { phase: 'read_admitted', read: { operation: 'status' } });
    assert.equal(messages.length, count, 'retired source cannot emit new binding evidence');
  });
}

// Completion proof is deliberately synthetic. Vendor task IDs are absent; the
// private inert adapter attests the otherwise-unproven independent composite.
import { createJessicaCompletionEventEntry } from '../../../../../agents/jessica-vacuum/lib/task.js';
import { loadRegistry } from '../../../../../agents/jessica-vacuum/lib/registry.js';
import { createOperationState } from '../../../../../agents/jessica-vacuum/lib/operation-state.js';
import { createHaEventService, type HaEventConnection } from '../../../benson-routing/adapters/openclaw/ha-event-service.js';

async function completionEventFixture() {
  const f = roomActionFixture(), started = await f.run();
  assert(plain(started.facts.data) && typeof started.facts.data.operationId === 'string');
  const operationId = started.facts.data.operationId;
  const binding = await f.executor.state.correlation(operationId); assert(binding);
  const start = f.clock().toISOString(); f.tick(); f.tick(); f.tick(); const end = f.clock().toISOString();
  const proof = { version: '1' as const, level: 'simulated' as const, sourceRef: 'fixture-completion-source', inputId: 'bound-by-fixture',
    operationId, ownerGeneration: binding.owner.generation, requestHash: binding.requestHash, planHash: binding.planHash,
    identity: { kind: 'single-active-operation' as const, sourceGeneration: 'fixture-uninterrupted-generation',
      observedFrom: binding.createdAt, observedThrough: end, gap: false, replaced: false, rebooted: false },
    mapId: f.registry.mapBinding.mapId, mapFingerprint: binding.plan.mapFingerprint, mapGeneration: binding.plan.mapGeneration,
    segments: [f.room.segmentId], start: { observedAt: start, sourceReadAt: start, positiveProgress: 1 },
    terminal: { observedAt: end, sourceReadAt: end, successful: true, interrupted: false,
      historyRef: 'fixture-independent-history-row', mapId: f.registry.mapBinding.mapId, segments: [f.room.segmentId] } };
  const state = { supported: true, live: true, witnessLive: true, routeAllowed: true, closes: 0, failures: 0,
    results: [] as ReturnType<typeof validateDomainResult>[], receive: (_: string) => {}, gap: () => {},
    beforeEvidence: async () => {} };
  const createEntry = () => createJessicaCompletionEventEntry({ registry: loadRegistry(f.registry), policyConfig: f.policy,
    roster: { ...f.deps.roster, subjectForRoute: route => state.routeAllowed ? f.deps.roster.subjectForRoute(route) : null },
    state: f.executor.state, source: f.source, now: () => f.clock().getTime(),
    readAuthority(input) { return { inputId: input.source.inputId, sourceType: 'ha', sourceRef: proof.sourceRef,
      domain: 'jessica-vacuum', subject: 'fixture-observer', authorityRef: 'fixture-read-only', authorityRevision: '1',
      scopes: ['read'], expiresAt: f.clock().getTime() + 60_000, status: 'active', cancelled: false, replayState: 'fresh', commitment: 'uncommitted' }; },
    async readEvidence(input) {
      await state.beforeEvidence(); if (!state.supported) return null;
      const retained = structuredClone({ ...proof, inputId: input.source.inputId });
      return { proof: retained, assertCurrent(value) { assert(state.witnessLive, 'fixture witness revoked'); assert.deepEqual(value, retained); } };
    } });
  const connection: HaEventConnection = { sourceRef: proof.sourceRef, subscriptionId: 19,
    assertCurrent() { assert(state.live, 'fixture source retired'); },
    async subscribe(_type, receive, gap) { state.receive = receive; state.gap = gap; return () => {}; },
    close() { state.closes++; } };
  const service = createHaEventService({ sourceRef: proof.sourceRef,
    entries: [{ domain: 'jessica-vacuum', ...createEntry() }], async connect() { return connection; },
    observe(result) { state.results.push(validateDomainResult(result)); } });
  const context = { config: {}, stateDir: '/unused', logger: { info() {}, warn() {}, error() {}, debug() {} },
    serviceHealth: { reportFailure() { state.failures++; }, clearFailure() {} } };
  await service.start(context);
  const frame = { id: 19, type: 'event', event: { event_type: 'state_changed', time_fired: end,
    data: { entity_id: 'vacuum.jesica_jesica', new_state: { entity_id: 'vacuum.jesica_jesica', state: 'docked', last_updated: end,
      attributes: { has_error: false, task_status_device_observation: { value: 0, source_read_at: end } } } } } };
  async function send(value: unknown = frame) { state.receive(JSON.stringify(value)); await new Promise<void>(resolve => setImmediate(resolve)); }
  return { ...f, state, started, operationId, binding, proof, frame, service, context, createEntry, send };
}

test('completion event: simulated Tal start to correlated terminal DomainResult and original-route Response, no provider taskId/send/release', async () => {
  const f = await completionEventFixture(); await f.send();
  assert.equal(f.state.failures, 0); assert.equal(f.state.results.length, 1);
  const result = f.state.results[0]!; assert.equal(result.executionMode, 'deterministic');
  assert.equal(result.operation, 'clean_completion'); assert.equal(result.outcome.status, 'success');
  assert.equal(result.facts.verified, true); assert.deepEqual(result.facts.verificationScope, ['simulated_room_cleaning_completion']);
  assert(plain(result.facts.data)); assert.equal(result.facts.data.operationId, f.operationId);
  assert.equal(result.facts.data.proofLevel, 'simulated'); assert.equal(result.facts.data.room, 'living_room');
  assert.deepEqual(JSON.parse(JSON.stringify(result.facts.data.originalReturnRoute)), f.source.binding);
  assert.equal(result.effects.status, 'none'); assert.match(result.content?.state === 'usable' ? result.content.text : '', /^Simulation only:/);
  assert.equal(f.effects(), 1); assert.deepEqual((await f.executor.state.resource()).owner, f.binding.owner);
  const row = f.store.data.get('device:jessica-vacuum'); assert(plain(row)); assert.equal(row.version, '4');
  // Existing start/history is immutable; physical completion is separately claimed.
  assert.deepEqual((await f.executor.state.operation(f.operationId))?.value, await f.executor.state.history(f.binding.owner.requestKey).then(v => v?.result));
  assert.equal(await createOperationState(f.store, { verifyRelease: () => true }).releaseResource(f.binding.owner, {}), false);
  await f.service.stop?.(f.context);
});

test('completion event: duplicate is durably suppressed after consumer reconstruction, with custody retained', async () => {
  const f = await completionEventFixture(); await f.send(); await f.send();
  assert.equal(f.state.results[1]?.outcome.disposition, 'suppressed');
  assert.equal(f.state.results[1]?.content, null);
  const entry = f.createEntry(); const request = entry.prepareRequest(f.frame);
  // A reconstructed source uses another event identity; still one claim per owned operation.
  const result = await entry.execute({ schemaVersion: 1, kind: 'benson.source-input', domain: 'jessica-vacuum', scope: 'read',
    source: { type: 'ha', ref: f.proof.sourceRef, inputId: 'fixture-after-reconstruction' }, request }, () => {});
  assert.equal(result.outcome.disposition, 'suppressed'); assert.equal(result.content, null);
  assert.equal((await f.executor.state.resource()).owner?.operationId, f.operationId);
  await f.service.stop?.(f.context);
});

for (const fault of ['unqualified-dreame', 'foreign-operation', 'foreign-owner-generation', 'foreign-request-hash', 'wrong-room', 'wrong-terminal-room',
  'wrong-map', 'gap', 'external-replacement', 'reboot', 'interrupted', 'failed-terminal', 'stale-frame', 'error-frame',
  'wrong-device', 'zero-progress', 'revoked-original', 'changed-cutoff', 'foreign-current-input', 'unauthorized-route', 'revoked-witness', 'owner-changed', 'original-text-changed', 'unknown-version'] as const) {
  test(`completion event: fail closed ${fault}`, async () => {
    const f = await completionEventFixture();
    if (fault === 'unqualified-dreame') f.state.supported = false;
    if (fault === 'foreign-operation') f.proof.operationId = 'foreign-operation';
    if (fault === 'foreign-owner-generation') f.proof.ownerGeneration++;
    if (fault === 'foreign-request-hash') f.proof.requestHash = 'foreign-request';
    if (fault === 'wrong-room') f.proof.segments = [999];
    if (fault === 'wrong-terminal-room') f.proof.terminal.segments = [999];
    if (fault === 'wrong-map') f.proof.mapFingerprint = 'foreign-map';
    if (fault === 'gap') f.proof.identity.gap = true;
    if (fault === 'external-replacement') f.proof.identity.replaced = true;
    if (fault === 'reboot') f.proof.identity.rebooted = true;
    if (fault === 'interrupted') f.proof.terminal.interrupted = true;
    if (fault === 'failed-terminal') f.proof.terminal.successful = false;
    if (fault === 'stale-frame') f.frame.event.data.new_state.attributes.task_status_device_observation.source_read_at = '2000-01-01T00:00:00Z';
    if (fault === 'error-frame') f.frame.event.data.new_state.attributes.has_error = true;
    if (fault === 'wrong-device') f.frame.event.data.new_state.entity_id = 'vacuum.foreign';
    if (fault === 'zero-progress') f.proof.start.positiveProgress = 0;
    if (fault === 'revoked-original') f.retire();
    if (fault === 'changed-cutoff') f.source.cutoff.generation = 'later-generation';
    if (fault === 'foreign-current-input') f.source.currentTurn = () => ({ entryId: 'foreign-input', role: 'user', text: f.source.request,
      sender: { source: 'canonical_peer_binding', id: 'tal-route', channel: 'whatsapp', accountId: 'fixture-account' }, inputProvenance: { kind: 'external_user' } });
    if (fault === 'unauthorized-route') f.state.routeAllowed = false;
    if (fault === 'revoked-witness') f.state.witnessLive = false;
    if (fault === 'unknown-version') Reflect.set(f.proof, 'version', '99');
    if (fault === 'original-text-changed') f.state.beforeEvidence = async () => { f.source.request = 'Clean the hallway'; };
    if (fault === 'owner-changed') f.state.beforeEvidence = async () => {
      const row = structuredClone(f.store.data.get('device:jessica-vacuum')); assert(plain(row) && plain(row.resource));
      row.resource.uncertain = true; f.store.data.set('device:jessica-vacuum', row);
    };
    await f.send();
    assert(!f.state.results.some(result => result.facts.verified === true));
    assert(f.state.results.every(result => result.outcome.disposition !== 'handled'));
    const row = f.store.data.get('device:jessica-vacuum'); assert(plain(row)); assert.notEqual(row.version, '4');
    assert.equal(f.effects(), 1); assert.equal((await f.executor.state.resource()).owner?.operationId, f.operationId);
    await f.service.stop?.(f.context);
  });
}

test('completion event: concurrent consumers prepare at most one success through canonical CAS', async () => {
  const f = await completionEventFixture(); const entry = f.createEntry();
  const input = (id: string) => ({ schemaVersion: 1 as const, kind: 'benson.source-input' as const,
    domain: 'jessica-vacuum' as const, scope: 'read' as const,
    source: { type: 'ha' as const, ref: f.proof.sourceRef, inputId: id }, request: entry.prepareRequest(f.frame) });
  const results = await Promise.all([entry.execute(input('fixture-one'), () => {}), entry.execute(input('fixture-two'), () => {})]);
  assert.equal(results.filter(result => result.outcome.disposition === 'handled').length, 1);
  assert.equal((await f.executor.state.resource()).owner?.operationId, f.operationId);
  await f.service.stop?.(f.context);
});

test('completion event: custody becomes uncertain after claim, so no successful Response is prepared', async () => {
  const f = await completionEventFixture();
  f.store.beforeLookup = async key => {
    if (key !== 'device:jessica-vacuum') return;
    const row = structuredClone(f.store.data.get(key));
    if (plain(row) && row.version === '4' && plain(row.resource)) { row.resource.uncertain = true; f.store.data.set(key, row); }
  };
  await f.send(); assert(!f.state.results.some(result => result.facts.verified === true));
  f.store.beforeLookup = undefined;
  const row = f.store.data.get('device:jessica-vacuum'); assert(plain(row)); assert.equal(row.version, '4');
  assert.equal((await f.executor.state.resource()).uncertain, true);
  await f.service.stop?.(f.context);
});

function ingressActionFixture() {
  const f = roomActionFixture(); let releaseLive = true;
  const origin = { version: '2' as const, kind: 'native-ingress' as const, binding: f.source.binding, messageId: 'native-message-id',
    inputId: ingressInputId(f.source.binding, 'native-message-id'), textHash: ingressTextHash(f.source.request) };
  const source: NativeCurrentInputEvidence = { ...f.source, origin,
    currentTurn() { return { entryId: origin.inputId, role: 'user', text: this.request,
      sender: { source: 'canonical_peer_binding', id: 'tal-route', channel: 'whatsapp', accountId: 'fixture-account' },
      inputProvenance: { kind: 'external_user' } }; }, assertRetainedCurrent() { assert(releaseLive, 'Native release retired'); } };
  const run = () => executeJessicaRoomTask({ kind: 'benson.self-contained-request', version: 1, request: source.request },
    { ...f.deps, source, assertResultCurrent() { assert(releaseLive, 'Domain release retired'); } });
  return { ...f, source, origin, run, retireRelease() { releaseLive = false; } };
}
test('legacy cached room replay retains the dispatch without verifying a start or issuing another command',async()=>{
  const f=ingressActionFixture();
  assert.equal((await f.run()).outcome.status,'success');
  const {owner}=await f.executor.state.resource();
  assert(owner);
  for (const key of ['request:'+owner.requestKey,'operation:'+owner.operationId]) {
    const row=f.store.data.get(key);
    assert(plain(row) && plain(row.result) && plain(row.result.data) && plain(row.result.data.observation));
    delete row.result.data.observation.deviceTask;
  }
  const preserved=structuredClone(f.store.data);
  for (let second=0;second<61;second++) f.tick();
  const replay=await f.run();
  assert.equal(replay.outcome.status,'failure');
  assert.deepEqual(replay.facts.verificationScope,[]);
  assert(plain(replay.facts.data) && replay.facts.data.outcome==='accepted');
  assert.equal(replay.effects.status,'known');
  assert.equal(replay.effects.reconciliation.required,true);
  const display=renderJessicaDomainResult(replay,{language:'he'});
  assert(display.kind==='rendered' && replay.content?.state==='usable');
  assert.equal(display.text,replay.content.text);
  assert.match(display.text,/שלחתי לג׳סיקה בקשת ניקוי.*לא הצלחתי לאמת/);
  assert.equal(f.effects(),1);
  assert.deepEqual(f.store.data,preserved);
});
test('ingress identity: exact replay reuses result and altered exact text cannot reuse terminal history', async () => {
  const f = ingressActionFixture(), first = await f.run(); assert.equal(first.outcome.status, 'success');
  assert.deepEqual(await f.run(), first); assert.equal(f.effects(), 1);
  const record = f.store.data.get('device:jessica-vacuum'); assert(plain(record)); assert.equal(record.version, '5');
  const owner = await f.executor.state.resource(); assert(owner.owner);
  assert.equal((await f.executor.state.correlation(owner.owner.operationId))?.version, '2');
  const index = f.store.data.get('operation:' + owner.owner.operationId); assert(plain(index)); assert.equal(index.version, '3');
  const stable = f.origin.inputId;
  Object.assign(f.source, { request: 'clean the living room' }); f.origin.textHash = ingressTextHash(f.source.request);
  assert.equal(f.origin.inputId, stable); // Same semantic room command, different original bytes.
  await assert.rejects(f.run); assert.equal(f.effects(), 1);
});
for (const fault of ['text-commitment', 'origin-version', 'input-identity'] as const) {
  test('ingress identity rejects ' + fault, async () => {
    const f = ingressActionFixture();
    if (fault === 'text-commitment') f.origin.textHash = '0'.repeat(64);
    if (fault === 'origin-version') Object.assign(f.origin, { version: '99' });
    if (fault === 'input-identity') f.origin.inputId = '0'.repeat(64);
    await assert.rejects(f.run); assert.equal(f.effects(), 0);
  });
}

test('ingress custody rejects asynchronous policy authority before any effect', async () => {
  const f = ingressActionFixture();
  await assert.rejects(() => executeJessicaRoomTask({ kind: 'benson.self-contained-request', version: 1, request: f.source.request },
    { ...f.deps, source: f.source, async assertResultCurrent() {} }));
  assert.equal(f.effects(), 0);
});
