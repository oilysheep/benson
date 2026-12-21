import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import { normalizePluginsConfig, resolveEffectiveEnableState } from 'openclaw/plugin-sdk/plugin-config-runtime';
import { getGlobalHookRunner } from 'openclaw/plugin-sdk/plugin-runtime';
import { assertion, fail, identifier, plain } from '../../core/value.js';
import type { DeliveryEvidence } from '../../../../../agents/jessica-vacuum/lib/operation-state.js';
import type { DomainNotification } from '../../core/contracts.js';

type NativeAdapter = Awaited<ReturnType<OpenClawPluginApi['runtime']['channel']['outbound']['loadAdapter']>>;
type DeliveryHost = {
  runtime: OpenClawPluginApi['runtime'];
  signal: AbortSignal;
};

// Only the pinned adapter can qualify. The registered host wraps sendText.
// Its SDK assertion must reach the serialized socket inside the Plugin.
const notice = Symbol.for('benson.whatsapp.notice.2026.10.10');
export async function loadNotificationSender(runtime: DeliveryHost['runtime']) {
  const adapter = await runtime.channel.outbound.loadAdapter('whatsapp'), sendText = adapter?.sendText;
  const tag = Symbol.for('benson.whatsapp.socket.2026.10.10');
  if (!adapter || !sendText || adapter.deliveryMode !== 'gateway' ||
      Object.getOwnPropertyDescriptor(adapter,notice)?.value !== tag)
    fail('notification_handoff_unqualified');
  return {adapter,sendText,tag};
}

// Channel policy and exact target must still agree for both live notifications
// and the minimal, separately authorized private history disclosure.
function currentNotificationRoute(runtime:DeliveryHost['runtime'],
  adapter:NativeAdapter,
  {channel,accountId,target:to}:DomainNotification['route']) {
  if (channel !== 'whatsapp' || !/^\+[1-9]\d{7,14}$/.test(to)) fail('notification_private_route_required');
  const hooks = getGlobalHookRunner();
  if (!hooks || hooks.hasHooks('message_sending') || hooks.hasHooks('reply_payload_sending'))
    fail('notification_outbound_hooks_unqualified');
  const cfg = runtime.config.current({clone:true});
  const wa = cfg.channels?.whatsapp;
  const plugins = normalizePluginsConfig(cfg.plugins);
  if (!resolveEffectiveEnableState({id:channel,origin:'bundled',config:plugins}).enabled ||
      !plain(wa) || wa.enabled === false) fail('notification_channel_unavailable');
  const account = plain(wa.accounts) ? wa.accounts[accountId] : undefined;
  if (!plain(account) && (accountId !== 'default' || wa.accounts !== undefined) ||
      plain(account) && (account.enabled === false || account.dmPolicy === 'disabled'))
    fail('notification_account_unavailable');
  const allow = plain(account) && account.allowFrom !== undefined ? account.allowFrom : wa.allowFrom;
  if (wa.dmPolicy === 'disabled' || !Array.isArray(allow) || (!allow.includes(to) && !allow.includes('*')) || !allow.every(id => typeof id === 'string'))
    fail('notification_channel_policy_unavailable');
  const route = adapter?.resolveTarget?.({cfg, accountId, to, allowFrom:allow});
  if (!route?.ok || route.to !== to) fail('notification_route_unqualified');
  return cfg;
}

/** A single live native handoff. The pinned deferred queue cannot recheck a
 * Jessica grant or invalidate a superseded episode at recovery. Never enqueue
 * this payload, including after a missing platform acknowledgement. */
export function createNotificationDelivery({runtime, signal}: DeliveryHost) {
  return async (notification: DomainNotification, assertAuthorized: () => void,
    commit: (guard:()=>void)=>Promise<boolean>, archive: (receipt:DeliveryEvidence | null, guard:()=>void)=>Promise<void>) => {
    const { channel, accountId, target: to } = notification.route, text = notification.content;
    if (channel !== 'whatsapp') fail('notification_private_route_required');
    const {adapter,sendText,tag} = await loadNotificationSender(runtime);
    const current = () => {
      signal.throwIfAborted();
      if (adapter.sendText !== sendText || Object.getOwnPropertyDescriptor(adapter,notice)?.value !== tag)
        fail('notification_handoff_unqualified');
      const cfg = currentNotificationRoute(runtime,adapter,notification.route);
      if (adapter.textChunkLimit !== undefined && text.length > adapter.textChunkLimit ||
          adapter.sanitizeText && adapter.sanitizeText({cfg, accountId, text, payload:{text}}) !== text)
        fail('notification_handoff_unqualified');
      assertion(assertAuthorized(), 'notification_authority_async');
      return cfg;
    };
    const guard = () => { current(); };
    guard();
    if (!await commit(guard)) return 'suppressed' as const;
    const cfg = current();
    let attemptedJid:string | undefined, refused: {reason:unknown} | undefined;
    // The pinned Plugin supplies the exact private destination after checking
    // both directions of any native LID mapping. Never infer it from a receipt.
    const assertDirectAdapterHandoff = Object.defineProperty((jid?:string) => {
      try {
        if (attemptedJid || refused) fail('notification_already_attempted');
        if (!jid || jid !== to.slice(1)+'@s.whatsapp.net' && !/^\d+@lid$/.test(jid)) fail('notification_destination_unbound');
        guard();
        attemptedJid = jid;
      } catch (error) { refused = {reason:error}; throw error; }
    },tag,{value:true});
    let receipt: DeliveryEvidence | null = null;
    try {
      const result = await sendText.call(adapter, {cfg,accountId,to,text,signal,assertDirectAdapterHandoff});
      const jid = attemptedJid;
      if (!jid) refused ??= {reason:new Error('Jessica socket admission missing')};
      if (result.channel !== undefined && result.channel !== channel ||
          result.toJid !== undefined && result.toJid !== jid ||
          result.target && result.target.id !== to && result.target.id !== jid)
        receipt = {identity:notification.identity,conflict:'destination',observedAt:Date.now()};
      else if (jid && !refused && result.channel === channel && !result.outcome && identifier(result.messageId) && result.messageId.trim() &&
          result.messageId !== 'unknown' && result.toJid === jid)
        receipt = { identity:notification.identity, messageId:result.messageId, sentAt:Date.now() };
    } catch {
      // Only the native send is ambiguous. Authority, custody and archival
      // errors remain hard failures, never a reason to replay the grant.
    }
    await archive(receipt, () => signal.throwIfAborted());
    if (refused) throw refused.reason;
    if (receipt && 'conflict' in receipt) fail('notification_destination_conflict');
    return receipt ? 'confirmed' as const : 'unknown' as const;
  };
}
