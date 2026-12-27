import { createHash } from 'node:crypto';
import { assertInvocationCurrent } from '../../../integrations/openclaw/benson-routing/core/invocation.js';
import Type from 'typebox';
import { object, decode, fail, freeze, boundedCopy, assertion, TextSchema, nullable } from '../../../integrations/openclaw/benson-routing/core/value.js';
import { isDeepStrictEqual } from 'node:util';
import type { GrantedSourceDependencies } from '../../../integrations/openclaw/benson-routing/core/request-control.js';
import type { DomainNotification, SourceInput, NoRunOutcome } from '../../../integrations/openclaw/benson-routing/core/contracts.js';
import { prepareJessicaWarningEvent, projectJessicaWarningEvent, waterWarning, prepareJessicaCompletionEvent, projectJessicaCompletionEvent, verifyJessicaCompletionProof } from './ha-read.js';
import { loadRegistry, resolveRooms, reviewedRooms, type Registry } from './registry.js';
import { createSourceAdmissionController, NATIVE_READ_ADMISSION_VERSION, type SourceAdmissionController } from '../../../integrations/openclaw/benson-routing/core/request-control.js';
import { TaskEnvelopeSchema, type TaskEnvelope, type ConsumedPending, type AnyDomainResult, type NativeDispatchReadAdmission, type NativeActionOutcome } from '../../../integrations/openclaw/benson-routing/core/contracts.js';
import { reconstructDomainPending, createCurrentRequestContext, type CurrentRequestEvidence, type NativeCurrentInputEvidence, ingressTextHash, type ConversationCutoff, type CurrentRequestProjection } from '../../../integrations/openclaw/benson-routing/core/conversation-context.js';
import { validateTaskEnvelope } from '../../../integrations/openclaw/benson-routing/core/task-envelope.js';
import { readDomainFactsData, withDomainPending, validateDomainResultEnvelope } from '../../../integrations/openclaw/benson-routing/core/domain-result.js';
import { createNoRunDomainResult, NATIVE_READ_OUTCOME_VERSION, RESPONSE_CONTRACT_VERSION } from '../../../integrations/openclaw/benson-routing/core/envelope.js';
import { controlReadResponse, controlActionResponse, controlNotificationResponse } from '../../../integrations/openclaw/benson-routing/core/response-control.js';
import { renderJessicaReadText, renderJessicaStartText, renderJessicaCompletionText, renderJessicaWarning, renderRoomQuestion, interpretationUnavailable, previousRequestUnavailable, startRoomLabels } from './presentation.js';
import { matchesJessicaRequest, validateResult, type Observation, type Result } from './results.js';
import { changedFields } from './verification.js';
import { IdentitySchema, parseExecuteRequest, smartConflict, switchKeys, type Preferences, type RoomProfile, type ExecuteRequest, type ReadRequest } from './schemas.js';
import type { InvocationAuthority } from './ports.js';
import { loadPolicy, authorize } from './policy.js';
import { assertRosterPolicyAgreement, resolveTrustedIdentity, type FamilyRoutes } from './identity.js';
import { LIVE_NOTIFICATION_CONTRACT, advisoryIdentity, completionNotificationIdentity, type NotificationGrant, type DeliveryEvidence, type DeliveryStatus, OperationOriginSchema, operationInputId, type OperationOrigin, type OperationState, type OperationCorrelation } from './operation-state.js';
import type { createJessicaExecutor } from './executor.js';
import { deny, DomainError } from './errors.js';
function sourceOrigin(source: (CurrentRequestEvidence & { readonly cutoff: ConversationCutoff }) | NativeCurrentInputEvidence): OperationOrigin {
  return 'origin' in source ? source.origin : { binding: source.binding, cutoff: source.cutoff };
}
export const JESSICA_TASK_SCHEMA = object({ operation: Type.Literal('status') });

// Complete, current-only questions about an existing read. A compound request,
// time window or follow-up still needs its original interpretation path.
export function jessicaCurrentRead(text: string): ReadRequest | null {
  const input = text.trim().toLowerCase().replace(/\s+/gu,' ').replace(/[.?]$/u,'')
    .replace(/ג['׳]?סיקה/gu,'jessica');
  if (input === 'where is jessica' || input === 'איפה jessica') return { operation: 'rooms', detail: 'location' };
  if (input === 'which map is selected' || input === 'איזו מפה נבחרה לjessica')
    return { operation: 'rooms', detail: 'map' };
  if (input === 'show available map backups' || input === 'אילו גיבויים יש למפה של jessica')
    return { operation: 'rooms', detail: 'backups' };
  if (input === 'what cleaning schedules are already on the robot' || input === 'אילו תזמוני ניקוי שמורים אצל jessica')
    return { operation: 'status', detail: 'schedules' };
  if (/^(?:מה (?:הסטטוס|המצב) של jessica|מה מצב(?:ה של)? jessica|כמה סוללה (?:יש|נשארה) לjessica)$/u.test(input) ||
      /^(?:(?:what is |what's )?jessica(?:['’]s)? status|how much battery is left)$/u.test(input)) return { operation: 'status' };
  if (/^(?:(?:which|what) rooms can jessica clean|(?:אילו|איזה) חדרים jessica יכולה לנקות|רשימת החדרים של jessica)$/u.test(input)) return { operation: 'rooms' };
  if (/^(?:what can jessica do|מה jessica (?:יכולה לעשות|יודעת לעשות))$/u.test(input)) return { operation: 'capabilities' };
  if (/^(?:how much life is left on the (?:filter|main brush|side brush)|show brush and sensor life|is the (?:clean[- ]water tank|dust bag) installed)$/u.test(input) ||
      /^(?:(?:show )?jessica maintenance|מצב התחזוקה של jessica|מה מצב (?:המסנן|הפילטר|המברשות|שקית האבק|מכל המים) של jessica)$/u.test(input)) return { operation: 'maintenance' };
  if (/^(?:how much (?:has jessica cleaned|did jessica clean) today|כמה (?:שטח |זמן )?jessica ניקתה היום)$/u.test(input))
    return { operation: 'statistics', window: 'today' };
  if (/^(?:(?:show )?recent cleaning history(?: and lifetime totals)?|היסטוריית הניקוי של jessica(?: וסך הכול)?)$/u.test(input))
    return { operation: 'statistics', window: 'recent' };
  if (/^(?:(?:show )?(?:jessica )?(?:lifetime (?:cleaning )?totals|cleaning statistics)|סטטיסטיקות (?:הניקוי )?של jessica)$/u.test(input)) return { operation: 'statistics' };
  return null;
}

// The original message must be fully consumed. A missing or ambiguous token never
// downgrades an override to an ordinary clean.
const prefix = /^(?:(?:jessica|ג['׳]?סיקה)[, ]+)?(?:(?:please|בבקשה) )?(clean|vacuum and mop|mop after vacuum|vacuum|mop|נקה|נקי|תנקי|תנקה|שאבי|תשאבי|שטפי|תשטפי) (?:the |את )?(.+)$/iu;
const sendJessica = /^(?:בבקשה )?שלחי? את ג['׳]?סיקה (.+)$/u;
const commandText = (text: string) => text.trim().toLowerCase().replace(/\s+/gu,' ').replace(/[.!]$/u,'');
function cleaningCommand(text: string) {
  const input = commandText(text);
  const send = sendJessica.exec(input);
  if (!send) return prefix.exec(input);
  const clean = /^ל(נקות|שאוב|שטוף) (.+)$/u.exec(send[1]!);
  if (clean) return prefix.exec((clean[1] === 'שאוב' ? 'שאבי ' : clean[1] === 'שטוף' ? 'שטפי ' : 'נקי ') + clean[2]);
  const destination = /^ל(.+) ל(שטיפה בלבד|שאיבה בלבד|שאיבה ושטיפה|שטיפה אחרי שאיבה)$/u.exec(send[1]!);
  return destination ? prefix.exec(`נקי ${destination[1]} עם ${destination[2]}`) : null;
}
export function cleaningControl(text: string) {
  if (!/(?:\bjessica\b|\bcleaning\b|\breturn to (?:the )?dock\b|ג['׳]?סיקה|הניקוי|לנקות|לעמדת ה?טעינה)/iu.test(text)) return null;
  const input = text.trim().toLowerCase().replace(/\s+/gu,' ').replace(/[.!]$/u,'')
    .replace(/^(?:jessica|ג['׳]?סיקה)[, ]+/u,'').replace(/^(?:please|בבקשה) /u,'');
  if (/^(?:pause(?: (?:the )?cleaning| jessica)?|(?:השהה|השהי|תשהי|תשהה|הפסקה זמנית)(?: את (?:הניקוי|ג['׳]?סיקה))?)$/u.test(input)) return 'pause';
  if (/^(?:resume|(?:resume|continue) (?:the (?:same )?)?cleaning|(?:המשך|המשיכי|תמשיכי|תמשיך)(?: את הניקוי| לנקות)?)$/u.test(input)) return 'resume';
  if (/^(?:stop(?: (?:the )?cleaning| jessica)?|(?:עצור|עצרי|תעצור|תעצרי)(?: את (?:הניקוי|ג['׳]?סיקה))?)$/u.test(input)) return 'stop';
  if (/^(?:(?:(?:terminate|stop|end)(?: (?:the )?cleaning)? and )?(?:dock|return to (?:the )?(?:dock|base))|send jessica (?:back )?to (?:the )?(?:dock|base))$/u.test(input)) return 'dock';
  const end = /^(?:סיימי|סיים|עצרי|עצור|תעצור|תעצרי|תסיימי)(?: את (?:הניקוי|ג['׳]?סיקה))? ו/u.exec(input);
  const destination = end ? input.slice(end[0].length) : input;
  if (/^(?:חזרי|חזור|תחזרי|תחזור|(?:החזר|תחזיר|שלח) את ג['׳]?סיקה|(?:החזר|תחזיר) אותה) ל(?:עמדה|בסיס|עמדת ה?טעינה)$/u.test(destination)) return 'dock';
  return null;
}
function stationCommand(text: string) {
  const input = commandText(text).replace(/^(?:jessica|ג['׳]?סיקה)[, ]+/u,'').replace(/^(?:please|בבקשה) /u,'');
  if (/^(?:empty (?:the )?dust ?bin|(?:רוקן|רוקני|תרוקן|תרוקני) (?:את )?מיכל האבק)$/u.test(input)) return 'empty_dust';
  if (/^(?:wash (?:the )?mop pads|(?:שטוף|שטפי|תשטוף|תשטפי) (?:את )?המטליות)$/u.test(input)) return 'wash_pads';
  if (/^(?:dry (?:the )?mop pads|(?:ייבש|ייבשי|תייבש|תייבשי) (?:את )?המטליות)$/u.test(input)) return 'start_drying';
  if (/^(?:stop drying|(?:עצור|עצרי|תעצור|תעצרי|הפסק|הפסיקי) (?:את )?הייבוש)$/u.test(input)) return 'stop_drying';
  if (/^(?:clean (?:the )?station tray|(?:נקה|נקי|תנקה|תנקי) (?:את )?מגש התחנה)$/u.test(input)) return 'clean_tray';
  return null;
}
export function isJessicaRoomActionRequest(text: string): boolean { return !!stationCommand(text) || !!cleaningControl(text) || !!cleaningCommand(text); }
const modes = new Map<string, NonNullable<RoomProfile['mode']>>([
  ...['vacuum', 'vacuum only', 'ללא שטיפה', 'שאיבה', 'שאיבה בלבד', 'שאבי', 'תשאבי'].map(v => [v, 'sweeping'] as const),
  ...['mop', 'mop only', 'ללא שאיבה', 'שטיפה', 'שטיפה בלבד', 'שטפי', 'תשטפי'].map(v => [v, 'mopping'] as const),
  ['vacuum and mop','sweeping_and_mopping'], ['שאיבה ושטיפה','sweeping_and_mopping'],
  ['mop after vacuum','mopping_after_sweeping'], ['שטיפה אחרי שאיבה','mopping_after_sweeping'],
]);
const suction = new Map<string, NonNullable<RoomProfile['suction']>>([
  ['quiet','quiet'], ['שקט','quiet'], ['שקטה','quiet'], ['קלה','quiet'], ['חלשה','quiet'],
  ['standard','standard'], ['רגילה','standard'], ['בינונית','standard'],
  ['strong','strong'], ['חזקה','strong'], ['intense','strong'], ['turbo','turbo'], ['טורבו','turbo'], ['max','turbo'], ['מקסימלית','turbo'],
]);
function preference(part: string): Partial<Preferences> | undefined {
  const mode = modes.get(part);
  const fan = /^(?:(?:suction|עוצמת שאיבה|שאיבה) )?(\S+)(?: suction)?$/u.exec(part);
  const level = fan && suction.get(fan[1]!);
  const wet = /^(?:wetness|רטיבות|רמת רטיבות) (\d+)$/u.exec(part);
  const times = /^(?!\d+$)(?:repeat |repeats )?([1-3])(?:x| times| פעמים)?$/u.exec(part);
  const wash = /^(?:wash (?:mops )?every |שטיפת מטליות כל )(\d+) (m²|m2|מ"ר|מ״ר|minutes|דקות)$/u.exec(part);
  const route = /^(quick|standard)(?: route)?$|^(?:מסלול )?(מהיר|רגיל)$/u.exec(part);
  const roomRoute = /^(standard|intensive|deep) room route$|^(intensive|deep) route$|^מסלול (?:חדר )?(אינטנסיבי|עמוק)$|^מסלול חדר (רגיל)$/u.exec(part);
  const mopping = /^(intensive|deep) (?:room )?mopping$|^שטיפה (אינטנסיבית|עמוקה)$/u.exec(part);
  if (mode) return { mode };
  else if (wet) return { wetness: Number(wet[1]) };
  else if (times || ['twice','פעמיים','once','פעם אחת','three times','שלוש פעמים'].includes(part))
    return { repeats: times ? Number(times[1]) : ['twice','פעמיים'].includes(part) ? 2 : ['once','פעם אחת'].includes(part) ? 1 : 3 };
  else if (level && part !== 'standard') return { suction: level };
  else if (route && part !== 'standard') return { route: route[1] === 'quick' || route[2] === 'מהיר' ? 'quick' : 'standard' };
  else if (roomRoute || mopping) {
    const value = (roomRoute ?? mopping)!.slice(1).find(Boolean);
    return { roomRoute: value === 'standard' || value === 'רגיל' ? 'standard' :
      value === 'deep' || value === 'עמוק' || value === 'עמוקה' ? 'deep' : 'intensive', ...mopping && { mode:'mopping' } };
  }
  else if (['cleangenius routine cleaning','cleangenius בניקוי רגיל','cleangenius רגיל'].includes(part)) return { cleangenius:'routine_cleaning' };
  else if (['cleangenius deep cleaning','cleangenius בניקוי עמוק','cleangenius עמוק'].includes(part)) return { cleangenius:'deep_cleaning' };
  else if (['cleangenius off','cleangenius כבוי','ללא cleangenius'].includes(part)) return { cleangenius:'off' };
  else if (['maximum suction mode','max suction mode','מצב שאיבה מקסימלית','מצב שאיבה מרבית'].includes(part)) return { maxSuction:true };
  else if (['maximum suction mode off','מצב שאיבה מקסימלית כבוי'].includes(part)) return { maxSuction:false };
  else if (['collision avoidance','מניעת התנגשויות','הימנעות מהתנגשויות'].includes(part)) return { collisionAvoidance:true };
  else if (['obstacle avoidance','הימנעות ממכשולים'].includes(part)) return { obstacleAvoidance:true };
  else if (['mopextend','הארכת מטלית'].includes(part)) return { mopExtend:true };
  else if (['mopextend off','הארכת מטלית כבויה'].includes(part)) return { mopExtend:false };
  else if (['gap extension','שטיפת מרווחים'].includes(part)) return { gapExtension:true };
  else if (['gap extension off','שטיפת מרווחים כבויה'].includes(part)) return { gapExtension:false };
  else if (['mopping under furniture','שטיפה מתחת לרהיטים'].includes(part)) return { underFurniture:true };
  else if (['mopping under furniture off','שטיפה מתחת לרהיטים כבויה'].includes(part)) return { underFurniture:false };
  else if (['standard mop extension frequency','תדירות הארכת מטלית רגילה'].includes(part)) return { extensionFrequency:'standard' };
  else if (['intelligent mop extension frequency','תדירות הארכת מטלית חכמה'].includes(part)) return { extensionFrequency:'intelligent' };
  else if (['high mop extension frequency','תדירות הארכת מטלית גבוהה'].includes(part)) return { extensionFrequency:'high' };
  else if (['carpets first','קדימות לשטיחים'].includes(part)) return { carpetsFirst:true };
  else if (['carpets first off','קדימות לשטיחים כבויה'].includes(part)) return { carpetsFirst:false };
  else if (['carpet boost','הגברת שאיבה בשטיחים'].includes(part)) return { carpetBoost:true };
  else if (['carpet boost off','הגברת שאיבה בשטיחים כבויה'].includes(part)) return { carpetBoost:false };
  else if (['intensive carpet cleaning','ניקוי שטיחים אינטנסיבי'].includes(part)) return { intensiveCarpet:true };
  else if (['intensive carpet cleaning off','ניקוי שטיחים אינטנסיבי כבוי'].includes(part)) return { intensiveCarpet:false };
  else if (['water-saving mop washing','water saving mop washing','שטיפת מטליות חסכונית במים'].includes(part)) return { washLevel:'water_saving' };
  else if (['daily mop washing','שטיפת מטליות יומיומית'].includes(part)) return { washLevel:'daily' };
  else if (['deep mop washing','שטיפת מטליות עמוקה'].includes(part)) return { washLevel:'deep' };
  else if (wash) return { wash: /minutes|דקות/u.test(wash[2]!) ? { by: 'time', minutes: Number(wash[1]) } : { by: 'area', area: Number(wash[1]) } };
  else if (['wash by area','wash mops by area','שטיפת מטליות לפי שטח'].includes(part)) return { wash: { by: 'area' } };
  else if (['wash by time','wash mops by time','שטיפת מטליות לפי זמן'].includes(part)) return { wash: { by: 'time' } };
  else if (['wash by room','wash mops by room','שטיפת מטליות לפי חדר'].includes(part)) return { wash: { by: 'room' } };
  return undefined;
}
// Only a named option can begin a setting without a delimiter. Preserve
// compound modes and keep an unlabelled adjective or number ambiguous.
function namedSetting(input: string) {
  const joined = input.startsWith('ו') ? input.slice(1) : input;
  const text = joined.startsWith('ב') ? joined.slice(1) : joined;
  return ['מסלול','שאיבה','עוצמת שאיבה','רטיבות','רמת רטיבות','שטיפה','ללא','שטיפת מטליות',
    'מצב שאיבה','מניעת התנגשויות','הימנעות מהתנגשויות','הימנעות ממכשולים',
    'cleangenius','mopextend','הארכת מטלית','תדירות הארכת מטלית','שטיפת מרווחים','קדימות לשטיחים','הגברת שאיבה בשטיחים','ניקוי שטיחים אינטנסיבי']
    .some(key => text === key || text.startsWith(key + ' ') || text.startsWith(key + ',')) ? text : undefined;
}
function parsePreferences(input: string): Partial<Preferences> {
  const values: Partial<Preferences> = {};
  for (let group of input.split(/\s*,\s*|\s+plus\s+/u)) {
    group = namedSetting(group) ?? group;
    do {
      let add = preference(group), next: string | undefined;
      for (let at = group.lastIndexOf(' '); !add && at > 0; at = group.lastIndexOf(' ', at - 1)) {
        next = namedSetting(group.slice(at + 1));
        if (next) add = preference(group.slice(0, at));
      }
      if (!add) return deny(/^(?:עוצמת )?שאיבה /u.test(group) ? 'SUCTION_UNCLEAR' : 'SETTING_UNCLEAR', 'input', 'Setting needs clarification');
      if (Object.keys(add).some(k => Object.hasOwn(values, k))) deny('SETTING_UNCLEAR', 'input', 'Duplicate setting');
      Object.assign(values, add);
      group = next ?? '';
    } while (group);
  }
  return values;
}
const roomSeparator = /\s*,\s*(?:and )?|\s+and\s+|\s+ו(?:את )?/u;
const withoutArticle = (item: string) => item.replace(/^(?:the |את )/u,'');
export function resolveJessicaRoomAction(registry: Registry, text: string) {
  const match = cleaningCommand(text);
  if (!match) return fail('jessica_action_request_unsupported');
  return cleaningSelection(registry, match[2]!, modes.get(match[1]!));
}
function cleaningSelection(registry: Registry, input: string, verb?: RoomProfile['mode']) {
  const save = /(?:,? (?:and save settings|and save as default|ושמור כברירת מחדל|ושמרי כברירת מחדל))$/u;
  const lifetime = save.test(input) ? 'persistent' : 'temporary';
  const body = input.replace(save,'');
  let [selection, ...options] = body.split(/ with | עם /u);
  if (!options.length && !body.includes(':')) {
    for (let at = body.indexOf(' '); at > 0; at = body.indexOf(' ', at + 1)) {
      const settings = namedSetting(body.slice(at + 1));
      if (!settings) continue;
      selection = body.slice(0, at);
      options.push(settings);
      break;
    }
  }
  if (options.length && selection?.endsWith(',')) selection = selection.slice(0, -1).trimEnd();
  if (!selection || options.length > 1) return deny('CLEANING_UNCLEAR', 'input', 'Ambiguous cleaning request');
  // A count after a room-specific colon belongs to that room.
  const count = selection.includes(':') ? null : / (twice|once|three times|פעמיים|שלוש פעמים|פעם אחת)$/u.exec(selection);
  const targets = count ? selection.slice(0, count.index) : selection;
  if (count) options[0] = [count[1], ...options].join(', ');
  const prefs: Preferences = { lifetime, ...(options.length ? parsePreferences(options[0]!) : {}) };
  if (verb && prefs.mode) deny('SETTING_UNCLEAR', 'input', 'Duplicate mode');
  if (verb) prefs.mode = verb;
  const home = /^(?:home|whole (?:home|house)|entire (?:home|house)|כל הבית|הבית)$/u.test(targets);
  const then = /(?:,?\s+)(?:(?:and )?then|ואז|ואחר כך)\s+/u;
  const ordered = then.test(targets);
  if (ordered) prefs.ordered = true;
  const pieces = home ? [] : targets.split(ordered ? then : roomSeparator)
    .map(item => withoutArticle(item).split(/\s*:\s*/u));
  if (pieces.some(p => p.length > 2 || !p[0] || p[1] === '')) deny('CLEANING_UNCLEAR', 'input', 'Invalid room selection');
  const rooms = home ? [] : resolveRooms(registry, pieces.map(p => p[0]!));
  if (!reviewedRooms(registry, rooms)) deny('ROOM_DISABLED', 'resolution', 'Room not reviewed');
  for (const [i, piece] of pieces.entries()) if (piece[1]) {
    const settings = parsePreferences(piece[1]);
    if (settings.route || settings.wash || settings.washLevel || settings.cleangenius || settings.extensionFrequency || switchKeys.some(key => settings[key] !== undefined))
      deny('SETTING_UNSUPPORTED', 'input', 'Invalid profile scope');
    (prefs.profiles ??= []).push({ room: rooms[i]!.slug, settings });
  }
  if (smartConflict(prefs)) deny('SETTING_UNCLEAR','input','CleanGenius controls its own cleaning profile');
  const hasSettings = Object.keys(prefs).length > 1;
  if (!hasSettings && lifetime === 'persistent') deny('SETTING_UNCLEAR', 'input', 'Missing setting');
  return cleaningAction(rooms, home, hasSettings ? prefs : undefined);
}
function cleaningAction(rooms: ReturnType<typeof resolveRooms>, home: boolean, preferences?: Preferences) {
  const request = parseExecuteRequest({ operation: 'clean', target: home ? { kind: 'home' } :
    { kind: 'rooms', rooms: rooms.map(room => room.slug) }, ...(preferences ? { preferences } : {}) }) as Extract<ExecuteRequest,{operation:'clean'}>;
  const target = home ? 'home' : rooms.map(room => room.slug).join('.');
  return { request, rooms, target: preferences || rooms.length > 1 ? createHash('sha256').update(JSON.stringify(request)).digest('hex') : target };
}
function resolveAction(registry: Registry, text: string) {
  const action = stationCommand(text);
  if (action) return {request:{operation:'station',target:{kind:'station',action}} as const, rooms:[], target:action};
  const control = cleaningControl(text);
  return control ? { request: { operation: control } as const, rooms: [], target: 'current-cleaning' }
    : resolveJessicaRoomAction(registry, text);
}
export type JessicaAction = ReturnType<typeof resolveAction>;

// A partial v6 report describes meaning only. Closed fields and complete
// source coverage keep target, constraints and unresolved text distinguishable.
export const JessicaMeaningSchema = object({
  operation: nullable(Type.Enum(['clean','pause','dock','status','rooms','capabilities','maintenance','statistics'], { type: 'string' })),
  data: object({
    decision: Type.Enum(['request','read','clarify_room','unsupported','no_action'], { type: 'string' }),
    parts: Type.Array(object({ role: Type.Enum(['directive','room','constraint','unresolved','join'], { type: 'string' }), text: TextSchema }),
      { minItems: 1, maxItems: 32 }),
  }),
});
export type JessicaMeaning = Type.Static<typeof JessicaMeaningSchema>;

// The semantic decision can resolve the action word inside an affirmative
// send directive. The host independently bounds the entire object of that
// directive. A model-chosen span cannot consume a modifier or part of a room.
function directedAction(registry: Registry, text: string) {
  // Never reinterpret a recognized verb whose arguments failed validation.
  if (cleaningCommand(text)) return null;
  const clause = sendJessica.exec(commandText(text))?.[1];
  const boundary = clause?.indexOf(' ') ?? -1;
  if (!clause?.startsWith('ל') || boundary < 2) return null;
  // Check the original word before alias normalization could fold separators.
  const term = clause.slice(1, boundary);
  if ([...term].some(letter => letter < 'א' || letter > 'ת') ||
      registry.aliasOwners[term] || modes.has(term) || suction.has(term)) return null;
  return cleaningSelection(registry, clause.slice(boundary + 1));
}

/** Consume the bound interpretation once. The child has no action tool.
 * Only quoted room references can become targets. All device identifiers,
 * scope decisions and permission checks stay with the ordinary executor. */
function resolveJessicaMeaning(result: AnyDomainResult, witness: Result, source: CurrentRequestProjection,
  registry: Registry, now: Date): JessicaAction | AnyDomainResult {
  if (result.executionMode !== 'agentic' || result.outcome.status !== 'partial' || result.facts.verified !== false ||
      result.effects.status !== 'none' || result.evidence.gaps.length || result.content?.state !== 'unavailable')
    fail('jessica_interpretation_unverified');
  const { operation, data } = decode(JessicaMeaningSchema, { operation: result.operation, data: result.facts.data }, 'jessica_meaning_invalid');
  const { decision, parts } = data;
  const read = validateResult(witness, null, now);
  const { current, conversation } = source.context;
  const finish = (value: Result) => {
    const facts = validateResult(value, null, now);
    return validateDomainResultEnvelope({ ...result, operation: facts.operation,
      outcome: { disposition: facts.error ? 'failed' : 'handled', status: facts.status },
      facts: { data: facts.data, verified: facts.verified, verificationScope: facts.verified ? [facts.operation + '_read'] : [] },
      warnings: facts.warnings, failures: { domain: facts.error, handling: null },
      pendingContext: facts.pendingContext && { schemaVersion: 1, value: facts.pendingContext, expiresAt: facts.pendingContext.expiresAt,
        binding: { requesterId: conversation.requesterId, conversationId: conversation.conversationRef } } });
  };
  const reject = (code: string) => finish({ schemaVersion: '1', domain: 'jessica-vacuum', operation,
    status: 'failure', verified: false, data: null, warnings: [], pendingContext: null,
    error: { code, stage: 'resolution', message: 'No device command issued', sideEffects: 'none', retryable: false, retryMode: 'none' } });
  let rest = current.text;
  for (const part of parts) {
    if (!rest.startsWith(part.text)) rest = rest.trimStart();
    if (!part.text.trim() || !rest.startsWith(part.text)) return reject('JESSICA_INTERPRETATION_UNAVAILABLE');
    rest = rest.slice(part.text.length);
  }
  if (rest.trim() || !read.verified || read.status !== 'success' || read.warnings.length)
    return reject('JESSICA_INTERPRETATION_UNAVAILABLE');
  if (decision === 'read' && operation === read.operation) return finish(read);
  if (decision === 'no_action') return reject('NO_ACTION_REQUESTED');
  if (decision === 'unsupported') return reject('CAPABILITY_UNSUPPORTED');
  const constrained = parts.some(p => p.role === 'constraint');
  const references = parts.filter(p => p.role === 'room').map(p => p.text);
  const unresolved = parts.filter(p => p.role === 'unresolved');
  if (conversation.kind !== 'direct' || parts.filter(p => p.role === 'directive').length !== 1)
    return reject('JESSICA_INTERPRETATION_UNAVAILABLE');
  if (decision === 'request' && parts.some(p => p.role !== 'constraint' && /\p{Number}/u.test(p.text)))
    return reject('JESSICA_INTERPRETATION_UNAVAILABLE');
  if (operation === 'dock' || operation === 'pause') return reject('ACTION_SCOPE_UNCONFIRMED');
  const inventory = read.data;
  if (operation !== 'clean' || read.operation !== 'rooms' || !inventory || !('kind' in inventory) ||
      inventory.kind !== 'rooms' || inventory.mapFingerprint !== registry.mapFingerprint)
    return reject('JESSICA_INTERPRETATION_UNAVAILABLE');
  const enabled = inventory.rooms.filter(r => r.enabled && registry.rooms.some(known => known.enabled &&
    known.slug === r.slug && known.label === r.label && known.segmentId === r.segmentId));
  // Only the host can distinguish a missing target or imprecise setting from
  // an unsupported constraint. A restatement never authorizes a short answer.
  const parsed = constrained && cleaningCommand(current.text) ? selectAction(registry, current.text) : null;
  const issue = parsed && 'rejection' in parsed ? parsed.rejection.error!.code : null;
  const settings = references.length > 0 && (issue === 'SETTING_UNCLEAR' || issue === 'SUCTION_UNCLEAR');
  const missing = !references.length && !unresolved.length;
  const target = decision === 'clarify_room' && (missing || (unresolved.length > 0 &&
    (!constrained || issue === 'UNKNOWN_ROOM' || issue === 'AMBIGUOUS_ROOM')));
  if (target || settings) {
    const restate = settings ? 'settings' : constrained || missing ? 'target' : undefined;
    let candidates = enabled.map(({ slug: room, label }) => ({ room, label }));
    if (unresolved.length === 1) {
      try { resolveRooms(registry, [unresolved[0]!.text]); }
      catch (error) {
        if (!(error instanceof DomainError) || error.stage !== 'resolution') throw error;
        const choices = error.details.candidates;
        if (Array.isArray(choices)) candidates = candidates.filter(item => choices.some(c => isDeepStrictEqual(item,c)));
      }
    }
    if (!candidates.length) return reject('JESSICA_INTERPRETATION_UNAVAILABLE');
    const expiresAt = new Date(now.getTime() + 30 * 60_000).toISOString();
    const clarificationId = createHash('sha256').update(current.entryId!).digest('hex');
    return finish({ schemaVersion: '1', domain: 'jessica-vacuum', operation, status: 'clarification_required',
      verified: false, error: null, warnings: [], data: { question: renderRoomQuestion(candidates, restate), candidates,
        ...(restate ? { restate } : {}) },
      pendingContext: { version: '1', clarificationId, expiresAt } });
  }
  if (constrained && (decision !== 'request' || unresolved.length || !references.length))
    return reject('CONSTRAINT_UNSUPPORTED');
  if (decision !== 'request' || unresolved.length || !references.length ||
      parts.some((p,i) => p.role === 'join' && (parts[i-1]?.role !== 'room' || parts[i+1]?.role !== 'room' ||
        (' ' + p.text + ' ').split(roomSeparator).some(s => s.trim()))))
    return reject('JESSICA_INTERPRETATION_UNAVAILABLE');
  try {
    const action = directedAction(registry, current.text);
    if (constrained && !action?.request.preferences) return reject('CONSTRAINT_UNSUPPORTED');
    if (!action || !!action.request.preferences !== constrained || !isDeepStrictEqual(action.rooms,resolveRooms(registry,references)))
      return reject('ACTION_SCOPE_UNCONFIRMED');
    if (action.rooms.some(room => !enabled.some(item => item.slug === room.slug)))
      return reject('JESSICA_INTERPRETATION_UNAVAILABLE');
    return action;
  }
  catch (error) {
    if (!(error instanceof DomainError) || !['resolution','input'].includes(error.stage)) throw error;
    return reject(constrained ? 'CONSTRAINT_UNSUPPORTED' : 'JESSICA_INTERPRETATION_UNAVAILABLE');
  }
}

/** A recognized prefix alone cannot resolve a free-form request. A disabled
 * room or duplicate target is a definite domain constraint, not a syntax miss. */
export function selectJessicaMode(task: TaskEnvelope, config: unknown) {
  if (task.version === 1 && config !== undefined) {
    const read = jessicaCurrentRead(task.request);
    if (read) return { kind: 'read', read: read.operation } as const;
    if (isJessicaRoomActionRequest(task.request)) {
      const action = selectAction(loadRegistry(config), task.request);
      if (!('rejection' in action) || ['ROOM_DISABLED', 'DUPLICATE_ROOM', 'SETTING_UNSUPPORTED'].includes(action.rejection.error!.code))
        return { kind: 'action' } as const;
    }
  }
  return { kind: 'reasoning-required' } as const;
}

/** Same-invocation v2 covers only the no-effect interpretation decision.
 * A fresh delegated Run and any later v5 action require their own live guards. */
export function jessicaReasoningRequired(callId: string, subject: string, task: TaskEnvelope,
  assertCurrent: () => void, clock: () => Date) {
  const domain = 'jessica-vacuum';
  const continuation = task.version === 2 && task.pending !== null;
  const error = continuation
    ? { code: 'ACTION_SCOPE_UNCONFIRMED', message: 'Previous request could not be verified', retryable: false }
    : { code: 'JESSICA_INTERPRETATION_UNAVAILABLE', message: 'Domain Run unavailable before launch', retryable: false };
  const controller = createSourceAdmissionController({ invocation: { callId, domain, subject }, assertCurrent,
    now: () => clock().getTime(), assertDomainOutcome(outcome) {
      if (outcome.evidence.facts !== null || !(outcome.disposition === 'reasoning-required' ||
        outcome.disposition === 'failed' && isDeepStrictEqual(outcome.error, boundedCopy(error)))) fail('jessica_reasoning_disposition');
    } });
  const admission = controller.admit({ schemaVersion: NATIVE_READ_ADMISSION_VERSION, kind: 'benson.source-input',
    domain, scope: 'read', request: task.request });
  const outcome = controller.validateOutcome(admission, { schemaVersion: admission.schemaVersion, kind: 'benson.no-run',
    admission: { authorityKind: admission.authority.kind, callId, domain, subject }, disposition: 'reasoning-required',
    evidence: { ref: null, observedAt: null, freshness: 'unknown', facts: null }, effects: { status: 'none', refs: [] },
    reconciliation: { required: false, reason: null }, notification: null, error: null });
  if (outcome.schemaVersion !== 2) fail('jessica_reasoning_disposition');
  return { reasoning: outcome, unavailableBeforeLaunch() {
    const response = controlReadResponse({ ...outcome, disposition:'failed', error }, { controller, admission,
      renderOutcome: () => ({ schemaVersion: RESPONSE_CONTRACT_VERSION,
        message: continuation ? previousRequestUnavailable : interpretationUnavailable }) });
    return createNoRunDomainResult(response, { controller, admission, language:'he', normalizeFacts: () => ({
      domain, domainSchemaVersion:'1', operation:null, status:'failure', verified:false, verificationScope:[], data:null,
      warnings:[], error:{ code:error.code, sideEffects:'none' }, effects:[], uncertainty:[], pendingContext:null }) });
  } };
}

/** Only input and room resolution failures are eligible for a no-write reply.
 * No device adapter is constructed for these requests. */
function selectAction(registry: Registry, text: string) {
  try { return freeze(resolveAction(registry, text)); }
  catch (error) {
    if (!(error instanceof DomainError) || !['input', 'resolution'].includes(error.stage)) throw error;
    const rejection: Result = { schemaVersion:'1', domain:'jessica-vacuum', operation:'clean', status:'failure',
      verified:false, data:null, warnings:[], pendingContext:null, error:{ code:error.code, stage:error.stage,
        message:'Cleaning request could not be resolved', retryable:false, retryMode:'none', sideEffects:'none' } };
    return { rejection: freeze(rejection), candidates:error.details.candidates, rooms: [], target: 'unresolved' };
  }
}

export async function executeJessicaRoomTask(raw: unknown, deps: {
  source: (CurrentRequestEvidence & { readonly cutoff: ConversationCutoff }) | NativeCurrentInputEvidence;
  roster: FamilyRoutes; registryConfig: unknown; policyConfig: unknown;
  executor: ReturnType<typeof createJessicaExecutor> | ((action?: JessicaAction) => ReturnType<typeof createJessicaExecutor>);
  readInvocation?: { callId: string; read: ReadDependencies['read'] };
  /** A partial Completion is evidence for interpretation only. */
  interpretation?: { inputId: string; result: AnyDomainResult; witness?: Result };
  authority: InvocationAuthority;
  clock?: () => Date;
  /** Private result custody for the native Response owner; never serialized. */
  retainResult?: (assertCurrent: () => void) => void;
  /** Domain plugin/policy lifetime, independent of the normal Tool retirement. Required for ingress. */
  assertResultCurrent?: () => void;
}) {
  const clock = deps.clock ?? (() => new Date()), task = validateTaskEnvelope(raw);
  // A no-Run refusal can check the same input's prior effects without consuming pending context.
  if (task.version === 2 && (task.pending !== null || deps.interpretation)) {
    const refusal = deps.interpretation?.result;
    if (refusal?.executionMode !== 'deterministic' || refusal.outcome.status !== 'failure' || refusal.effects.status !== 'none')
      fail('jessica_action_pending_unsupported');
  }
  const context = createCurrentRequestContext(deps.source), projected = context.projectCurrentRequest({ signal: deps.authority.signal });
  if (projected.status !== 'available') fail('jessica_action_source_unavailable');
  if (task.request !== projected.context.current.text) fail('jessica_action_original_request_mismatch');
  const origin = freeze(structuredClone(decode(OperationOriginSchema,
    'origin' in deps.source ? deps.source.origin : { binding: projected.context.conversation, cutoff: deps.source.cutoff }, 'jessica_action_origin_invalid')));
  if (origin.binding.channel !== 'whatsapp' || origin.binding.kind !== 'direct' || origin.binding.threadId !== null ||
    operationInputId(origin) !== projected.context.current.entryId ||
    (!('cutoff' in origin) && (origin.textHash !== ingressTextHash(task.request) || typeof deps.assertResultCurrent !== 'function' ||
      !('origin' in deps.source) || typeof deps.source.assertRetainedCurrent !== 'function'))) fail('jessica_action_origin_invalid');
  const registry = loadRegistry(deps.registryConfig), policy = loadPolicy(deps.policyConfig);
  assertRosterPolicyAgreement(deps.roster, policy);
  const identity = resolveTrustedIdentity({ channel: origin.binding.channel, accountId: origin.binding.accountId,
    to: origin.binding.peerId, senderId: origin.binding.requesterId }, deps.roster);
  const readOperation = task.version === 1 ? jessicaCurrentRead(task.request) : null;
  const interpretation = deps.interpretation;
  if (interpretation && (readOperation || interpretation.inputId !== operationInputId(origin)))
    fail('jessica_action_original_request_mismatch');
  let access: 'read'|'control' = readOperation || interpretation ? 'read' : 'control';
  const checkRequester = () => {
    const resolved = resolveTrustedIdentity({ channel: origin.binding.channel, accountId: origin.binding.accountId,
      to: origin.binding.peerId, senderId: origin.binding.requesterId }, deps.roster);
    if (!isDeepStrictEqual(resolved, identity)) fail('jessica_action_requester_changed');
    authorize(policy, resolved, access);
  };
  const current = () => {
    deps.authority.signal.throwIfAborted(); assertInvocationCurrent(deps.authority);
    if (!('cutoff' in origin)) {
      if (!deps.assertResultCurrent) fail('jessica_action_result_custody_unavailable');
      assertion(deps.assertResultCurrent(), 'jessica_action_policy_async');
    }
    if (context.revalidateProjection(projected, { signal: deps.authority.signal }).status !== 'available' ||
      !isDeepStrictEqual(sourceOrigin(deps.source), origin) || !isDeepStrictEqual(deps.source.binding, origin.binding)) fail('jessica_action_source_changed');
    checkRequester();
  };
  const retained = () => {
    if (!('origin' in deps.source)) return current();
    assertion(deps.source.assertRetainedCurrent(), 'jessica_action_retained_source_async');
    if (!deps.assertResultCurrent) fail('jessica_action_result_custody_unavailable');
    assertion(deps.assertResultCurrent(), 'jessica_action_retained_policy_async');
    if (!isDeepStrictEqual(sourceOrigin(deps.source), origin) || deps.source.request !== task.request)
      fail('jessica_action_source_changed');
    checkRequester();
  };
  if (readOperation) {
    if (!deps.readInvocation) fail('jessica_read_invocation_required');
    const result = await executeRead(deps.readInvocation.callId, readOperation, { identity, clock,
      read: deps.readInvocation.read, authority: { signal: deps.authority.signal, assertCurrent: current } });
    deps.retainResult?.(retained);
    return result;
  }
  let previous: { result: Result; correlation: OperationCorrelation } | null = null;
  let selected: JessicaAction | ReturnType<typeof selectAction>;
  if (interpretation || stationCommand(task.request)) {
    current();
    const owner = typeof deps.executor === 'function' ? deps.executor() : deps.executor;
    previous = await owner.previousAction({ identity, origin, requestEpoch: operationInputId(origin),
      authority: { signal: deps.authority.signal, assertCurrent: current } });
    current();
  }
  if (previous) {
    const { plan } = previous.correlation;
    if (plan.operation === 'station') {
      if (interpretation || !plan.stationAction || stationCommand(task.request) !== plan.stationAction) fail('jessica_action_replay_scope');
      selected = resolveAction(registry,task.request);
    } else {
      if (plan.operation !== 'clean' || plan.targetKind !== 'rooms' || plan.settings)
        fail('jessica_action_replay_scope');
      selected = cleaningAction(resolveRooms(registry, plan.rooms.map(room => room.slug)), false, plan.profile?.preferences);
    }
  } else if (interpretation) {
    const meaning = interpretation.result.outcome.status === 'partial'
      ? resolveJessicaMeaning(interpretation.result, interpretation.witness ?? fail('jessica_interpretation_unverified'), projected, registry, clock())
      : interpretation.result;
    if (!('request' in meaning)) {
      deps.retainResult?.(retained);
      return meaning;
    }
    selected = meaning;
  } else {
    selected = selectAction(registry, task.request);
  }
  if (interpretation) {
    access = 'control';
    current();
  }
  const { rooms, target } = selected;
  const request = 'request' in selected ? selected.request : null;
  const station = request?.operation === 'station' ? request.target.action : null;
  const control = request && !('target' in request) ? request.operation : null;
  // Resolve display names before dispatch. A verified start must be renderable.
  const labels = rooms.length ? startRoomLabels(rooms) : undefined;
  const action = { operation: request?.operation ?? 'clean', target };
  let expected: NativeActionOutcome | undefined;
  let assertEvidence: (facts: unknown) => void;
  const controller = createSourceAdmissionController({ nativeAction: { requestId: operationInputId(origin),
    domain: 'jessica-vacuum', subject: identity.senderId, request: task.request, action }, now: () => clock().getTime(),
    assertCurrent: current, assertDomainOutcome(outcome) {
      current();
      if (!expected || !isDeepStrictEqual(outcome, boundedCopy(expected))) fail('jessica_action_outcome_mismatch');
      // The outcome above includes the exact outward projection. Recheck the
      // original receipt against its witness, including on a legacy replay.
      assertion(assertEvidence(result), 'jessica_action_witness_async');
    } });
  const admission = controller.admit({ schemaVersion: 5, kind: 'benson.source-input', domain: 'jessica-vacuum', scope: 'action', request: task.request, action });
  const authority = { signal: deps.authority.signal, assertCurrent: () => controller.assertCurrent(admission) };
  let result: Result, correlation: OperationCorrelation | null = null;
  let choices: typeof labels, mapRead: Result | undefined;
  if (previous) {
    result = previous.result;
    correlation = previous.correlation;
    const retainedFacts = boundedCopy(result);
    assertEvidence = facts => {
      if (!isDeepStrictEqual(boundedCopy(facts), retainedFacts)) fail('jessica_action_outcome_mismatch');
    };
  } else if ('rejection' in selected) {
    result = selected.rejection;
    // Display only. A new complete request must re-resolve every target.
    if (deps.readInvocation && ['UNKNOWN_ROOM','AMBIGUOUS_ROOM'].includes(result.error!.code)) {
      mapRead = validateResult(await deps.readInvocation.read({operation:'rooms'}, identity, authority), null, clock());
      current();
      const data = mapRead.data, candidates = selected.candidates;
      if (mapRead.status === 'success' && mapRead.verified && !mapRead.warnings.length &&
          data && 'kind' in data && data.kind === 'rooms' && data.mapFingerprint === registry.mapFingerprint) {
        choices = data.rooms.filter(({enabled,slug,label,segmentId}) => enabled &&
          registry.rooms.some(room => room.enabled && room.slug === slug && room.label === label && room.segmentId === segmentId) &&
          (!Array.isArray(candidates) || candidates.some(item => isDeepStrictEqual(item,{room:slug,label}))))
          .map(({slug,label,segmentId}) => ({slug,label,segmentId}));
      }
    }
    assertEvidence = facts => {
      if (mapRead) validateResult(mapRead, null, clock());
      if (!isDeepStrictEqual(boundedCopy(facts), boundedCopy(selected.rejection))) fail('jessica_action_outcome_mismatch');
    };
  } else {
    const executor = typeof deps.executor === 'function' ? deps.executor(selected) : deps.executor;
    const witness = await executor.executeWithCompletion(selected.request, { identity, requestEpoch: operationInputId(origin), origin, authority });
    result = witness.result;
    assertEvidence = facts => witness.assertCompletion(selected.request, facts);
    current(); assertEvidence(result);
    if (result.data && 'operationId' in result.data && !('kind' in result.data))
      correlation = await executor.state.correlation(result.data.operationId);
  }
  const data = result.data && 'operationId' in result.data && !('kind' in result.data) ? result.data : null;
  current();
  if (result.status === 'success' && (!request || !correlation || !isDeepStrictEqual(correlation.origin, origin) ||
    correlation.owner.requesterId !== identity.senderId || correlation.plan.operation !== request.operation ||
    ('target' in request ? correlation.plan.targetKind !== request.target?.kind || correlation.plan.settings !== null ||
    (request.operation === 'station' ? correlation.plan.stationAction !== station : !isDeepStrictEqual(correlation.plan.profile?.preferences, 'preferences' in request ? request.preferences : undefined)) ||
    !isDeepStrictEqual(correlation.plan.rooms, rooms.map(({ slug, segmentId }) => ({ slug, segmentId }))) : !correlation.plan.controlOf))) fail('jessica_action_correlation_missing');
  // Validate history at its recorded time without upgrading cached evidence.
  const dispatchOnly = result.status === 'success' && result.operation === 'clean' && data?.rooms.length &&
    correlation?.plan.roomTaskSignal && !data.observation?.deviceTask;
  const observedAt = (previous || dispatchOnly) && data?.observation?.observedAt;
  let facts = validateResult(result, correlation?.plan ?? null, observedAt ? new Date(observedAt) : clock());
  const outcome = station === 'stop_drying' ? 'stopped' : control === 'pause' ? 'paused' : control === 'stop' ? 'stopped' : control === 'dock' ? 'docked' : 'started';
  if (facts.operation !== action.operation || facts.pendingContext !== null || facts.status === 'clarification_required' ||
    (data && (!control && !isDeepStrictEqual(data.rooms, rooms.map(room => room.slug)) || Object.keys(data.appliedSettings).length)) ||
    (facts.status === 'success' && data?.outcome !== outcome)) fail('jessica_action_result_scope');
  if (dispatchOnly) {
    facts = validateResult({...facts,status:'failure',verified:false,data:{...data,outcome:'accepted'},
      error:{code:'STATE_UNVERIFIED',stage:'verification',retryable:false,retryMode:'reconcile',sideEffects:'observed',
        message:'Room dispatch recorded without a direct device task observation'}});
  }
  const possible = facts.error?.sideEffects === 'possible', known = facts.status === 'success' || facts.error?.sideEffects === 'observed';
  const effectStatus = possible ? 'possible' : known ? 'known' : 'none';
  const unsettled = possible || facts.error?.sideEffects === 'observed' || facts.error?.retryMode === 'reconcile';
  const reason = station ? 'JESSICA_STATION_NOT_SETTLED' : control ? 'JESSICA_CONTROL_NOT_SETTLED' : 'JESSICA_START_NOT_SETTLED';
  const reconciliation = { required: unsettled, reason: unsettled ? reason : null };
  const details = effectStatus === 'none' ? [] : [{ kind: 'jessica-dispatch', requestId: admission.requestId, ...(data ? { operationId: data.operationId } : {}),
    verified: facts.status === 'success', ...dispatchOnly ? {} : {scope: station ?? control ?? 'cleaning_start_only'} }];
  expected = freeze({ schemaVersion: 5, kind: 'benson.no-run',
    admission: { authorityKind: 'native-action', requestId: admission.requestId, domain: admission.domain, subject: admission.authority.subject, action },
    disposition: facts.status === 'success' ? 'handled' : possible || reconciliation.required ? 'unresolved' : 'failed',
    evidence: { ref: data?.operationId ?? admission.requestId, observedAt: previous ? clock().toISOString() : data?.observation?.observedAt ??
      (choices?.length && mapRead?.data && 'observedAt' in mapRead.data ? mapRead.data.observedAt : null),
      freshness: facts.status === 'success' || choices?.length ? 'fresh' : 'unknown', facts },
    effects: { status: effectStatus, refs: effectStatus === 'none' ? [] : [data?.operationId ?? admission.requestId], details },
    reconciliation, notification: null,
    error: facts.error ? { code: facts.error.code, message: facts.error.message, retryable: false } : null });
  // Both render passes need the verified changes. Keep the executor witness untouched.
  const profile = correlation?.plan.profile;
  const changes = facts.status === 'success' && profile?.preferences.lifetime === 'temporary'
    ? changedFields(profile) : [];
  const display = changes.length && data ? { ...facts, data: { ...data,
    profileChanges: changes.map(({ key, segment, value }) => ({ key, segment, value, status: 'verified' as const })) } } : facts;
  const roomLabels = facts.status === 'success' ? labels : choices?.length ? choices : undefined;
  const response = controlActionResponse(expected, { controller, admission,
    renderOutcome: () => ({ schemaVersion: 2, message: renderJessicaStartText(display, roomLabels) }) });
  const domainResult = createNoRunDomainResult(response, { controller, admission, language: 'he', normalizeFacts: () => ({
    status: facts.status, domain: facts.domain, domainSchemaVersion: facts.schemaVersion, operation: facts.operation,
    verified: facts.verified, verificationScope: facts.status === 'success' ? station || control ? [outcome] : rooms.length ? ['room_cleaning_start'] : ['home_cleaning_start'] : [],
    data: roomLabels ? { ...display.data, roomLabels } : display.data, warnings: facts.warnings, error: facts.error, effects: details,
    uncertainty: possible || reconciliation.required ? [{ code: reason }] : [], pendingContext: null }) });
  deps.retainResult?.(() => { retained(); assertEvidence(result); });
  return domainResult;
}

// HA publishes availability transitions on the same entity. They establish
// neither a fault nor a clear and must not retire the two event definitions.
function selectWarning(frame: unknown) {
  const request = prepareJessicaWarningEvent(frame);
  const {state} = JSON.parse(request);
  return state === 'unavailable' || state === 'unknown' ? null : request;
}

/** The event branch of the existing domain entry. No identity is synthesized
 * for a person, task or Run, and no operation-state/effect port is available. */
export function createJessicaWarningEventEntry(deps: {
  registry: Registry; now(): number; readAuthority: GrantedSourceDependencies['readAuthority'];
}) {
  return Object.freeze({ id:'jessica.device-warning', description:'Observe a device error, warning or verified clear',
    eventTypes:['state_changed'], scope:'read' as const, entityIds: Object.freeze([deps.registry.mapBinding.deviceEntity]),
    prepareRequest: selectWarning,
    execute(input: SourceInput, assertCurrent: () => void) {
      let expected: NoRunOutcome | undefined;
      const project = () => projectJessicaWarningEvent(JSON.parse(input.request), deps.registry, deps.now());
      const controller = createSourceAdmissionController({ now: deps.now, readAuthority: deps.readAuthority, assertCurrent,
        assertDomainOutcome(outcome) {
          project();
          if (!expected || !isDeepStrictEqual(outcome, boundedCopy(expected))) fail('jessica_warning_outcome_mismatch');
        } });
      if (input.domain !== 'jessica-vacuum' || input.source.type !== 'ha' || input.scope !== 'read') fail('jessica_warning_admission_invalid');
      const admission = controller.admit(input), facts = project();
      expected = freeze({ schemaVersion: 1, kind: 'benson.no-run',
        admission: { inputId: admission.source.inputId, sourceType: admission.source.type, sourceRef: admission.source.ref,
          authorityRef: admission.authority.ref, authorityRevision: admission.authority.revision,
          domain: admission.domain, subject: admission.authority.subject },
        disposition: facts.active ? 'handled' : 'no-change',
        evidence: { ref: admission.source.inputId, observedAt: facts.observedAt, freshness: 'fresh', facts },
        effects: { status: 'none', refs: [] }, reconciliation: { required: false, reason: null }, notification: null, error: null });
      const response = controlReadResponse(expected, { controller, admission, renderOutcome: () => ({ schemaVersion: 2,
        message: (facts.active ? 'Jessica reports a device error or warning.' : facts.clear ?
          'Jessica reports no current error or warning.' : 'Jessica’s warning state is unknown.') + ' Cleaning-task correlation is unknown.' }) });
      return createNoRunDomainResult(response, { controller, admission, language: 'en', normalizeFacts: () => ({
        status: 'success', domain: admission.domain, domainSchemaVersion: '1', operation: 'warning', verified: true,
        verificationScope: ['ha_device_error_observation'], data: facts, warnings: [], error: null,
        effects: [], uncertainty: [], pendingContext: null }) });
    } });
}
type NotificationDelivery = (notification:DomainNotification, guard:()=>void, commit:(guard:()=>void)=>Promise<boolean>,
  archive:(receipt:DeliveryEvidence | null,guard:()=>void)=>Promise<void>)=>Promise<DeliveryStatus>;
/** A device alert makes no claim about the origin or outcome of a task. */
export function createJessicaFaultEventEntry(deps: {
  registry: Registry; now():number; readAuthority: GrantedSourceDependencies['readAuthority'];
  route: DomainNotification['route']; policyRevision:string;
  state: Pick<OperationState,'prepareFault'|'archiveFault'>;
  deliver:NotificationDelivery;
}) {
  // Pre-subscription frames cannot establish a new edge after restart.
  const activatedAt = deps.now();
  let previous: string | undefined, last = -Infinity;
  let cleared = -Infinity, waterCleared = -Infinity, pauseEnded = -Infinity;
  let stationOpen = false, unclaimed: 'device' | 'water' | undefined;
  return Object.freeze({ id:'jessica.device-fault', description:'Notify once per condition and report a pause persisting at clear',
    eventTypes:['state_changed'], entityIds:[deps.registry.mapBinding.deviceEntity], scope:'notify' as const,
    prepareRequest(frame:unknown) {
      const request = selectWarning(frame);
      if (request === null) return null;
      const facts = projectJessicaWarningEvent(JSON.parse(request),deps.registry,deps.now());
      const observed = Date.parse(facts.observedAt);
      if (observed < activatedAt || observed <= last) return null;
      last = observed;
      if (facts.active || !facts.paused) pauseEnded = observed;
      if (!facts.active && !facts.clear) return null;
      const edge = JSON.stringify([facts.conditions,facts.paused,facts.clear && facts.waterClear]);
      if (previous === edge) return null;
      previous = edge;
      // Ingress can project later frames while an earlier send awaits its
      // claim. A different warning does not revoke a still-uncleared one.
      stationOpen ||= facts.conditions.some(waterWarning);
      if (facts.clear && (!stationOpen || facts.waterClear)) {
        cleared = observed;
        if (facts.waterClear) waterCleared = observed;
        stationOpen = false;
      }
      return request;
    },
    async execute(input:SourceInput, assertCurrent:()=>void) {
      if (input.domain !== 'jessica-vacuum' || input.source.type !== 'ha' || input.scope !== 'notify')
        fail('jessica_fault_admission_invalid');
      const project = () => projectJessicaWarningEvent(JSON.parse(input.request),deps.registry,deps.now());
      let expected:NoRunOutcome;
      const controller = createSourceAdmissionController({now:deps.now,readAuthority:deps.readAuthority,assertCurrent,
        assertDomainOutcome(outcome) {
          project();
          if (!isDeepStrictEqual(outcome,boundedCopy(expected))) fail('jessica_fault_outcome_mismatch');
        }});
      const admission = controller.admit(input), facts = project(), recipient = deps.route.recipient;
      if (admission.authority.subject !== recipient || !facts.active && !facts.clear) fail('jessica_fault_scope_invalid');
      const {ref,revision,subject} = admission.authority;
      const change = await deps.state.prepareFault(facts,{ref,revision,subject},unclaimed);
      const conditions = change?.added ?? [];
      const identity = 'fault-' + createHash('sha256').update(JSON.stringify(
        [facts.deviceEntity,recipient,conditions,facts.paused,facts.observedAt])).digest('hex');
      const content = renderJessicaWarning(conditions,facts.clear);
      const response = (status:'prepare'|'suppressed'|'confirmed'|'unknown') => {
        const sent = status === 'confirmed', unknown = status === 'unknown';
        expected = freeze({schemaVersion:1,kind:'benson.no-run',
          admission:{inputId:admission.source.inputId, sourceType:'ha', sourceRef:admission.source.ref,
            authorityRef:admission.authority.ref, authorityRevision:admission.authority.revision, domain:admission.domain, subject:recipient},
          disposition: sent || status === 'prepare' ? 'handled' : 'suppressed',
          evidence:{ref:admission.source.inputId,observedAt:facts.observedAt,freshness:'fresh',facts},
          effects:{status:sent?'known':unknown?'possible':'none',refs:sent||unknown?[identity]:[]},
          reconciliation:{required:unknown,reason:unknown?'JESSICA_FAULT_DELIVERY_UNKNOWN':null},
          notification: status === 'prepare' ? {identity,route:deps.route,policyRevision:deps.policyRevision,
            evidenceRef:admission.source.inputId,content} : null,error:null});
        return controlNotificationResponse(expected,{controller,admission,renderOutcome:()=>({schemaVersion:2,message:content})});
      };
      let status:'suppressed'|'confirmed'|'unknown' = 'suppressed';
      let claimed = false;
      if (change && (facts.active || change.pauseNotice)) {
        const approved = response('prepare').outcome;
        if (!approved.notification) fail('jessica_fault_notification_unavailable');
        const superseded = new Error('jessica_fault_superseded');
        const current = () => {
          const invalidatedAt = facts.clear ? pauseEnded : change.requiresWaterClear ? waterCleared : cleared;
          if (Date.parse(facts.observedAt) < invalidatedAt) throw superseded;
          controller.validateOutcome(admission,approved);
        };
        try {
          const notification = approved.notification;
          status = await deps.deliver(notification,current,
            async guard => claimed = await change.commit(identity,guard,notification), deps.state.archiveFault);
        } catch (error) {
          if (error !== superseded) throw error;
          if (claimed) status = 'unknown';
          // Admission already witnessed this warning. Even if its message
          // expired before claim, a paused clear still belongs to the episode.
          else if (facts.active) unclaimed = change.requiresWaterClear ? 'water' : 'device';
        }
      }
      // An intervening resume supersedes the pause message, not the clear.
      if (change && facts.clear && !claimed) {
        const clear = response('suppressed').outcome;
        await change.commit(identity,()=>{controller.validateOutcome(admission,clear);},null);
      }
      if (change && facts.clear) unclaimed = undefined;
      return createNoRunDomainResult(response(status), {controller,admission,language:'he',normalizeFacts:()=>({
        status:status==='unknown'?'unknown':'success',domain:admission.domain,domainSchemaVersion:'1',operation:'device_fault',
        verified:status!=='unknown',verificationScope:['ha_device_error_observation'],data:facts,warnings:[],error:null,effects:[],
        uncertainty:status==='unknown'?[{code:'JESSICA_FAULT_DELIVERY_UNKNOWN'}]:[],pendingContext:null})});
    } });
}

/** Completion evidence and delivery authority remain separate.
 * Original input, native source and independent physical proof remain separate
 * capabilities. Serialized fields and the last requester confer no authority. */
export interface JessicaCompletionSource {
  readEvidence(input: SourceInput, operation: OperationCorrelation, observed: Observation | null | undefined,
    control?: {id:string; at:string} | null): Promise<null | {
    proof: unknown; historySha256?: string; assertCurrent(proof: unknown): unknown;
  }>;
  readAdvisory: ReturnType<typeof import('./ha-read.js').createJessicaCompositeSource>['readAdvisory'];
  readReadiness: Parameters<OperationState['releaseSettled']>[2];
}
type JessicaCompletionEntryDeps = {
  registry: Registry; policyConfig: unknown; roster: FamilyRoutes;
  now(): number; readAuthority: GrantedSourceDependencies['readAuthority'];
  readEvidence: JessicaCompletionSource['readEvidence'];
};
type JessicaCompletionEntryMode =
  | { source: (CurrentRequestEvidence & { readonly cutoff: ConversationCutoff }) | NativeCurrentInputEvidence;
      state: Pick<OperationState, 'completionCandidate' | 'claimCompletion' | 'completionCurrent'>; notification?: never }
  | { source?: never; state: OperationState; notification: {
      deliver: NotificationDelivery;
      readAdvisory: JessicaCompletionSource['readAdvisory'];
      assertPolicyCurrent(policy: ReturnType<typeof loadPolicy>): void;
      readReadiness: JessicaCompletionSource['readReadiness'];
      restore?: NonNullable<Parameters<OperationState['releaseSettled']>[4]>;
      requesterGrant?(owner: string, scope: 'notify' | 'reconcile', inputId: string): ReturnType<GrantedSourceDependencies['readAuthority']>;
      readReconciliationAuthority?: GrantedSourceDependencies['readAuthority'];
    } };

/** Original input, native source and independent physical proof are separate capabilities. */
export function createJessicaCompletionEventEntry(deps: JessicaCompletionEntryDeps & JessicaCompletionEntryMode) {
  const policy = loadPolicy(deps.policyConfig); assertRosterPolicyAgreement(deps.roster, policy);
  if (!deps.source && !deps.notification) fail('jessica_completion_authority_missing');
  const policyRevision = 'policy-' + createHash('sha256').update(JSON.stringify(policy)).digest('hex');
  return Object.freeze({ id:'jessica.cleaning-completion', description:'Correlate cleaning evidence and settle the owned operation',
    eventTypes:['state_changed'], scope: deps.notification ? 'notify' as const : 'read' as const,
    entityIds: Object.freeze([deps.registry.mapBinding.deviceEntity]),
    prepareRequest: prepareJessicaCompletionEvent,
    async execute(input: SourceInput, assertCurrent: () => void) {
      if (input.domain !== 'jessica-vacuum' || input.source.type !== 'ha' || input.scope !== (deps.notification ? 'notify' : 'read')) fail('jessica_completion_admission_invalid');
      let expected: NoRunOutcome | undefined;
      let operation: OperationCorrelation | undefined;
      let witness: Awaited<ReturnType<typeof deps.readEvidence>> = null;
      let verifiedProof: ReturnType<typeof verifyJessicaCompletionProof> = null;
      const source = deps.source;
      const originalContext = !deps.notification && source ? createCurrentRequestContext(source) : undefined;
      let originalProjection: CurrentRequestProjection | undefined;
      const authorizeOwner = (operation: OperationCorrelation) => {
        const route = operation.origin.binding;
        const identity = resolveTrustedIdentity({ channel: route.channel, accountId: route.accountId,
          to: route.peerId, senderId: route.requesterId }, deps.roster);
        authorize(policy, identity, 'control');
        if (deps.notification) authorize(policy, identity, 'notify');
        if (identity.senderId !== operation.owner.requesterId) fail('jessica_completion_recipient_changed');
      };
      const current = () => {
        assertion(assertCurrent(), 'jessica_completion_source_async');
        if (deps.notification) assertion(deps.notification.assertPolicyCurrent(policy), 'jessica_notification_policy_async');
        if (operation) {
          if (originalContext && source) {
            if (!originalProjection) {
              const captured = originalContext.projectCurrentRequest();
              if (captured.status !== 'available') fail('jessica_completion_origin_not_current');
              originalProjection = captured;
            }
            const projection = originalContext.revalidateProjection(originalProjection);
            if (projection.status !== 'available' || !isDeepStrictEqual(source.binding, operation.origin.binding) ||
              !isDeepStrictEqual(sourceOrigin(source), operation.origin) ||
              projection.context.current.entryId !== operationInputId(operation.origin)) fail('jessica_completion_origin_not_current');
          }
          authorizeOwner(operation);
        }
        if (verifiedProof && witness) assertion(witness.assertCurrent(verifiedProof), 'jessica_completion_witness_async');
      };
      const project = () => projectJessicaCompletionEvent(JSON.parse(input.request), deps.registry, deps.now());
      // Select grants using the durable owner. A change during admission must
      // fail the existing owner/authority checks before delivery or release.
      const observedOwner = deps.notification ? (await deps.state.resource()).owner : undefined;
      const owner = observedOwner?.requesterId;
      current();
      const controller = createSourceAdmissionController({ now: deps.now, readAuthority: input => {
        if (owner && deps.notification?.requesterGrant && (input.scope === 'notify' || input.scope === 'reconcile'))
          return deps.notification.requesterGrant(owner, input.scope, input.source.inputId);
        if (input.scope === 'reconcile' && deps.notification?.readReconciliationAuthority)
          return deps.notification.readReconciliationAuthority(input);
        return deps.readAuthority(input);
      }, assertCurrent: current,
        assertDomainOutcome(outcome) {
          current(); project();
          if (!expected || !isDeepStrictEqual(outcome, boundedCopy(expected))) fail('jessica_completion_outcome_mismatch');
        } });
      const admission = controller.admit(input), event = project();
      const candidate = await deps.state.completionCandidate(); current();
      let advisory: ReturnType<JessicaCompletionSource['readAdvisory']> = null;
      let disposition: NoRunOutcome['disposition'] = 'unresolved';
      let reason = 'JESSICA_COMPLETION_NOT_PROVEN';
      let level: string | null = null;
      if (candidate) {
        operation = candidate.correlation; current();
        if (candidate.claimed) { disposition = 'suppressed'; reason = 'JESSICA_COMPLETION_ALREADY_CLAIMED'; }
        else {
          const start = candidate.start.data;
          const observed = start && 'observation' in start ? start.observation : null;
          witness = await deps.readEvidence(input, operation, observed, candidate.control); current();
          if (witness && observed) verifiedProof = verifyJessicaCompletionProof(witness.proof, event, operation, input.source, observed, deps.registry);
          current();
          if ((verifiedProof?.version === '3' || verifiedProof?.version === '4' || verifiedProof?.version === '5' || verifiedProof?.version === '6') && !deps.notification) verifiedProof = null;
          const exhausted = verifiedProof?.version === '5' && verifiedProof.outcome === 'uncertain' &&
            verifiedProof.identity.kind === 'observed-end';
          if (deps.notification && !candidate.control && observed && (!verifiedProof || exhausted)) {
            advisory = deps.notification.readAdvisory(event,operation,observed,exhausted);
            if (exhausted) verifiedProof = null;
          }
          if (advisory) {
            if (operation.version !== '2' || admission.authority.subject !== operation.owner.requesterId)
              fail('notification_authority_mismatch');
            disposition = 'handled';
          } else if (verifiedProof) {
            if (deps.notification) {
              if (verifiedProof.level !== 'authenticated' || operation.version !== '2' ||
                  admission.authority.subject !== operation.owner.requesterId) fail('notification_authority_mismatch');
              disposition = 'handled'; level = verifiedProof.level;
            } else {
              const claim = { evidenceRef: admission.source.inputId, observedAt: event.timeFired, sourceRef: admission.source.ref };
              const claimed = await deps.state.claimCompletion(operation, claim); current();
              if (claimed === 'duplicate') { disposition = 'suppressed'; reason = 'JESSICA_COMPLETION_ALREADY_CLAIMED'; }
              else if (claimed === 'claimed' && await deps.state.completionCurrent(operation, claim)) {
                current(); disposition = 'handled'; level = verifiedProof.level;
              }
            }
          }
        }
      }
      current();
      const notification = disposition === 'handled' && deps.notification && operation && (advisory || verifiedProof) ? freeze({
        identity: advisory ? advisoryIdentity(operation,advisory.kind,advisory.episode) : completionNotificationIdentity(operation),
        policyRevision, evidenceRef: admission.source.inputId,
        route: { recipient: operation.owner.requesterId, channel: 'whatsapp', accountId: operation.origin.binding.accountId,
          target: operation.origin.binding.peerId }, content: operation.plan.operation==='station'
            ? verifiedProof?.version!=='6' ? 'לא ניתן לאמת איך הסתיימה פעולת התחנה. כדאי לבדוק לפני בקשה נוספת.'
              : verifiedProof.identity.control ? 'ייבוש המטליות הופסק לבקשתך.'
              : {empty_dust:'מחזור ריקון מיכל האבק הסתיים.',wash_pads:'מחזור שטיפת המטליות הסתיים.',
                start_drying:'מחזור ייבוש המטליות הסתיים.',clean_tray:'מחזור ניקוי מגש התחנה הסתיים.'}[verifiedProof.identity.action]
            : !verifiedProof ? advisory?.kind === 'pause'
          ? 'ג׳סיקה דיווחה שהניקוי שביקשת עדיין מושהה. כדאי לבדוק את המכשיר.'
          : 'לא ניתן לאמת אם הניקוי שביקשת הושלם. כדאי לבדוק את המכשיר לפני בקשה נוספת.'
          : verifiedProof.identity.kind === 'verified-room-end' ? 'המשימה של ג׳סיקה הסתיימה. לא ניתן לאמת אם הניקוי שביקשת הושלם.'
          : verifiedProof.version === '5' ? {
            failed: 'הניקוי שביקשת נכשל. ג׳סיקה דיווחה על תקלה והמשימה לא הושלמה.',
            interrupted: candidate?.controlByRequester ? 'הניקוי הופסק לבקשתך.' : 'הניקוי שביקשת הופסק לפני שהושלם.',
            uncertain: 'לא ניתן לאמת אם הניקוי שביקשת הושלם.',
          }[verifiedProof.outcome] : verifiedProof.version === '4' ? 'לפי היסטוריית המכשיר, מחזור הניקוי שביקשת הסתיים.' : renderJessicaCompletionText(deps.registry, operation.plan.rooms[0]!,
          verifiedProof.version === '3' ? 'inferred' : verifiedProof.level),
      }) : null;
      function responseFor(settlement: Awaited<ReturnType<OperationState['releaseSettled']>>, advisoryStatus?:DeliveryStatus) {
        const restored = settlement?.binding;
        const binding = restored ?? operation;
        const station = binding?.plan.stationAction;
        const negative = advisory ? 'uncertain' : settlement?.outcome ?? (verifiedProof?.version === '5' ? verifiedProof.outcome : null);
        const known = !negative && (!!restored || disposition === 'handled');
        const proofLevel = restored ? 'authenticated' : level;
        const inferred = settlement ? settlement.inferred : verifiedProof?.version === '3' || verifiedProof?.version === '4';
        const reconcile = (settlement?.delivery ?? advisoryStatus) === 'unknown' ? 'JESSICA_DELIVERY_UNKNOWN' :
          settlement?.release === 'conflict' ? 'JESSICA_CUSTODY_CHANGED' : null;
        // The observer can report settlement; its result never issues a second grant.
        const eligible = settlement || advisoryStatus ? null : notification;
        const outcome = advisoryStatus && advisoryStatus !== 'confirmed' || restored && (!notification || reconcile) ? 'suppressed' : disposition;
        const failed = negative === 'failed';
        const facts = freeze({ status: failed ? 'failure' : negative ? 'unknown' : known ? 'success' : outcome === 'suppressed' ? 'not_applicable' : 'unknown',
          domain: admission.domain, domainSchemaVersion: '1', operation: station ? 'station_completion' : 'clean_completion',
          verified: negative ? false : known ? true : outcome === 'suppressed' ? 'not_applicable' : false,
          verificationScope: known ? [station ? 'station_cycle_end' : inferred ? binding?.plan.targetKind === 'home' ? 'inferred_home_cleaning_completion' : 'inferred_room_cleaning_completion' : proofLevel === 'simulated' ? 'simulated_room_cleaning_completion' : 'room_cleaning_completion'] : [],
          data: { ...(station ? {stationAction:station,successDependentActions:false} : {}), operationId: binding?.owner.operationId ?? null, room: binding?.plan.rooms.length === 1 ? binding.plan.rooms[0]!.slug : null,
            ...(advisory ? { advisory:advisory.kind, delivery:advisoryStatus ?? null,physicalCustodyReleased:false } : {}),
            completion: advisory ? 'unknown' : negative ?? (known ? (inferred ? 'inferred' : 'verified') : 'unknown'), proofLevel,
            ...(known && inferred ? { successDependentActions: false } : {}), originalReturnRoute: known ? binding!.origin.binding : null,
            ...(settlement ? { delivery: settlement.delivery, release: settlement.release, physicalCustodyReleased: settlement.release === 'released' } :
              !deps.notification ? { physicalCustodyReleased: false } : {}) },
          warnings: [], error: failed ? { code:'JESSICA_CLEANING_FAILED', message:'Cleaning ended with a device fault.', retryable:false } : null,
          effects: [], uncertainty: reconcile ? [{ code: reconcile }] : negative ? [{code:(station ? 'JESSICA_STATION_' : 'JESSICA_CLEANING_') + negative.toUpperCase()}] :
            known || outcome === 'suppressed' ? [] : [{ code: reason }], pendingContext: null });
        const content = notification?.content ?? (station ? (known ? 'Station cycle ended.' : 'Station outcome is unverified.') : negative ? 'Cleaning outcome: ' + negative + '.' : known ? proofLevel === 'simulated'
          ? 'Simulation only: the requested room cleaning completed; no device or message was sent.' : 'The requested cleaning cycle completed.'
          : 'Jessica completion is unverified; no success notification is authorized.');
        expected = freeze({ schemaVersion: 1, kind: 'benson.no-run',
          admission: { inputId: admission.source.inputId, sourceType: admission.source.type, sourceRef: admission.source.ref,
            authorityRef: admission.authority.ref, authorityRevision: admission.authority.revision,
            domain: admission.domain, subject: admission.authority.subject }, disposition: outcome,
          evidence: { ref: admission.source.inputId, observedAt: event.timeFired, freshness: 'fresh', facts },
          effects: advisoryStatus && advisoryStatus !== 'suppressed' && notification ?
            {status:advisoryStatus === 'unknown' ? 'possible' : 'known', refs:[notification.identity]} :
            settlement ? { status: settlement.delivery === 'unknown' ? 'possible' : 'known',
            refs: [completionNotificationIdentity(settlement.binding)] } : { status: 'none', refs: [] },
          reconciliation: { required: reconcile !== null, reason: reconcile }, notification: eligible,
          error: known || negative || outcome === 'suppressed' ? null : { code: reason, message: 'Available evidence does not establish a unique operation end.', retryable: false } });
        return (deps.notification ? controlNotificationResponse : controlReadResponse)(expected, { controller, admission,
          renderOutcome: () => ({ schemaVersion: 2, message: content }) });
      }
      if (notification && deps.notification && operation && advisory) {
        const approved = responseFor(null).outcome, observed = advisory;
        if (!approved.notification) fail('notification_response_unavailable');
        const {ref,revision,subject} = admission.authority;
        const notice = deps.state.advisory(operation,{kind:observed.kind,episode:observed.episode,
          observedAt:event.timeFired,authority:{ref,revision,subject},notification:approved.notification});
        let claimed = false, status:DeliveryStatus = 'suppressed';
        const superseded = new Error('jessica_advisory_superseded');
        try {
          status = await deps.notification.deliver(approved.notification, () => {
            controller.validateOutcome(admission, approved);
            if (!observed.current()) throw superseded;
          }, async guard => claimed = await notice.commit(guard), notice.archive);
        } catch (error) {
          if (error !== superseded) throw error;
          if (claimed) status = 'unknown';
        }
        return createNoRunDomainResult(responseFor(null,status),{controller,admission,language:'he',normalizeFacts:facts=>facts});
      }
      if (notification && deps.notification && operation && verifiedProof) {
        const approved = responseFor(null).outcome;
        if (!approved.notification) fail('notification_response_unavailable');
        const grant: NotificationGrant = freeze(structuredClone({ version: '1' as const, notification: approved.notification, preparation: { contract: LIVE_NOTIFICATION_CONTRACT,
            historySha256:witness?.historySha256 ?? null },
          proof: verifiedProof, authority: { ref: admission.authority.ref, revision: admission.authority.revision, subject: admission.authority.subject },
          grantedAt: new Date(deps.now()).toISOString() }));
        const claim = { evidenceRef: admission.source.inputId, observedAt: verifiedProof.terminal.observedAt, sourceRef: admission.source.ref };
        const binding = operation;
        if (await deps.notification.deliver(approved.notification, () => { controller.validateOutcome(admission, approved); },
            guard => deps.state.commitNotification(binding,claim,grant,guard),
            (receipt,guard) => deps.state.archiveDelivery(grant,receipt,guard)) === 'suppressed')
          fail('notification_already_claimed');
      }
      const settlement = deps.notification ? await deps.state.releaseSettled(deps.registry.mapBinding.deviceEntity, deps.now,
        deps.notification.readReadiness, binding => {
          if (!deps.notification?.readReconciliationAuthority || !isDeepStrictEqual(binding.owner,observedOwner) ||
              operation && !isDeepStrictEqual(binding,operation)) return null;
          const permit = controller.admit({ ...input, scope: 'reconcile', source: { ...input.source,
            inputId: 'release-' + completionNotificationIdentity(binding) }, request: JSON.stringify(binding.owner) });
          if (permit.authority.subject !== binding.owner.requesterId || admission.authority.subject !== binding.owner.requesterId)
            fail('jessica_release_authority_mismatch');
          return () => { controller.assertCurrent(permit); authorizeOwner(binding); };
        }, deps.notification.restore) : null;
      if (settlement) {
        operation = settlement.binding;
        if (admission.authority.subject !== operation.owner.requesterId) fail('notification_authority_mismatch');
        current();
      }
      return createNoRunDomainResult(responseFor(settlement), { controller, admission, language: notification ? 'he' : 'en', normalizeFacts: facts => facts });
    } });
}

/** Opt-in intent entry; deterministic status remains independently strict. */
// Native parameter normalization inspects direct object variants only.
export const JESSICA_TASK_ENTRY_SCHEMA = Type.Union([JESSICA_TASK_SCHEMA, ...TaskEnvelopeSchema.anyOf]);

/** Semantic custody only. The executor still owns policy, idempotency, device
 * reservation and every pre-dispatch authorization check. */
export function bindJessicaTaskPending(task: TaskEnvelope, history: Parameters<typeof reconstructDomainPending>[0],
  source: CurrentRequestProjection, clock: () => Date, assertCurrent: () => void) {
  const reference = (pending: NonNullable<AnyDomainResult['pendingContext']>, result: AnyDomainResult,
    at = new Date(Date.parse(pending.expiresAt) - 1)): ConsumedPending => {
    const value = validateResult({ schemaVersion: result.domainSchemaVersion, status: result.outcome.status,
      domain: result.domain, operation: result.operation, verified: result.facts.verified,
      data: readDomainFactsData(result.facts.data).value, warnings: result.warnings, error: result.failures.domain,
      pendingContext: pending.value }, null, at);
    if (result.executionMode !== 'agentic' || value.status !== 'clarification_required' || value.operation !== 'clean' ||
      !value.pendingContext || value.pendingContext.expiresAt !== pending.expiresAt) fail('jessica_pending_invalid');
    return { schemaVersion: 1, domain: 'jessica-vacuum', binding: pending.binding, clarificationId: value.pendingContext.clarificationId };
  };
  const view = reconstructDomainPending(history, { domain: 'jessica-vacuum',
    binding: { requesterId: source.context.conversation.requesterId, conversationId: source.context.conversation.conversationRef },
    currentInputId: source.context.current.entryId!, reference, clock, assertCurrent,
    replacement(previous, result) {
      if (!result.pendingContext || previous.value.clarificationId === result.pendingContext.value.clarificationId) fail('jessica_pending_replacement_invalid');
    } });
  const binding = view.bindTask(task), selected = binding.selected;
  return Object.freeze({ ...binding,
    assertRequest(raw: unknown) {
      binding.assertCurrent(); if (!selected) return;
      const request = parseExecuteRequest(raw), data = readDomainFactsData(selected.result.facts.data).value;
      if (request.operation !== 'clean' || request.target.kind !== 'rooms' || request.settings !== undefined || request.preferences !== undefined ||
        request.target.rooms.length !== 1) fail('jessica_pending_request_mismatch');
      const room = request.target.rooms[0];
      if (!data || typeof data !== 'object' || Array.isArray(data) || data.restate !== undefined ||
        !Array.isArray(data.candidates) || !data.candidates.some(item => item && typeof item === 'object' &&
          !Array.isArray(item) && item.room === room)) fail('jessica_pending_request_mismatch');
    },
    project(result: AnyDomainResult): AnyDomainResult {
      binding.assertCurrent();
      if (!selected) return result;
      if (result.domain !== 'jessica-vacuum' || result.operation !== 'clean') fail('jessica_pending_outcome_mismatch');
      const terminal = ['success', 'failure', 'clarification_required'].includes(result.outcome.status) &&
        result.failures.handling === null && !result.evidence.gaps.length && !result.uncertainty.length &&
        result.effects.status !== 'possible' && !result.effects.reconciliation.required;
      if (terminal && result.pendingContext) {
        const next = reference(result.pendingContext, result, clock());
        if (next.domain !== 'jessica-vacuum' || next.clarificationId === selected.pending.value.clarificationId ||
          next.binding.requesterId !== selected.reference.binding.requesterId ||
          next.binding.conversationId !== selected.reference.binding.conversationId) fail('jessica_pending_replacement_invalid');
      }
      return withDomainPending(result, terminal ? selected.reference : null);
    },
  });
}
type ReadDependencies = { identity: unknown; authority: InvocationAuthority;
  read: (request: unknown, identity: unknown, authority: InvocationAuthority) => Promise<Result>; clock?: () => Date };
type ReadSource = string | { controller: SourceAdmissionController<NativeDispatchReadAdmission>; admission: NativeDispatchReadAdmission };
export async function executeJessicaStatusTask(source: ReadSource, raw: unknown, deps: ReadDependencies) {
  return executeRead(source, decode(JESSICA_TASK_SCHEMA, raw, 'jessica_task_intent_invalid'), deps);
}
async function executeRead(source: ReadSource, raw: ReadRequest,
  { identity, authority, read, clock = () => new Date() }: ReadDependencies) {
  const trusted = decode(IdentitySchema, identity, 'jessica_task_identity_invalid');
  const controller: SourceAdmissionController = typeof source === 'string' ? createSourceAdmissionController({ invocation: { callId: source, domain: 'jessica-vacuum', subject: trusted.senderId }, now: () => clock().getTime(),
    assertCurrent() { authority.signal.throwIfAborted(); assertInvocationCurrent(authority); }, assertDomainOutcome(outcome) {
      const facts = validateResult(outcome.evidence.facts, null, clock());
      if (!matchesJessicaRequest(raw, facts) || outcome.disposition !== (facts.status === 'success' ? 'handled' : 'failed') ||
        outcome.evidence.observedAt !== (facts.data && 'observedAt' in facts.data ? facts.data.observedAt : null)) throw new Error('jessica_task_evidence_mismatch');
    } }) : source.controller;
  const admission = typeof source === 'string' ? controller.admit({ schemaVersion: NATIVE_READ_ADMISSION_VERSION, kind: 'benson.source-input', domain: 'jessica-vacuum', scope: 'read', request: JSON.stringify(raw) }) : source.admission;
  if ((admission.schemaVersion !== 2 && admission.schemaVersion !== 3) || admission.domain !== 'jessica-vacuum' || admission.authority.subject !== trusted.senderId ||
      admission.request !== JSON.stringify(raw)) throw new Error('jessica_task_admission_mismatch');
  controller.assertCurrent(admission);
  authority.signal.throwIfAborted(); assertInvocationCurrent(authority);
  const facts = await read(raw, trusted, { signal: authority.signal, assertCurrent: () => controller.assertCurrent(admission) });
  if (!matchesJessicaRequest(raw, facts)) fail('jessica_task_evidence_mismatch');
  const data = facts.data && 'kind' in facts.data && facts.data.kind === raw.operation ? facts.data : null;
  const correlation = admission.schemaVersion === 3 ? { schemaVersion: 3 as const,
    admission: { authorityKind: admission.authority.kind, requestId: admission.requestId, domain: admission.domain, subject: admission.authority.subject } } :
    admission.schemaVersion === 2 ? { schemaVersion: NATIVE_READ_OUTCOME_VERSION,
      admission: { authorityKind: admission.authority.kind, callId: admission.callId, domain: admission.domain, subject: admission.authority.subject } } :
      (() => { throw new Error('jessica_task_admission_mismatch'); })();
  const response = controlReadResponse({ ...correlation, kind: 'benson.no-run', disposition: facts.status === 'success' ? 'handled' : 'failed',
    evidence: { ref: admission.schemaVersion === 3 ? admission.requestId : admission.callId, observedAt: data?.observedAt ?? null, freshness: data?.freshness ?? 'unknown', facts },
    effects: { status: 'none', refs: [] }, reconciliation: { required: false, reason: null }, notification: null,
    error: facts.error ? { code: facts.error.code, message: facts.error.message, retryable: facts.error.retryable } : null }, { controller, admission,
      renderOutcome: () => ({ schemaVersion: RESPONSE_CONTRACT_VERSION, message: renderJessicaReadText(facts, clock()) }) });
  const result = createNoRunDomainResult(response, { controller, admission, language: 'he', normalizeFacts(value) {
    const validated = validateResult(value, null, clock());
    return { status: validated.status, domain: validated.domain, domainSchemaVersion: validated.schemaVersion, operation: validated.operation,
      verified: validated.verified, verificationScope: validated.verified ? [raw.operation + '_read'] : [], data: validated.data, warnings: validated.warnings, error: validated.error,
      effects: [], uncertainty: [], pendingContext: null };
  } });
  controller.assertCurrent(admission); return result;
}
