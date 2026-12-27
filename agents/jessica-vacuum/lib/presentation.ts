import { freeze, plain, boundedCopy, decode } from '../../../integrations/openclaw/benson-routing/core/value.js';
import type { Presentation } from '../../../integrations/openclaw/benson-routing/core/response-control.js';
import type { AnyDomainResult } from '../../../integrations/openclaw/benson-routing/core/contracts.js';
import { validateDomainResultEnvelope, readDomainFactsData } from '../../../integrations/openclaw/benson-routing/core/domain-result.js';
import { validateResult, ResultSchema, type ActionData, type Result, type ReadItem } from './results.js';
import type { DeliverySummary } from './operation-state.js';
import { HISTORY_LIMIT, waterWarning, type JessicaWarning } from './ha-read.js';
import type { Registry } from './registry.js';
import { stationState, RECENT_HISTORY_LIMIT, type ExecutePlan, type Preferences } from './schemas.js';
import { formatUserDatetime } from '../../../shared/benson-datetime.js';
// The HA fetch and entity update can be days apart. Report each at local minute precision.
function sourceNote(updatedAt: string | null, retrieved: string, now: Date) {
  if (updatedAt === null) return ' (מועד העדכון לא ידוע)';
  const updated = formatUserDatetime(updatedAt, 'Asia/Jerusalem', { now });
  return updated === retrieved ? '' : ` (עודכן ${updated})`;
}
/** Shared status wording derives only from validated domain facts, never model prose. */
export function renderJessicaStatusText(raw: unknown, now: Date): string {
  const facts = validateResult(raw, null, now);
  if (facts.operation !== 'status') throw new Error('jessica_status_presentation_operation');
  const data = facts.data && 'kind' in facts.data && facts.data.kind === 'status' ? facts.data : null;
  if (!data || facts.status !== 'success') return 'לא ניתן לאמת כעת את מצב Jessica. לא בוצעה פעולה במכשיר.';
  const retrieved = formatUserDatetime(data.observedAt, 'Asia/Jerusalem', { now });
  const cached = facts.data && 'health' in facts.data ? facts.data : null;
  if (cached?.detail?.kind === 'schedules') {
    const entries = cached.detail.entries;
    const list = entries === null ? 'רשימת תזמוני הניקוי במכשיר אינה זמינה'
      : !entries.length ? 'לא דווחו תזמוני ניקוי במכשיר'
      : 'תזמוני הניקוי שדווחו במכשיר לפי שעון המכשיר\n' + entries.map(item =>
        [item.time, item.once ? 'חד־פעמי' : 'חוזר', item.invalid ? 'לא תקין' : item.enabled ? 'פעיל' : 'כבוי'].join(' · ')).join('\n');
    return list + sourceNote(data.sourceUpdatedAt, retrieved, now) + '. לפי נתוני Home Assistant שנקראו ' + retrieved +
      '. ייתכן שהרשימה חלקית. ימי ההפעלה וההפעלה הבאה לא אומתו.';
  }
  const health = cached?.health ?? [];
  // Dreame also maps dock washing to cleaning. Older sensor readings cannot
  // explain a newer vacuum state.
  const reports = (name: string, value: string) => health.some(item =>
    item.name === name && 'availability' in item && item.availability === 'available' && item.value === value &&
    item.sourceUpdatedAt && data.sourceUpdatedAt && Date.parse(item.sourceUpdatedAt) >= Date.parse(data.sourceUpdatedAt));
  const state = data.state === 'cleaning' && !data.activeSegments?.length &&
    reports('chargingStatus', 'charging') && reports('taskStatus', 'completed')
    ? 'בטעינה. המשימה מסומנת כהושלמה ואין דיווח על חדר פעיל. ייתכן שמתבצעת שטיפת מטליות בעמדה'
    : ['docked', 'idle', 'cleaning', 'returning', 'paused', 'stopped', 'error'].includes(data.state) ? data.state : 'לא ידוע';
  // Sensor states use Dreame's translation keys. Render only the matching
  // sensor's known conditions, with that sensor's own update time.
  const warnings = health.flatMap(item => {
    if (!['error','lowWaterWarning'].includes(item.name) || !('availability' in item) ||
        item.availability !== 'available' || !item.sourceUpdatedAt || item.unit !== null) return [];
    const label = Object.entries(warningLabels).find(([name]) =>
      waterWarning(name) === (item.name === 'lowWaterWarning') && name.toLowerCase().replaceAll(' ', '_') === item.value);
    return label ? [label[1] + sourceNote(item.sourceUpdatedAt, retrieved, now)] : [];
  });
  return `מצב Jessica: ${state}, סוללה: ${data.batteryLevel === null ? 'לא ידוע' : `${data.batteryLevel}%`}` +
    `${sourceNote(data.sourceUpdatedAt, retrieved, now)}. לפי נתוני Home Assistant שנקראו ${retrieved}.` +
    (warnings.length ? ` החיישנים מדווחים ש${hebrewList(warnings)}.` : '');
}
/** The inventory is read-only. Registry evidence does not establish live availability. */
export function renderJessicaReadText(facts: Result, now: Date): string {
  if (facts.operation === 'status') return renderJessicaStatusText(facts, now);
  const data = facts.data;
  if (facts.status === 'failure') return 'לא הצלחתי לאמת את המידע המבוקש על ג׳סיקה. לא נשלחה פקודה.';
  if (!facts.verified || !data || !('kind' in data) || data.kind !== facts.operation) throw new Error('jessica_read_unverified');
  if (data.kind === 'rooms') {
    if (data.detail) {
      const retrieved = formatUserDatetime(data.observedAt, 'Asia/Jerusalem', { now });
      const source = sourceNote(data.sourceUpdatedAt, retrieved, now) + '. לפי נתוני Home Assistant שנקראו ' + retrieved + '.';
      if (data.detail.kind === 'map') return validRoomLabel(data.detail.name)
        ? 'המפה שנבחרה לג׳סיקה היא ' + data.detail.name + source : 'לא הצלחתי לאמת את שם המפה.';
      if (data.detail.kind === 'backups') {
        const labels = { Backup: 'גיבוי', Edited: 'גרסה ערוכה', Original: 'מקור' };
        const entries = data.detail.entries;
        return (entries === null ? 'מידע על גיבויי המפה שנבחרה אינו זמין' : !entries.length ? 'לא דווחו גיבויים למפה שנבחרה'
          : 'נקודות השחזור שדווחו למפה שנבחרה הן ' + entries.map((kind, i) => (i + 1) + '. ' + labels[kind]).join(', ')) +
          source + ' לא אומתה אפשרות השחזור.';
      }
      const position = data.detail.position;
      if (position === 'dock') return 'ג׳סיקה בעמדת הטעינה' + source;
      const room = data.rooms.find(item => item.enabled && item.segmentId === position);
      return (room && validRoomLabel(room.label) ? 'המיקום של ג׳סיקה לפי המפה הוא ' + room.label
        : 'המיקום של ג׳סיקה לא ידוע') + source;
    }
    const labels = data.rooms.filter(room => room.enabled).map(room => room.label);
    if (!labels.length || !labels.every(validRoomLabel)) return 'לא הצלחתי לאמת את רשימת החדרים.';
    return 'החדרים המאושרים במפה הם ' + hebrewList(labels) + '.';
  }
  if (data.kind === 'capabilities' && 'inventoryScope' in data) {
    const capabilities = data.capabilities;
    const singles = capabilities.find(c => c.name === 'clean_single_room')?.verifiedRooms?.length ?? 0;
    const sets = capabilities.find(c => c.name === 'clean_multi_room')?.verifiedRoomSets?.length ?? 0;
    const reads = Object.entries({read_status:'מצב',read_rooms:'חדרים',read_maintenance:'תחזוקה',read_statistics:'נתוני ניקוי'})
      .flatMap(([key,label]) => capabilities.some(c => c.name === key && c.support !== 'disabled') ? [label] : []);
    const controls = Object.entries({pause:'השהיה',dock:'חזרה לעמדה'})
      .flatMap(([key,label]) => capabilities.some(c => c.name === key && c.support === 'verified') ? [label] : []);
    return [reads.length && 'אפשר לבקש מידע על ' + hebrewList(reads) + '.',
      singles && 'אפשר לנקות כל אחד מ־' + singles + ' חדרים בנפרד.',
      sets && (sets === 1 ? 'אושר גם צירוף חדרים אחד.' : 'אושרו גם ' + sets + ' צירופי חדרים.'),
      controls.length && 'במשימות נתמכות שהתחלנו אפשר לבקש ' + hebrewList(controls) + '.',
      'הזמינות בפועל לא נבדקה.'].filter(Boolean).join(' ');
  }
  const retrieved = formatUserDatetime(data.observedAt, 'Asia/Jerusalem', { now });
  const observed = 'לפי נתוני Home Assistant שנקראו ' + retrieved + '.';
  const measurement = (items: ReadItem[], name: string, unit: string, suffix: string) => {
    const item = items.find(i => i.name === name);
    return item && 'availability' in item && item.availability === 'available' && typeof item.value === 'number' &&
      item.unit === unit ? item.value + suffix + sourceNote(item.sourceUpdatedAt, retrieved, now) : null;
  };
  if (data.kind === 'statistics') {
    const history = 'history' in data ? data.history : null;
    if (history?.window === 'today') {
      const note = sourceNote(data.sourceUpdatedAt, retrieved, now);
      if (history.coverage === 'unavailable')
        return `לא הצלחתי לאמת את הסיכום היומי. אין מספיק נתוני היסטוריה אמינים${note}. ${observed}`;
      return `הנתונים נקראו מ־Home Assistant ${retrieved}. בניקויים שהתחילו באותו יום והושלמו, ` +
        `ג׳סיקה ניקתה ${history.areaM2} מ״ר ב־${history.minutes} דקות. מספר הניקויים שנספרו הוא ${history.completed}. ` +
        `ההיסטוריה חלקית ומוגבלת לעד ${HISTORY_LIMIT} רשומות${note}. הסיכום אינו כולל ניקוי פעיל.`;
    }
    const lifetime = 'סך הכול ' + [
      measurement(data.metrics,'cleaningCount','count',' ניקויים') ?? 'מספר הניקויים לא זמין',
      measurement(data.metrics,'totalCleanedArea','m²',' מ״ר') ?? 'השטח לא זמין',
      measurement(data.metrics,'totalCleaningMinutes','min',' דקות') ?? 'זמן הניקוי לא זמין'].join(', ') + '. ' + observed;
    if (!history) return lifetime;
    if (history.coverage === 'unavailable') return 'היסטוריית הניקוי אינה זמינה. ' + lifetime;
    const entries = history.entries.map(entry => [
      formatUserDatetime(entry.startedAt, 'Asia/Jerusalem', { now }),
      entry.completed === null ? 'תוצאה לא ידועה' : entry.completed ? 'הושלם' : 'לא הושלם',
      entry.areaM2 === null ? 'שטח לא ידוע' : entry.areaM2 + ' מ״ר',
      entry.minutes === null ? 'משך לא ידוע' : entry.minutes + ' דקות',
    ].join(' · '));
    const limit = `עד ${RECENT_HISTORY_LIMIT} רשומות אחרונות מהיסטוריה חלקית של עד ${HISTORY_LIMIT} רשומות`;
    return [limit + sourceNote(data.sourceUpdatedAt, retrieved, now), ...entries, lifetime].join('\n');
  }
  if (data.kind === 'maintenance') {
    const life = (key:string, label:string) => label + ' — ' + ([
      measurement(data.items,key+'Percent','%','%'), measurement(data.items,key+'Hours','h',' שעות')
    ].filter(Boolean).join(', ') || 'אין נתונים');
    const supply = (key: string, states: Record<string,string>) => {
      const item = data.items.find(i => i.name === key);
      if (!item || !('availability' in item) || item.availability !== 'available' || item.unit !== null) return 'אין נתונים';
      const text = item.value === 'installed' ? 'זוהה' :
        typeof item.value === 'string' && Object.hasOwn(states,item.value) ? states[item.value] : null;
      return text ? text + sourceNote(item.sourceUpdatedAt, retrieved, now) : 'לא ידוע';
    };
    return [life('filter','מסנן'), life('mainBrush','מברשת ראשית'), life('sideBrush','מברשת צד'),
      life('sensorCare','ניקוי חיישנים'),
      'חומר ניקוי — ' + supply('detergent',{disabled:'מושבת',low_detergent:'מפלס נמוך'}) +
        ', שקית אבק — ' + supply('dustBag',{not_installed:'לא מותקנת',check:'דרושה בדיקה'}),
      'מכל מים נקיים — ' + supply('cleanWaterTank',{not_installed:'לא מותקן',low_water:'מפלס נמוך'}) +
        ', מכל מים מלוכלכים — ' + supply('dirtyWaterTank',{not_installed_or_full:'אינו מותקן או מלא'}), observed].join('\n');
  }
  throw new Error('jessica_read_presentation_operation');
}
export const interpretationUnavailable = 'לא הצלחתי לאמת את פירוש הבקשה. לא שלחתי פקודה לג׳סיקה.';
export const previousRequestUnavailable = 'לא הצלחתי לאמת את פרטי הבקשה הקודמת. לא שלחתי פקודה לג׳סיקה. אפשר לשלוח בקשה מלאה חדשה עם הפעולה, שם החדר וכל התנאים?';
/** New private notice, with no room, fault detail or original content. */
export function renderDeliverySummary(summary:DeliverySummary, now:Date) {
  const at = formatUserDatetime(summary.observedAt,'Asia/Jerusalem',{now});
  const kind = {completed:'סיום ניקוי לפי היסטוריית המכשיר',failed:'כשל בניקוי',interrupted:'הפסקת הניקוי',
    station:'מצב הפעולה בתחנה',pause:'השהיית הניקוי',fault:'אזהרה מהמכשיר',unverified:'תוצאת ניקוי שלא ניתן היה לאמת'}[summary.kind];
  const note = summary.count === 1 ? 'לא ניתן לאמת את מסירת ההודעה הקודמת' :
    'לא ניתן לאמת מסירה של ' + summary.count + ' הודעות קודמות. האחרונה הייתה';
  return note+' על '+kind+' ('+at+').';
}
/** Live custody establishes provenance; domain facts establish response claims. */
export function renderJessicaDomainResult(raw: AnyDomainResult, options: { language: 'en' | 'he'; now?: string }): Presentation {
  const value = validateDomainResultEnvelope(raw);
  if (value.domain === 'jessica-vacuum' && value.effects.status === 'none' &&
      value.facts.verified === false && options.language === 'he' && !value.facts.verificationScope.length) {
    const code = value.failures.domain?.code;
    if (value.executionMode === 'deterministic' && code === 'ACTION_SCOPE_UNCONFIRMED' &&
        value.outcome.status === 'failure' && value.failures.domain?.sideEffects === 'none')
      return rendered(previousRequestUnavailable);
    if (code === 'JESSICA_INTERPRETATION_UNAVAILABLE' || (value.executionMode === 'agentic' &&
        value.outcome.status === 'unknown' && !value.uncertainty.length && value.evidence.gaps.length === 1 &&
        value.evidence.gaps[0]?.code === 'REPORT')) return rendered(interpretationUnavailable);
    if (value.executionMode === 'agentic' && value.outcome.status === 'failure' && value.failures.domain?.sideEffects === 'none') {
      if (code === 'NO_ACTION_REQUESTED') return rendered('לא שלחתי פקודה לג׳סיקה.');
      if (code === 'ACTION_SCOPE_UNCONFIRMED') return rendered('לא שלחתי פקודה לג׳סיקה. אפשר לשלוח הוראה מפורשת עם הפעולה, היעד וכל התנאים?');
      if (code === 'CONSTRAINT_UNSUPPORTED') return rendered('לא ניתן לבצע את הניקוי עם כל התנאים שביקשת. לא שלחתי פקודה לג׳סיקה. אם מתאים לך ניקוי בהגדרות הקיימות, אפשר לשלוח בקשה מלאה חדשה עם פעולת הניקוי ושם החדר המדויק.');
      if (code === 'CAPABILITY_UNSUPPORTED') return rendered('הפעולה שביקשת לא זמינה כרגע. לא שלחתי פקודה.');
    }
    if (value.executionMode === 'agentic' && value.outcome.status === 'clarification_required' && value.operation === 'clean' && value.pendingContext &&
        !value.evidence.gaps.length && !value.uncertainty.length && !value.warnings.length && !value.failures.domain &&
        !value.failures.handling && options.now && Date.parse(value.pendingContext.expiresAt) > Date.parse(options.now)) {
      const data = readDomainFactsData(value.facts.data).value;
      if (plain(data) && typeof data.question === 'string' && validQuestion(data))
        return rendered(data.question, value.pendingContext);
    }
  }
  // Native Response preparation re-renders the action entry's start facts;
  // neither Main wording nor docked/completed observations prove completion.
  if (value.domain === 'jessica-vacuum' && (value.executionMode === 'deterministic' || value.failures.handling ||
      value.effects.details.some(item => item.kind === 'jessica-dispatch' && typeof item.requestId === 'string')) &&
    ['station','clean','pause','stop','dock','resume'].includes(value.operation ?? '') &&
    options.language === 'he' && value.pendingContext === null && !value.warnings.length && !value.evidence.gaps.length) {
    try {
      // The retained action witness owns Plan-dependent semantic validation.
      // Presentation decodes its validated facts without inventing a second Plan.
      let action = readDomainFactsData(value.facts.data).value;
      let roomLabels: unknown;
      if (value.operation === 'clean' && plain(action) && Object.hasOwn(action,'roomLabels')) {
        const { roomLabels: labels, ...result } = action;
        roomLabels = labels;
        action = value.outcome.status === 'failure' && !Object.keys(result).length &&
          (value.failures.domain?.code === 'UNKNOWN_ROOM' || value.failures.domain?.code === 'AMBIGUOUS_ROOM') ? null : result;
      }
      const facts = decode(ResultSchema, { schemaVersion: value.domainSchemaVersion, domain: value.domain, operation: value.operation,
        status: value.outcome.status, verified: value.facts.verified, data: action,
        warnings: value.warnings, error: value.failures.domain, pendingContext: null }, 'start_presentation_invalid');
      if (facts.status === 'success') {
        const data = facts.data;
        if (!data || !('appliedSettings' in data) || !facts.verified || data.dispatch !== 'accepted' ||
          (facts.operation === 'clean' ? data.outcome !== 'started' || (!data.rooms.length && !data.observation?.homeTask) :
            facts.operation === 'station' ? data.rooms.length || !data.observation?.station ||
              data.observation.station.state !== stationState[data.observation.station.action] ||
              data.outcome !== (data.observation.station.action === 'stop_drying' ? 'stopped' : 'started') :
            facts.operation === 'pause' ? data.outcome !== 'paused' || data.observation?.state !== 'paused' :
            facts.operation === 'dock' ? data.outcome !== 'docked' || data.observation?.state !== 'docked' || !data.observation.chargingStatus :
            facts.operation !== 'stop' || data.outcome !== 'stopped' || !['idle','stopped'].includes(data.observation?.state ?? '')) ||
          Object.keys(data.appliedSettings).length || value.facts.verificationScope.length !== 1 ||
          value.facts.verificationScope[0] !== (facts.operation !== 'clean' ? data.outcome : data.rooms.length ? 'room_cleaning_start' : 'home_cleaning_start') || value.effects.status !== 'known' ||
          value.effects.refs.length !== 1 || value.effects.refs[0] !== data.operationId ||
          value.effects.reconciliation.required || value.uncertainty.length || value.failures.handling !== null) return unsupported('unsupported_start_facts');
      } else if (facts.status !== 'failure' || facts.verified !== false || !facts.error || value.facts.verificationScope.length ||
        value.effects.status !== (facts.error.sideEffects === 'possible' ? 'possible' : facts.error.sideEffects === 'observed' ? 'known' : 'none') ||
        !value.failures.handling || value.failures.handling.code !== facts.error.code ||
        value.failures.handling.message !== facts.error.message || value.failures.handling.retryable !== false) return unsupported('unsupported_start_failure');
      return rendered(renderJessicaStartText(facts, roomLabels));
    } catch { return unsupported('unsupported_start_facts'); }
  }
  if (value.domain === 'jessica-vacuum' && value.executionMode === 'agentic' && value.outcome.status === 'unknown' &&
    value.outcome.disposition === 'unresolved' && (value.uncertainty.length > 0 || value.evidence.gaps.length > 0) && !value.warnings.length && value.pendingContext === null) {
    return rendered(options.language === 'he'
      ? 'לא ניתן לאמת את השלמת בקשת Jessica. תיעוד ההשפעות נשמר; יש לבדוק את המצב לפני ניסיון נוסף. לא אבצע את הפעולה שוב אוטומטית.'
      : 'The Jessica request has no verified final outcome. Effect evidence is retained; check the current state before retrying. I will not repeat the operation automatically.');
  }
  if (value.domain === 'jessica-vacuum' && value.executionMode === 'agentic' && value.operation !== 'status' &&
    value.effects.status === 'known' && value.effects.refs.length > 0 && !value.effects.reconciliation.required &&
    !value.warnings.length && !value.uncertainty.length && !value.evidence.gaps.length && value.pendingContext === null &&
    value.outcome.status === 'success' && value.facts.verified && value.failures.domain === null && value.failures.handling === null) {
    return renderJessicaPresentation({ schemaVersion: value.domainSchemaVersion, domain: value.domain, operation: value.operation,
      status: value.outcome.status, verified: value.facts.verified, data: readDomainFactsData(value.facts.data).value, warnings: value.warnings,
      error: null, pendingContext: null }, options.language);
  }
  const inventory = options.language === 'he' &&
    ['rooms','capabilities','maintenance','statistics'].includes(value.operation ?? '');
  if (value.domain !== 'jessica-vacuum' || (value.operation !== 'status' && !inventory) ||
    value.effects.status !== 'none' || value.warnings.length || value.uncertainty.length || value.evidence.gaps.length ||
    value.pendingContext !== null || !(value.content?.state === 'usable' && value.content.language === options.language ||
      value.executionMode === 'agentic' && value.content?.state === 'unavailable') ||
    !['success', 'failure'].includes(value.outcome.status)) return unsupported('unsupported_domain_presentation');
  try {
    if (!options.now || !Number.isFinite(Date.parse(options.now))) return unsupported('status_presentation_clock_required');
    const facts = validateResult({ schemaVersion: value.domainSchemaVersion, domain: value.domain, operation: value.operation,
      status: value.outcome.status, verified: value.facts.verified, data: readDomainFactsData(value.facts.data).value, warnings: value.warnings,
      error: value.failures.domain, pendingContext: value.pendingContext }, null, new Date(options.now));
    if (options.language === 'en') return renderJessicaPresentation(facts, 'en');
    if (inventory && (value.uncertainty.length || value.evidence.gaps.length || value.effects.reconciliation.required ||
        (facts.verified ? value.facts.verificationScope.length !== 1 || value.facts.verificationScope[0] !== facts.operation + '_read'
          : value.facts.verificationScope.length !== 0))) return unsupported('unsupported_read_facts');
    return rendered(renderJessicaReadText(facts, new Date(options.now)));
  } catch { return unsupported('unsupported_status_facts'); }
}
const unsupported = (reason = 'semantic_rendering_required'): Presentation => freeze({ kind: 'unsupported', reason });
const rendered = (text: string, pending: unknown = null): Presentation => freeze({ kind: 'rendered', text, pendingContext: structuredClone(boundedCopy(pending)) });
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
function hebrewList(parts: string[]) {
  return parts.length < 2 ? parts.join('') : parts.slice(0,-1).join(', ') + ' ו' + parts.at(-1);
}
function cleaningOptions(p: Partial<Preferences>) {
  const parts: string[] = [];
  if (p.mode) parts.push({ sweeping:'בשאיבה בלבד', mopping:'בשטיפה בלבד',
    sweeping_and_mopping:'בשאיבה ושטיפה', mopping_after_sweeping:'בשאיבה ואחריה שטיפה' }[p.mode]);
  if (p.suction) parts.push('בעוצמת שאיבה ' + { quiet:'שקטה', standard:'רגילה', strong:'חזקה', turbo:'טורבו' }[p.suction]);
  if (p.wetness) parts.push('ברמת רטיבות ' + p.wetness);
  if (p.route) parts.push(p.route === 'standard' ? 'במסלול רגיל' : 'במסלול מהיר');
  if (p.roomRoute) parts.push('במסלול שטיפה ' + { standard:'רגיל', intensive:'אינטנסיבי', deep:'עמוק' }[p.roomRoute]);
  if (p.repeats) parts.push(['בסבב אחד','בשני סבבים','בשלושה סבבים'][p.repeats-1]!);
  if (p.cleangenius) parts.push({ off:'ללא CleanGenius', routine_cleaning:'עם CleanGenius בניקוי רגיל',
    deep_cleaning:'עם CleanGenius בניקוי עמוק' }[p.cleangenius]);
  if (p.maxSuction !== undefined) parts.push((p.maxSuction ? 'עם' : 'ללא') + ' מצב שאיבה מקסימלית');
  if (p.collisionAvoidance) parts.push('עם מניעת התנגשויות');
  if (p.obstacleAvoidance) parts.push('עם הימנעות ממכשולים');
  if (p.mopExtend !== undefined) parts.push((p.mopExtend ? 'עם' : 'ללא') + ' הארכת מטלית');
  if (p.extensionFrequency) parts.push('בתדירות הארכת מטלית ' +
    {standard:'רגילה',intelligent:'חכמה',high:'גבוהה'}[p.extensionFrequency]);
  if (p.gapExtension !== undefined) parts.push((p.gapExtension ? 'עם' : 'ללא') + ' שטיפת מרווחים');
  if (p.underFurniture !== undefined) parts.push((p.underFurniture ? 'עם' : 'ללא') + ' שטיפה מתחת לרהיטים');
  if (p.carpetsFirst !== undefined) parts.push((p.carpetsFirst ? 'עם' : 'ללא') + ' קדימות לשטיחים');
  if (p.carpetBoost !== undefined) parts.push((p.carpetBoost ? 'עם' : 'ללא') + ' הגברת שאיבה בשטיחים');
  if (p.intensiveCarpet !== undefined) parts.push((p.intensiveCarpet ? 'עם' : 'ללא') + ' ניקוי שטיחים אינטנסיבי');
  const wash = p.wash;
  const level = p.washLevel && { water_saving:'חסכונית במים', daily:'יומיומית', deep:'עמוקה' }[p.washLevel];
  const interval = wash && (wash.by === 'room' ? 'אחרי כל חדר' :
    wash.by === 'area' ? (wash.area ? `כל ${wash.area} מ״ר` : 'לפי שטח') :
      (wash.minutes ? `כל ${wash.minutes} דקות` : 'לפי זמן'));
  if (level || interval) parts.push('עם שטיפת מטליות ' + [level,interval].filter(Boolean).join(' '));
  return parts.length ? ' ' + hebrewList(parts) : '';
}
/** Carry only the approved display names and their bindings across Response preparation. */
export function startRoomLabels(rooms: readonly Registry['rooms'][number][]) {
  return rooms.map(room => ({ slug: room.slug, segmentId: room.segmentId, label: roomName(room) }));
}
const warningLabels:Record<JessicaWarning,string> = {
  'Brush':'תקלה במברשת', 'Remove mop':'יש להסיר את מטלית השטיפה', 'Mop removed':'מטלית השטיפה הוסרה',
  'Clean mop pad':'יש לנקות את מטלית השטיפה', 'Blocked':'ג׳סיקה חסומה', 'Water tank dry':'מכל המים ריק',
  'Mop pad stop rotate':'מטלית השטיפה אינה מסתובבת', 'Station disconnected':'התחנה מנותקת',
  'Dust bag full':'שקית האבק מלאה', 'Self test failed':'הבדיקה העצמית נכשלה',
  'Low battery turn off':'כיבוי עקב סוללה חלשה', 'No tank box':'מכל חסר', 'Water box empty':'מכל המים ריק',
  'Filter blocked':'המסנן חסום', 'Check mop install':'יש לבדוק את התקנת מטלית השטיפה',
  'Wash failed':'השטיפה נכשלה', 'Laser':'תקלה בחיישן הלייזר', 'Battery low':'הסוללה חלשה',
  'Slippery floor':'הרצפה חלקה', 'Onboard water tank empty':'מכל המים ברובוט ריק',
  'Onboard dirty water tank full':'מכל המים המלוכלכים ברובוט מלא',
  'No water left':'המים אזלו', 'No water left after clean':'המים אזלו לאחר הניקוי',
  'No water for clean':'אין מספיק מים לניקוי', 'Low water':'מפלס המים נמוך', 'Tank not installed':'מכל המים אינו מותקן',
};
export function renderJessicaWarning(conditions:readonly string[], cleared:boolean) {
  if (cleared) return 'ההתראה של ג׳סיקה נעלמה, אבל היא עדיין מושהית. כדאי לבדוק באפליקציית Dreame.';
  const details = conditions.map(name => Object.hasOwn(warningLabels,name) ? warningLabels[name as JessicaWarning] : 'תקלה במכשיר');
  return conditions.length === 1 && conditions[0] === 'Brush'
    ? 'ג׳סיקה מדווחת על תקלה במברשת. יש לבדוק את המברשת.'
    : 'התראה מג׳סיקה. ' + [...new Set(details)].join('. ') + '. כדאי לבדוק באפליקציית Dreame.';
}
function cleaningStart(data: ActionData, labels: unknown) {
  const p = data.requestedProfile;
  if (!Array.isArray(labels) || labels.length !== data.rooms.length) throw new Error('jessica_start_room_invalid');
  const targets = data.rooms.map((slug, index) => {
    const room = labels[index];
    if (!plain(room) || room.slug !== slug || typeof room.segmentId !== 'number' ||
        !data.observation?.activeSegments?.includes(room.segmentId) || !validRoomLabel(room.label))
      throw new Error('jessica_start_room_invalid');
    const options = p?.profiles?.find(item => item.room === slug)?.settings;
    return 'את ' + room.label + (p?.profiles ? cleaningOptions({ ...p, ...options }) : '');
  });
  const target = !targets.length ? 'את כל הבית' : p?.ordered ? targets.join(' ואז ') : hebrewList(targets);
  // A device-confirmed task can still be preparing or paused at the dock.
  // Older room receipts only corroborate dispatch.
  const confirmed = targets.length ? data.observation?.deviceTask?.value === 3 : data.observation?.homeTask?.value === 1;
  const start = (confirmed ? 'ג׳סיקה קיבלה את המשימה לנקות ' : 'שלחתי לג׳סיקה בקשה לנקות ') +
    target + (p && !p.profiles ? cleaningOptions(p) : '') + '.';
  if (!p) return start;
  if (p.lifetime === 'persistent') return start + ' שמרתי את ההגדרות.';
  const names = { mode:'מצב הניקוי', suction:'עוצמת השאיבה', wetness:'רמת הרטיבות', route:'מסלול הניקוי',
    roomRoute:'מסלול השטיפה בחדר', repeats:'מספר הסבבים', sequence:'סדר החדרים',
    cleangenius:'מצב CleanGenius', maxSuction:'מצב השאיבה המקסימלית', collisionAvoidance:'מניעת ההתנגשויות', obstacleAvoidance:'ההימנעות ממכשולים',
    mopExtend:'הארכת המטלית', extensionFrequency:'תדירות הארכת המטלית', gapExtension:'שטיפת המרווחים', underFurniture:'שטיפה מתחת לרהיטים',
    carpetBoost:'הגברת השאיבה בשטיחים', intensiveCarpet:'ניקוי שטיחים אינטנסיבי', carpetsFirst:'קדימות לשטיחים', washLevel:'עוצמת שטיפת המטליות', frequency:'תדירות שטיפת המטליות',
    area:'תדירות שטיפת המטליות', time:'תדירות שטיפת המטליות' };
  const changed = data.profileChanges?.filter(c => c.status === 'verified') ?? [];
  if (!changed.length) return start;
  const fields = [...new Set(changed.map(c => names[c.key]))];
  return start + (fields.length === 1 && changed.every(c => c.segment === null)
    ? ` בסיום אחזיר את ${fields[0]} להגדרה הקודמת.` : ' בסיום אחזיר את ההגדרות ששיניתי למצבן הקודם.');
}
/** The deterministic action entry supplies domain-validated start facts only. */
function roomQuestion(choices: {label: string}[]) {
  return 'לא זיהיתי את החדר בוודאות. אפשר לשלוח בקשה מלאה חדשה עם הפעולה ושם חדר מהרשימה? ' +
    choices.map(item => item.label).join(', ') + '.';
}
function validQuestion(data: Record<string,unknown>) {
  return (data.restate === undefined || data.restate === 'settings' || data.restate === 'target') &&
    Array.isArray(data.candidates) && data.candidates.length > 0 &&
    data.candidates.every(item => plain(item) && validRoomLabel(item.label)) &&
    data.question === renderRoomQuestion(data.candidates, data.restate);
}
export function renderRoomQuestion(choices: unknown, restate?: 'target' | 'settings') {
  if (!Array.isArray(choices) || !choices.length || !choices.every(item => plain(item) && validRoomLabel(item.label)))
    throw new Error('jessica_room_candidates_invalid');
  if (restate) {
    const question = restate === 'settings'
      ? 'חלק מהתנאים לא ברורים. לא שלחתי פקודה. אפשר לשלוח בקשה מלאה עם הפעולה, החדר וכל ההגדרות במדויק? לשאיבה אפשר לבחור שקטה, רגילה, חזקה או טורבו, ולרטיבות ערך בין 1 ל־32.'
      : 'לא שלחתי פקודה. אפשר לשלוח בקשה מלאה עם הפעולה, כל ההגדרות ושם חדר מהרשימה?';
    return question + ' ' + choices.map(item => item.label).join(', ') + '.';
  }
  return 'לא שלחתי פקודה. ' + roomQuestion(choices);
}
export function renderJessicaStartText(value: import('./results.js').Result, roomLabels: unknown = []): string {
  if (value.operation === 'station') {
    if (value.status !== 'success') return value.error?.sideEffects === 'none'
      ? 'לא ניתן לבצע את הפעולה בתחנה כרגע. לא שלחתי פקודה.'
      : 'לא הצלחתי לאמת את מצב הפעולה בתחנה. ייתכן שהיא בוצעה. לא אנסה שוב אוטומטית.';
    const sample = value.data && 'observation' in value.data && value.data.observation?.station;
    if (!sample || !value.verified || sample.state !== stationState[sample.action]) throw new Error('jessica_station_unverified');
    return {empty_dust:'התחיל ריקון מיכל האבק.',wash_pads:'התחילה שטיפת המטליות.',
      start_drying:'התחיל ייבוש המטליות.',stop_drying:'ייבוש המטליות נעצר.',
      clean_tray:'התחיל מחזור ניקוי מגש התחנה.'}[sample.action];
  }
  if (value.error?.sideEffects === 'none') {
    switch (value.error.code) {
      case 'SUCTION_UNCLEAR': return 'איזו עוצמת שאיבה רצית — שקטה, רגילה, חזקה או טורבו?';
      case 'SETTING_UNCLEAR': case 'INVALID_REQUEST': return 'אפשר לכתוב שוב את החדר וההגדרות, עם שם לכל ערך?';
      case 'CLEANING_UNCLEAR': return 'אפשר לנסח שוב מה ג׳סיקה צריכה לעשות ולציין את החדר וההגדרות?';
      case 'UNKNOWN_ROOM': case 'AMBIGUOUS_ROOM':
        if (Array.isArray(roomLabels) && roomLabels.length && roomLabels.every(item => plain(item) && validRoomLabel(item.label)))
          return roomQuestion(roomLabels);
        return 'לא זיהיתי את החדר בוודאות. אפשר לשלוח בקשה מלאה עם שם החדר וההגדרות?';
      case 'INVALID_ROOM_REFERENCE':
      case 'DUPLICATE_ROOM': case 'INVALID_ROOM_SET': return 'אילו חדרים לנקות ובאילו הגדרות?';
      case 'RESOURCE_BUSY': return 'ג׳סיקה עדיין לא פנויה לניקוי נוסף. אפשר לבדוק את מצב הניקוי הקודם.';
      case 'CONFLICT_ACTIVE_TASK': return 'ג׳סיקה לא פנויה כרגע. לא שלחתי פקודה. אפשר לבדוק את המצב שלה.';
      case 'CONFLICT_UNRESOLVED': return 'תוצאת הפעולה הקודמת עדיין לא ברורה. לא שלחתי פקודה נוספת. כדאי לבדוק את ג׳סיקה לפני ניסיון נוסף.';
      case 'CAPABILITY_UNSUPPORTED': case 'SETTING_UNSUPPORTED': case 'ROOM_DISABLED':
        return 'הפעולה שביקשת לא זמינה כרגע. לא שלחתי פקודה.';
      case 'NO_ACTIVE_TASK': return 'לא זיהיתי ניקוי שאפשר לשלוט בו. לא שלחתי פקודה. אפשר לבדוק את המצב של ג׳סיקה.';
      case 'EXECUTION_UNAVAILABLE': return 'לא הצלחתי לבצע את הבקשה כרגע. לא שלחתי פקודה.';
      case 'READ_UNAVAILABLE': case 'RESOURCE_STATE_UNAVAILABLE':
        return 'לא הצלחתי לבדוק את המצב של ג׳סיקה. לא שלחתי פקודה.';
    }
  }
  if (value.operation !== 'clean') {
    if (value.status !== 'success') {
      if (value.error?.sideEffects !== 'none') return 'לא הצלחתי לאמת את הפעולה. ייתכן שהיא בוצעה. לא אנסה שוב אוטומטית.';
      if (value.operation === 'resume') return 'לא ניתן לוודא שג׳סיקה תמשיך את אותה משימה. לא שלחתי פקודת התחלה.';
      return 'לא ניתן לאמת שהפעולה זמינה לניקוי הנוכחי. לא שלחתי פקודה.';
    }
    if (value.operation === 'pause') return 'ג׳סיקה השהתה את הניקוי.';
    if (value.operation === 'stop') return 'ג׳סיקה עצרה את הניקוי. חזרה לעמדה לא אומתה.';
    if (value.operation === 'dock') return 'ג׳סיקה חזרה לעמדת הטעינה.';
    throw new Error('jessica_control_presentation_unsupported');
  }
  if (value.status === 'success') {
    const data = value.data;
    if (!value.verified || !data || !('appliedSettings' in data) || data.outcome !== 'started' ||
        data.dispatch !== 'accepted' || (!data.rooms.length && !data.observation?.homeTask))
      throw new Error('jessica_start_presentation_unsupported');
    return cleaningStart(data, roomLabels);
  }
  if (value.data && 'profileChanges' in value.data && value.data.profileChanges?.length) {
    const labels = { mode:'מצב ניקוי', suction:'עוצמת שאיבה', wetness:'רטיבות', route:'מסלול', roomRoute:'מסלול שטיפה בחדר', repeats:'חזרות',
      cleangenius:'מצב CleanGenius', maxSuction:'מצב שאיבה מקסימלית', collisionAvoidance:'מניעת התנגשויות', obstacleAvoidance:'הימנעות ממכשולים',
      mopExtend:'הארכת מטלית', extensionFrequency:'תדירות הארכת מטלית', gapExtension:'שטיפת מרווחים', underFurniture:'שטיפה מתחת לרהיטים',
      sequence:'סדר חדרים', carpetBoost:'הגברת שאיבה בשטיחים', intensiveCarpet:'ניקוי שטיחים אינטנסיבי', carpetsFirst:'קדימות לשטיחים',
      washLevel:'עוצמת שטיפת מטליות', frequency:'תדירות שטיפת מטליות', area:'שטח לשטיפה', time:'זמן לשטיפה' };
    const changes = value.data.profileChanges.map(f => labels[f.key] +
      (f.segment === null ? '' : ' בחדר ' + f.segment) + ' (' + (f.status === 'verified' ? 'שינוי אומת' : 'שינוי אפשרי') + ')');
    return 'תחילת הניקוי לא אומתה. יש לבדוק את ההגדרות הבאות לפני ניסיון נוסף — ' + changes.join(', ') + '. המצב הנוכחי לא אומת.';
  }
  if (value.error?.sideEffects === 'observed' && value.data && 'dispatch' in value.data &&
      value.data.dispatch === 'accepted' && value.data.outcome === 'accepted')
    return 'שלחתי לג׳סיקה בקשת ניקוי. לא הצלחתי לאמת שהניקוי התחיל. לא אשלח את הבקשה שוב אוטומטית.';
  return value.error?.sideEffects === 'none'
    ? 'לא אומתה תחילת ניקוי. לא אבצע ניסיון נוסף אוטומטית.'
    : 'לא הצלחתי לאמת את תחילת הניקוי. ייתכן שהפעולה בוצעה; לא אבצע אותה שוב אוטומטית.';
}
function validRoomLabel(label: unknown): label is string {
  return typeof label === 'string' && label.trim() === label && /^[א-ת][א-ת ׳״-]*$/u.test(label);
}
function roomName(room: Registry['rooms'][number] | undefined) {
  if (!room || !validRoomLabel(room.label))
    throw new Error('jessica_completion_room_label_invalid');
  // In a Hebrew construct phrase the article belongs on the last word. Use
  // that spelling only if the registry lists it for this very label.
  const definite = room.label.replace(/[^ ]+$/u, 'ה$&');
  return room.aliases.includes(definite) ? definite : room.label;
}
/** Format the reviewed map label for the exact room in the verified completion. */
export function renderJessicaCompletionText(registry: Registry, target: ExecutePlan['rooms'][number],
  level: 'authenticated' | 'simulated' | 'inferred'): string {
  const name = roomName(registry.rooms.find(item => item.enabled && item.slug === target.slug && item.segmentId === target.segmentId));
  const message = `ג׳סיקה סיימה לנקות את ${name}.`;
  if (level === 'inferred') return `לפי נתוני הניקוי, ${message}`;
  return level === 'simulated' ? `הדמיה בלבד. ${message}` : message;
}
export function renderJessicaPresentation(raw: unknown, language: 'en' | 'he'): Presentation {
  if (!plain(raw) || Object.keys(raw).sort().join(',') !== 'data,domain,error,operation,pendingContext,schemaVersion,status,verified,warnings') return unsupported('unsupported_result_shape');
  if (raw.schemaVersion !== '1') return unsupported('unsupported_schema');
  const data = raw.data;
  if (raw.status === 'clarification_required') {
    if (language !== 'he' || raw.verified !== false || raw.error !== null || !plain(data) || !text(data.question) ||
        !Array.isArray(data.candidates) || !plain(raw.pendingContext)) return unsupported();
    const keys = Object.keys(data).sort().join(',');
    if (keys !== 'candidates,question' && !(keys === 'candidates,question,restate' && validQuestion(data))) return unsupported();
    return rendered(data.question, raw.pendingContext);
  }
  if (raw.status === 'failure') return language === 'en' && raw.operation === 'clean' && raw.verified === false && data === null && plain(raw.error) && raw.error.sideEffects === 'possible' && raw.error.retryMode === 'reconcile' ?
    rendered("I couldn't verify whether Jessica started cleaning. The command may have had an effect, so I won't retry it before checking the current state.") : unsupported();
  if (raw.status !== 'success' || raw.verified !== true || !plain(data)) return unsupported('unverified_result');
  const clean = Array.isArray(raw.warnings) && !raw.warnings.length && raw.error === null && raw.pendingContext === null;
  if (raw.operation === 'status' && language === 'en' && clean && data.kind === 'status' && data.detail === undefined && data.state === 'docked' && typeof data.batteryLevel === 'number' && Number.isSafeInteger(data.batteryLevel) && data.batteryLevel >= 0 && data.batteryLevel <= 100) return rendered(`Jessica is docked with ${data.batteryLevel}% battery.`);
  if (raw.operation === 'rooms' && language === 'he' && clean && data.kind === 'rooms' && data.detail === undefined && Array.isArray(data.rooms) && data.rooms.length > 0) {
    const labels: string[] = [];
    for (const room of data.rooms) { if (!plain(room) || !text(room.label) || typeof room.enabled !== 'boolean') return unsupported(); labels.push(`${room.label.trim()} (${room.enabled ? 'פעיל' : 'לא פעיל'})`); }
    return rendered(`החדרים במפה: ${labels.join(', ')}.`);
  }
  if (raw.operation === 'clean' && language === 'he' && clean && data.outcome === 'started' && data.dispatch === 'accepted' && Array.isArray(data.rooms) && data.rooms.length === 1 && text(data.rooms[0])) return rendered('שלחתי לג׳סיקה בקשה לנקות את החדר שביקשת.');
  if (raw.operation === 'maintenance' && language === 'en' && data.kind === 'maintenance' && Array.isArray(data.items) && data.items.length === 1 &&
    plain(data.items[0]) && data.items[0].name === 'main_brush_remaining' && typeof data.items[0].value === 'number' && Number.isFinite(data.items[0].value) && data.items[0].unit === '%' &&
    Array.isArray(raw.warnings) && raw.warnings.length === 1 && plain(raw.warnings[0]) && raw.warnings[0].code === 'PARTIAL_HEALTH_DATA' && raw.warnings[0].message === 'Dustbin sensor data is unavailable' && raw.error === null && raw.pendingContext === null) return rendered(`The main brush has ${data.items[0].value}% remaining. Warning: dustbin sensor data is unavailable.`);
  return unsupported();
}
