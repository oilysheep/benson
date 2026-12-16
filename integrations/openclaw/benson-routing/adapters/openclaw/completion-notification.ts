import { isDeepStrictEqual } from 'node:util';
import { getGlobalHookRunner } from 'openclaw/plugin-sdk/plugin-runtime';
import type { sendDurableMessageBatch } from 'openclaw/plugin-sdk/channel-outbound';
import { assertion, fail, freeze } from '../../core/value.js';
import type { CompletionReceipt, NotificationGrant, OperationCorrelation, OperationState, CompletionClaim } from '../../../../../agents/jessica-vacuum/lib/operation-state.js';

import type { DomainNotification } from '../../core/contracts.js';

type DurableSend = typeof sendDurableMessageBatch;
function checkOutboundHooks() {
  const hooks = getGlobalHookRunner();
  if (!hooks || hooks.hasHooks('message_sending') || hooks.hasHooks('reply_payload_sending'))
    fail('notification_outbound_hooks_unqualified');
}

/** The durable grant CAS is the single permission to call native for this
 * business identity. An exception after that boundary requires reconciliation. */
export function createCompletionNotificationDelivery(deps: {
  cfg: Parameters<DurableSend>[0]['cfg']; signal: AbortSignal;
}) {
  const deliver = createNotificationDelivery(deps);
  return async (state: OperationState, binding: OperationCorrelation, claim: CompletionClaim,
    raw: NotificationGrant, assertAuthorized: () => void) => {
    const grant = freeze(structuredClone(raw));
    return deliver(grant.notification, assertAuthorized,
      guard => state.commitNotification(binding, claim, grant, guard),
      (receipt,guard) => state.archiveDelivery(grant, receipt, guard));
  };
}

export function createNotificationDelivery(deps: {cfg: Parameters<DurableSend>[0]['cfg']; signal:AbortSignal}) {
  return async (notification: DomainNotification, assertAuthorized: () => void,
    commit: (guard:()=>void)=>Promise<boolean>, archive: (receipt:CompletionReceipt, guard:()=>void)=>Promise<void>) => {
    const { channel, accountId, target: to } = notification.route;
    const current = () => {
      deps.signal.throwIfAborted();
      checkOutboundHooks();
      assertion(assertAuthorized(), 'notification_authority_async');
    };
    if (channel !== 'whatsapp' || !/^\+[1-9]\d{7,14}$/.test(to)) fail('notification_private_route_required');
    const { sendDurableMessageBatch } = await import('openclaw/plugin-sdk/channel-outbound');
    current();
    if (!await commit(current)) return false;
    current();
    let intentId: string | undefined;
    const result = await sendDurableMessageBatch({ cfg: deps.cfg, channel, accountId, to, payloads: [{ text: notification.content }],
      durability: 'required', signal: deps.signal,
      onDeliveryIntent(intent) {
        current();
        if (!isDeepStrictEqual(intent.renderedBatch?.payloads, [{ text: notification.content }]) ||
            intentId || !intent.id || intent.channel !== channel || intent.accountId !== accountId ||
            intent.to !== to || intent.durability !== 'required') fail('notification_native_intent_mismatch');
        intentId = intent.id;
      } });
    if (!intentId || result.status !== 'sent' || result.deliveryIntent?.id !== intentId ||
        result.deliveryIntent.channel !== channel || result.deliveryIntent.accountId !== accountId || result.deliveryIntent.to !== to ||
        result.deliveryIntent.queuePolicy !== 'required' ||
        result.results.length !== 1 || result.receipt.platformMessageIds.length !== 1 ||
        !result.receipt.primaryPlatformMessageId || result.receipt.primaryPlatformMessageId !== result.receipt.platformMessageIds[0] ||
        result.results[0]?.messageId !== result.receipt.primaryPlatformMessageId || result.results[0].channel !== channel)
      fail('notification_native_delivery_unconfirmed');
    await archive({ identity: notification.identity, intentId, messageId: result.receipt.primaryPlatformMessageId,
      sentAt: result.receipt.sentAt }, () => deps.signal.throwIfAborted());
    return true;
  };
}
