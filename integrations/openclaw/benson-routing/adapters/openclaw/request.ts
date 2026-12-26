import { parseAgentSessionKey } from 'openclaw/plugin-sdk/routing';
import { resolveRoute, type IdentityContract } from '../../../../../agents/reminder-service/lib/identity.js';
import { createMainRequestAdmissionController, MAX_CLASSIFIER_REQUEST_BYTES } from '../../core/request-control.js';
import { fail, plain, identifier } from '../../core/value.js';
import { ingressInputId, ingressTextHash, type ConversationBinding, type IngressOrigin } from '../../core/conversation-context.js';

// WhatsApp retains the original media kind even when no file was materialized.
// This metadata may only suppress a blank turn. It never grants admission.
function isWhatsAppImage(ctx: Record<string, unknown>): boolean {
  const entries = ctx.ChannelStructuredContext;
  if (!Array.isArray(entries)) return false;
  const media = entries.filter(entry => plain(entry) && entry.type === 'media');
  return media.length === 1 && media[0].source === 'whatsapp' && plain(media[0].payload) && media[0].payload.kind === 'image';
}

/** The existing WhatsApp bridge supplies native contexts, never model arguments.
 * Entry admission retires with execution; delivery independently rechecks the
 * retained source and canonical identity through assertSourceCurrent. */
export function createNativeMainRequestAdmission(identities: IdentityContract, original: unknown, nativeCurrent: () => void) {
  if (!plain(original)) fail('native_request_context_invalid');
  const fields = ['Provider', 'Surface', 'AccountId', 'SenderId', 'From', 'To', 'MessageSid', 'SessionKey', 'RawBody'];
  for (const name of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(original, name);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('native_request_context_invalid');
    const value: unknown = descriptor.value;
    if (name !== 'RawBody' && !identifier(value)) fail('native_request_context_invalid');
  }
  const captured = Object.freeze(Object.fromEntries(fields.map(name => [name, original[name]])));
  const body = captured.RawBody;
  if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > MAX_CLASSIFIER_REQUEST_BYTES) fail('native_request_context_invalid');
  const text = (name: string) => {
    const value = captured[name];
    if (typeof value !== 'string' || !value.trim()) fail('native_request_context_invalid');
    return value;
  };
  const authorize = () => {
    if (text('Provider') !== 'whatsapp' || text('Surface') !== 'whatsapp' || text('AccountId') !== identities.accountId)
      fail('native_request_route_invalid');
    const route = resolveRoute(identities, { channel: 'whatsapp', accountId: identities.accountId,
      to: text('From'), senderId: text('SenderId') });
    if (!route) fail('native_request_requester_untrusted');
    // Parse only the actual native session; never default an invalid key to Main
    // or replace OpenClaw's selected route with a second routing implementation.
    if (parseAgentSessionKey(text('SessionKey'))?.agentId !== 'main') fail('native_request_non_main_route');
    return route;
  };
  const route = Object.freeze(authorize()), requestId = text('MessageSid'), sessionKey = text('SessionKey');
  const captionless = !body.trim();
  if (captionless && (route.sourceType !== 'private' || !isWhatsAppImage(original))) fail('native_request_context_invalid');
  const sourceBinding: ConversationBinding = Object.freeze({ conversationRef: sessionKey, channel: 'whatsapp',
    accountId: identities.accountId, kind: route.sourceType === 'group' ? 'group' : 'direct',
    peerId: route.sourceId, threadId: null, requesterId: route.senderId });
  const origin: IngressOrigin = Object.freeze({ version: '2', kind: 'native-ingress', binding: sourceBinding,
    messageId: requestId, inputId: ingressInputId(sourceBinding, requestId), textHash: ingressTextHash(body) });
  let finalContext: Record<string, unknown> | undefined;
  const assertSourceCurrent = () => {
    nativeCurrent();
    if (!finalContext) fail('native_request_handoff_unavailable');
    for (const name of fields) if (original[name] !== captured[name] || finalContext[name] !== captured[name])
      fail('native_request_source_changed');
    const current = authorize();
    if (current.requesterId !== route.requesterId || current.sourceId !== route.sourceId ||
        current.sourceType !== route.sourceType || current.senderId !== route.senderId) fail('native_request_identity_changed');
  };
  const controller = createMainRequestAdmissionController({ assertCurrent: assertSourceCurrent,
    authorize: () => ({ requesterId: authorize().requesterId, targetAgentId: 'main' }) });
  let admission: ReturnType<typeof controller.admit> | undefined;
  return Object.freeze({
    requestId, sessionKey, route, origin, request: body,
    admit(context: unknown) {
      if (finalContext || !plain(context)) fail('native_request_handoff_invalid');
      finalContext = context;
      if (captionless) {
        assertSourceCurrent();
        if (!isWhatsAppImage(original) || !isWhatsAppImage(context)) fail('native_request_source_changed');
        return null;
      }
      admission = controller.admit({ schemaVersion: 1, kind: 'candidate', reason: null,
        requestId, sessionKey, request: body });
      return admission;
    },
    assertCurrent() { controller.assertCurrent(admission); },
    assertSourceCurrent,
    retire() { controller.retire(); },
  });
}
