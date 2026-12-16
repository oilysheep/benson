import { freeze, plain, boundedCopy, decode } from '../../../integrations/openclaw/benson-routing/core/value.js';
import type { Presentation } from '../../../integrations/openclaw/benson-routing/core/response-control.js';
import type { AnyDomainResult } from '../../../integrations/openclaw/benson-routing/core/contracts.js';
import { validateDomainResultEnvelope, readDomainFactsData } from '../../../integrations/openclaw/benson-routing/core/domain-result.js';
import { validateResult, ResultSchema, type ActionData } from './results.js';
import type { Registry } from './registry.js';
import type { ExecutePlan, Preferences } from './schemas.js';
import { formatUserDatetime } from '../../../shared/benson-datetime.js';
/** Shared status wording derives only from validated domain facts, never model prose. */
export function renderJessicaStatusText(raw: unknown, now: Date): string {
  const facts = validateResult(raw, null, now);
  if (facts.operation !== 'status') throw new Error('jessica_status_presentation_operation');
  const data = facts.data && 'kind' in facts.data && facts.data.kind === 'status' ? facts.data : null;
  if (!data || facts.status !== 'success') return 'לא ניתן לאמת כעת את מצב Jessica. לא בוצעה פעולה במכשיר.';
  const health = facts.data && 'health' in facts.data ? facts.data.health : [];
  const reports = (name: string, value: string) => health.some(item =>
    item.name === name && 'availability' in item && item.availability === 'available' && item.value === value);
  // Dreame also maps dock washing to HA's cleaning state.
  const state = data.state === 'cleaning' && !data.activeSegments?.length &&
    reports('chargingStatus', 'charging') && reports('taskStatus', 'completed')
    ? 'בטעינה. המשימה מסומנת כהושלמה ואין דיווח על חדר פעיל. ייתכן שמתבצעת שטיפת מטליות בעמדה'
    : data.state;
  return `מצב Jessica: ${state}; סוללה: ${data.batteryLevel === null ? 'לא ידוע' : `${data.batteryLevel}%`}. לפי נתוני Home Assistant שנקראו ${formatUserDatetime(data.observedAt, 'Asia/Jerusalem', { now })}.`;
}
/** Live custody establishes provenance; domain facts establish response claims. */
export function renderJessicaDomainResult(raw: AnyDomainResult, options: { language: 'en' | 'he'; now?: string }): Presentation {
  const value = validateDomainResultEnvelope(raw);
  // Native Response preparation re-renders the action entry's start facts;
  // neither Main wording nor docked/completed observations prove completion.
  if (value.domain === 'jessica-vacuum' && value.executionMode === 'deterministic' && ['clean','pause','stop','dock','resume'].includes(value.operation ?? '') &&
    options.language === 'he' && value.pendingContext === null && !value.warnings.length && !value.evidence.gaps.length) {
    try {
      // The retained action witness owns Plan-dependent semantic validation.
      // Presentation decodes its validated facts without inventing a second Plan.
      let action = readDomainFactsData(value.facts.data).value;
      let roomLabels: unknown;
      if (value.operation === 'clean' && value.outcome.status === 'success' && plain(action)) {
        const { roomLabels: labels, ...result } = action;
        roomLabels = labels;
        action = result;
      }
      const facts = decode(ResultSchema, { schemaVersion: value.domainSchemaVersion, domain: value.domain, operation: value.operation,
        status: value.outcome.status, verified: value.facts.verified, data: action,
        warnings: value.warnings, error: value.failures.domain, pendingContext: null }, 'start_presentation_invalid');
      if (facts.status === 'success') {
        const data = facts.data;
        if (!data || !('appliedSettings' in data) || !facts.verified || data.dispatch !== 'accepted' ||
          (facts.operation === 'clean' ? data.outcome !== 'started' || (!data.rooms.length && !data.observation?.homeTask) :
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
  if (value.domain !== 'jessica-vacuum' || value.operation !== 'status' ||
    value.effects.status !== 'none' || value.warnings.length || value.uncertainty.length || value.evidence.gaps.length ||
    value.pendingContext !== null || value.content?.state !== 'usable' || value.content.language !== options.language ||
    !['success', 'failure'].includes(value.outcome.status)) return unsupported('unsupported_domain_presentation');
  try {
    if (!options.now || !Number.isFinite(Date.parse(options.now))) return unsupported('status_presentation_clock_required');
    const facts = validateResult({ schemaVersion: value.domainSchemaVersion, domain: value.domain, operation: value.operation,
      status: value.outcome.status, verified: value.facts.verified, data: readDomainFactsData(value.facts.data).value, warnings: value.warnings,
      error: value.failures.domain, pendingContext: value.pendingContext }, null, new Date(options.now));
    if (options.language === 'en') return renderJessicaPresentation(facts, 'en');
    return rendered(renderJessicaStatusText(facts, new Date(options.now)));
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
  if (p.suction) parts.push('בעוצמת שאיבה ' + { quiet:'שקטה', standard:'רגילה', strong:'חזקה', turbo:'מקסימלית' }[p.suction]);
  if (p.wetness) parts.push('ברמת רטיבות ' + p.wetness);
  if (p.route) parts.push(p.route === 'standard' ? 'במסלול רגיל' : 'במסלול מהיר');
  if (p.repeats) parts.push(['בסבב אחד','בשני סבבים','בשלושה סבבים'][p.repeats-1]!);
  const wash = p.wash;
  if (wash) parts.push('עם שטיפת מטליות ' + (wash.by === 'room' ? 'אחרי כל חדר' :
    wash.by === 'area' ? (wash.area ? `כל ${wash.area} מ״ר` : 'לפי שטח') :
      (wash.minutes ? `כל ${wash.minutes} דקות` : 'לפי זמן')));
  return parts.length ? ' ' + hebrewList(parts) : '';
}
/** Carry only the approved display names and their bindings across Response preparation. */
export function startRoomLabels(rooms: readonly Registry['rooms'][number][]) {
  return rooms.map(room => ({ slug: room.slug, segmentId: room.segmentId, label: roomName(room) }));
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
  // Order and pass counts are plans, not observations of later progress.
  const planned = p?.ordered || p?.repeats || p?.profiles?.some(item => item.settings.repeats);
  const start = (planned ? 'התחלתי לנקות. לפי התכנון אנקה ' : 'התחלתי לנקות ') + target + (p && !p.profiles ? cleaningOptions(p) : '') + '.';
  if (!p) return start;
  if (p.lifetime === 'persistent') return start + ' שמרתי את ההגדרות.';
  const names = { mode:'מצב הניקוי', suction:'עוצמת השאיבה', wetness:'רמת הרטיבות', route:'מסלול הניקוי',
    repeats:'מספר הסבבים', sequence:'סדר החדרים', frequency:'תדירות שטיפת המטליות',
    area:'תדירות שטיפת המטליות', time:'תדירות שטיפת המטליות' };
  const changed = data.profileChanges?.filter(c => c.status === 'verified') ?? [];
  if (!changed.length) return start;
  const fields = [...new Set(changed.map(c => names[c.key]))];
  return start + (fields.length === 1 && changed.every(c => c.segment === null)
    ? ` בסיום אחזיר את ${fields[0]} להגדרה הקודמת.` : ' בסיום אחזיר את ההגדרות ששיניתי למצבן הקודם.');
}
/** The deterministic action entry supplies domain-validated start facts only. */
export function renderJessicaStartText(value: import('./results.js').Result, roomLabels: unknown = []): string {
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
    const labels = { mode:'מצב ניקוי', suction:'עוצמת שאיבה', wetness:'רטיבות', route:'מסלול', repeats:'חזרות',
      sequence:'סדר חדרים', frequency:'תדירות שטיפת מטליות', area:'שטח לשטיפה', time:'זמן לשטיפה' };
    const changes = value.data.profileChanges.map(f => labels[f.key] +
      (f.segment === null ? '' : ' בחדר ' + f.segment) + ' (' + (f.status === 'verified' ? 'שינוי אומת' : 'שינוי אפשרי') + ')');
    return 'תחילת הניקוי לא אומתה. יש לבדוק את ההגדרות הבאות לפני ניסיון נוסף — ' + changes.join(', ') + '. המצב הנוכחי לא אומת.';
  }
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
    if (language !== 'he' || raw.verified !== false || raw.error !== null || !plain(data) || Object.keys(data).sort().join(',') !== 'candidates,question' || !text(data.question) || !Array.isArray(data.candidates) || !plain(raw.pendingContext)) return unsupported();
    return rendered(data.question, raw.pendingContext);
  }
  if (raw.status === 'failure') return language === 'en' && raw.operation === 'clean' && raw.verified === false && data === null && plain(raw.error) && raw.error.sideEffects === 'possible' && raw.error.retryMode === 'reconcile' ?
    rendered("I couldn't verify whether Jessica started cleaning. The command may have had an effect, so I won't retry it before checking the current state.") : unsupported();
  if (raw.status !== 'success' || raw.verified !== true || !plain(data)) return unsupported('unverified_result');
  const clean = Array.isArray(raw.warnings) && !raw.warnings.length && raw.error === null && raw.pendingContext === null;
  if (raw.operation === 'status' && language === 'en' && clean && data.kind === 'status' && data.state === 'docked' && typeof data.batteryLevel === 'number' && Number.isSafeInteger(data.batteryLevel) && data.batteryLevel >= 0 && data.batteryLevel <= 100) return rendered(`Jessica is docked with ${data.batteryLevel}% battery.`);
  if (raw.operation === 'rooms' && language === 'he' && clean && data.kind === 'rooms' && Array.isArray(data.rooms) && data.rooms.length > 0) {
    const labels: string[] = [];
    for (const room of data.rooms) { if (!plain(room) || !text(room.label) || typeof room.enabled !== 'boolean') return unsupported(); labels.push(`${room.label.trim()} (${room.enabled ? 'פעיל' : 'לא פעיל'})`); }
    return rendered(`החדרים במפה: ${labels.join(', ')}.`);
  }
  if (raw.operation === 'clean' && language === 'he' && clean && data.outcome === 'started' && data.dispatch === 'accepted' && Array.isArray(data.rooms) && data.rooms.length === 1 && text(data.rooms[0])) return rendered('הניקוי בחדר שביקשת התחיל.');
  if (raw.operation === 'maintenance' && language === 'en' && data.kind === 'maintenance' && Array.isArray(data.items) && data.items.length === 1 &&
    plain(data.items[0]) && data.items[0].name === 'main_brush_remaining' && typeof data.items[0].value === 'number' && Number.isFinite(data.items[0].value) && data.items[0].unit === '%' &&
    Array.isArray(raw.warnings) && raw.warnings.length === 1 && plain(raw.warnings[0]) && raw.warnings[0].code === 'PARTIAL_HEALTH_DATA' && raw.warnings[0].message === 'Dustbin sensor data is unavailable' && raw.error === null && raw.pendingContext === null) return rendered(`The main brush has ${data.items[0].value}% remaining. Warning: dustbin sensor data is unavailable.`);
  return unsupported();
}
