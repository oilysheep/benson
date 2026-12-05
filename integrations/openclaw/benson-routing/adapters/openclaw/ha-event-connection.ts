import type { SourceInput } from '../../core/contracts.js';
import type { GrantedSourceDependencies } from '../../core/request-control.js';
import { boundedCopy, fail, identifier, plain, synchronous } from '../../core/value.js';
import { HA_DREAME_TASK_EVENT, MAX_HA_EVENT_BYTES, reportHaEventDiagnostic, type HaEventConnection,
  type HaEventDiagnosticCode, type HaEventDiagnostics } from './ha-event-service.js';

/** Fresh socket; install listeners synchronously before delivering protocol
 * traffic. The host owns endpoint/TLS selection; this module never opens one. */
export interface HaEventSocket {
  listen(handlers: { message(data: unknown): void; close(): void; error(): void }): () => void;
  send(frame: string): void;
  close(): void;
}
type Custody = { current(): void; subscribed(): void; close(): void };

/** Unregistered, single-connection protocol adapter. All I/O and authority
 * acquisition are injected; authentication never manufactures a Benson grant. */
export function createHaEventConnector(deps: {
  sourceRef: string; domain: SourceInput['domain']; subscriptionId: number; handshakeTimeoutMs: number;
  scope?: 'read' | 'notify';
  assertAuthorityCurrent?: () => void;
  includeJessicaCompletion?: true;
  observeServiceCall?: (event: unknown) => void;
  createSocket(signal: AbortSignal): HaEventSocket;
  readCredential(signal: AbortSignal): Promise<string>;
  readAuthority: GrantedSourceDependencies['readAuthority'];
  diagnose?: HaEventDiagnostics;
}) {
  const { sourceRef, domain, subscriptionId, handshakeTimeoutMs, createSocket, readCredential, readAuthority } = deps;
  const scope = deps.scope ?? 'read'; // Existing read-only assembly stays read-only.
  const completionId = deps.includeJessicaCompletion ? subscriptionId + 1 : undefined;
  const serviceId = deps.observeServiceCall ? subscriptionId + 2 : undefined;
  if (!identifier(sourceRef) || !Number.isSafeInteger(subscriptionId) || subscriptionId < 1 ||
      (completionId !== undefined && (domain !== 'jessica-vacuum' || scope !== 'notify' || !Number.isSafeInteger(completionId))) ||
      (serviceId !== undefined && (completionId === undefined || !Number.isSafeInteger(serviceId))) ||
      !['read', 'notify'].includes(scope) || !Number.isSafeInteger(handshakeTimeoutMs) || handshakeTimeoutMs < 1 || handshakeTimeoutMs > 2_147_483_647) fail('ha_connection_binding_invalid');
  const subscriptions = [{ id: subscriptionId, event: 'state_changed' }];
  if (completionId !== undefined) subscriptions.push({ id: completionId, event: HA_DREAME_TASK_EVENT });
  if (serviceId !== undefined) subscriptions.push({ id: serviceId, event: 'call_service' });
  let active: Custody | undefined;
  return Object.freeze({
    readAuthority(input: Parameters<GrantedSourceDependencies['readAuthority']>[0]) {
      try {
        if (!active) fail('ha_connection_retired');
        active.subscribed();
        if (input.schemaVersion !== 1 || input.source.type !== 'ha' || input.source.ref !== sourceRef ||
            input.domain !== domain || input.scope !== scope) fail('ha_connection_grant_binding_invalid');
        // The existing Request Controller validates the returned GrantSchema,
        // input ID, scope, identity/revision, expiry and live revocation state.
        return synchronous(readAuthority(input), 'source_authority_must_be_synchronous');
      } catch {
        reportHaEventDiagnostic(deps.diagnose, 'connector_grant_rejected');
        active?.close(); throw new Error('ha_connection_grant_unavailable');
      }
    },
    connect(signal: AbortSignal): Promise<HaEventConnection> {
      if (active) fail('ha_connection_already_open');
      let phase: 'greeting' | 'credential' | 'auth' | 'authenticated' | 'subscribing' | 'subscribed' | 'retired' = 'greeting';
      const abort = new AbortController();
      let socket: HaEventSocket | undefined, detach: (() => void) | undefined;
      let receive: ((frame: string) => void) | undefined, gap: (() => void) | undefined;
      let acknowledged = 0;
      let resolveReady!: (connection: HaEventConnection) => void, rejectReady!: (error: Error) => void;
      let resolveSubscription: ((unsubscribe: () => void) => void) | undefined, rejectSubscription: ((error: Error) => void) | undefined;
      const ready = new Promise<HaEventConnection>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
      const custody: Custody = {
        current() {
          if (active !== custody || abort.signal.aborted || signal.aborted || phase === 'retired') fail('ha_connection_retired');
          synchronous(deps.assertAuthorityCurrent?.(), 'ha_connection_authority_async');
        },
        subscribed() { custody.current(); if (phase !== 'subscribed') fail('ha_subscription_unavailable'); },
        close() { retire(false); },
      };
      active = custody;
      function retire(notify: boolean, reason: HaEventDiagnosticCode = 'connector_closed') {
        if (phase === 'retired') return;
        phase = 'retired';
        reportHaEventDiagnostic(deps.diagnose, reason);
        if (active === custody) active = undefined;
        clearTimeout(timer); signal.removeEventListener('abort', onAbort); abort.abort();
        try { detach?.(); } catch { /* Retired custody remains authoritative. */ }
        try { socket?.close(); } catch { /* No replay or second close attempt. */ }
        rejectReady(new Error('ha_connection_unavailable'));
        rejectSubscription?.(new Error('ha_subscription_unavailable'));
        if (notify) { try { gap?.(); } catch { /* Already retired and closed. */ } }
      }
      const onAbort = () => retire(true, 'connector_signal_abort');
      const timer = setTimeout(() => retire(true, 'connector_handshake_timeout'), handshakeTimeoutMs);
      const connection = Object.freeze<HaEventConnection>({
        sourceRef, subscriptionId, ...(completionId === undefined ? {} : { completionSubscriptionId: completionId }),
        assertCurrent: custody.current,
        subscribe(eventType, onEvent, onGap) {
          custody.current();
          if (eventType !== 'state_changed' || phase !== 'authenticated') { retire(true, 'connector_subscribe_rejected'); return Promise.reject(new Error('ha_subscription_unavailable')); }
          receive = onEvent; gap = onGap; phase = 'subscribing';
          const pending = new Promise<() => void>((resolve, reject) => { resolveSubscription = resolve; rejectSubscription = reject; });
          try { socket!.send(JSON.stringify({ id: subscriptionId, type: 'subscribe_events', event_type: eventType })); }
          catch { retire(true, 'connector_send_failed'); }
          return pending;
        },
        close: custody.close,
      });
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        custody.current();
        socket = synchronous(createSocket(abort.signal), 'ha_socket_must_be_synchronous');
        const remove = socket.listen({ close: () => retire(true, 'connector_socket_close'), error: () => retire(true, 'connector_socket_error'), message(data) {
          let failure: HaEventDiagnosticCode = 'connector_current_failed';
          try {
            custody.current();
            failure = 'connector_frame_bytes';
            if (typeof data !== 'string' || Buffer.byteLength(data, 'utf8') > MAX_HA_EVENT_BYTES) fail('ha_protocol_frame_invalid');
            failure = 'connector_frame_json';
            const parsed: unknown = JSON.parse(data);
            failure = 'connector_frame_bounds';
            const frame = boundedCopy(parsed);
            failure = 'connector_sequence';
            if (!plain(frame)) fail('ha_protocol_frame_invalid');
            if (phase === 'greeting' && frame.type === 'auth_required') {
              phase = 'credential';
              Promise.resolve().then(() => { custody.current(); return readCredential(abort.signal); }).then(credential => {
                custody.current();
                if (phase !== 'credential' || typeof credential !== 'string' || !credential.trim()) fail('ha_auth_unavailable');
                phase = 'auth'; socket!.send(JSON.stringify({ type: 'auth', access_token: credential.trim() }));
              }).catch(() => retire(true, 'connector_credential_failed'));
            } else if (phase === 'auth' && frame.type === 'auth_ok') {
              phase = 'authenticated'; reportHaEventDiagnostic(deps.diagnose, 'connector_authenticated'); resolveReady(connection);
            } else if (phase === 'subscribing' && frame.type === 'result' &&
                frame.id === subscriptions[acknowledged]?.id && frame.success === true && frame.result === null) {
              const next = subscriptions[++acknowledged];
              if (next) {
                failure = 'connector_send_failed';
                socket!.send(JSON.stringify({ id: next.id, type: 'subscribe_events', event_type: next.event }));
              } else {
                phase = 'subscribed'; clearTimeout(timer); reportHaEventDiagnostic(deps.diagnose, 'connector_subscribed'); resolveSubscription!(custody.close);
              }
            } else if ((phase === 'subscribing' || phase === 'subscribed') && frame.type === 'event') {
              const bound = subscriptions.slice(0, acknowledged).find(subscription => subscription.id === frame.id);
              if (!bound) fail('ha_protocol_sequence_invalid');
              if (phase === 'subscribing' || bound.id === serviceId) {
                if (!plain(frame.event) || frame.event.event_type !== bound.event) fail('ha_protocol_sequence_invalid');
                if (phase === 'subscribed') {
                  failure = 'connector_receive_failed';
                  synchronous(deps.observeServiceCall!(frame.event), 'ha_service_observer_async');
                }
                return;
              }
              failure = 'connector_receive_failed'; receive!(data);
            } else fail('ha_protocol_sequence_invalid');
          } catch { retire(true, failure); }
        } });
        if (abort.signal.aborted) remove(); else detach = remove;
      } catch { retire(true, 'connector_open_failed'); }
      return ready;
    },
  });
}
