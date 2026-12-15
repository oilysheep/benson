import { createHash } from 'node:crypto';
import type { OpenClawPluginService } from 'openclaw/plugin-sdk/plugin-entry';
import type { DomainResult } from '../../core/contracts.js';
import { initializeEventRoutes, type EventDefinition } from '../../core/request-control.js';
import { assertion, boundedCopy, fail, freeze, identifier, MAX_BYTES, MAX_RESPONSE_RESULTS, plain } from '../../core/value.js';

// Raw transport budget, independent of the Controller's 8KiB request budget.
export const MAX_HA_EVENT_BYTES = MAX_BYTES;
export const HA_DREAME_TASK_EVENT = 'dreame_vacuum_task_status';
/** Closed, payload-free categories. Diagnostics never confer custody or alter
 * retirement; callers may retain elapsed time alongside these codes. */
export type HaEventDiagnosticCode =
  | 'host_socket_error' | 'host_payload_limit' | 'host_socket_close' | 'host_send_failed'
  | 'host_binary_frame' | 'host_frame_type' | 'host_frame_bytes'
  | 'host_grant_expired' | 'host_startup_timeout' | 'host_revoked' | 'host_caller_abort' | 'host_connect_failed'
  | 'connector_grant_rejected' | 'connector_closed' | 'connector_signal_abort' | 'connector_handshake_timeout'
  | 'connector_socket_close' | 'connector_socket_error' | 'connector_subscribe_rejected' | 'connector_send_failed'
  | 'connector_current_failed' | 'connector_frame_bytes' | 'connector_frame_json' | 'connector_frame_bounds'
  | 'connector_sequence' | 'connector_receive_failed' | 'connector_credential_failed' | 'connector_open_failed'
  | 'connector_authenticated' | 'connector_subscribed'
  | 'service_transport_gap' | 'service_current_failed' | 'service_frame_bytes' | 'service_frame_json'
  | 'service_frame_bounds' | 'service_frame_shape' | 'service_domain_failed' | 'service_observer_failed'
  | 'service_start_failed' | 'service_stop';
export type HaEventDiagnostics = (code: HaEventDiagnosticCode) => void;
export function reportHaEventDiagnostic(report: HaEventDiagnostics | undefined, code: HaEventDiagnosticCode): void {
  if (!report) return;
  // Finish the synchronous lifecycle transition before an observer can reenter.
  queueMicrotask(() => {
    try { void Promise.resolve(report(code)).catch(() => {}); }
    catch { /* Diagnostic failure must not change admission or cleanup. */ }
  });
}
export interface HaEventConnection {
  readonly sourceRef: string;
  readonly subscriptionId: number;
  readonly completionSubscriptionId?: number;
  assertCurrent(): void;
  subscribe(eventType: 'state_changed', receive: (frame: string) => void, gap: () => void): Promise<() => void>;
  close(): void;
}
interface ServiceState { diagnose?: HaEventDiagnostics | undefined; abort: AbortController; connection?: HaEventConnection; unsubscribe?: () => void; accepting: boolean; closed: boolean; pending?: 'read' | 'notify' | undefined }
/** Native service boundary. Synchronous intake retains evidence before dispatch. A transport gap latches all admission closed; no reconnect/replay occurs. */
export type HaEventOptions = {
  sourceRef: string; entries: readonly EventDefinition[];
  connect(signal: AbortSignal): Promise<HaEventConnection>;
  observe(result: DomainResult): void;
  retire?(id: string): void;
  onSubscribed?(signal: AbortSignal, assertCurrent: () => void): Promise<void>;
  diagnose?: HaEventDiagnostics;
};
export function createHaEventService(options: HaEventOptions | (() => HaEventOptions)): OpenClawPluginService {
  let active: ServiceState | undefined;
  const close = (state: ServiceState) => {
    if (state.connection && !state.closed) { state.closed = true; state.connection.close(); }
  };
  return {
    id: 'benson-ha-event-ingress',
    async start(context) {
      if (active) fail('ha_service_already_started');
      const deps = typeof options === 'function' ? options() : options;
      if (!identifier(deps.sourceRef)) fail('ha_source_binding_invalid');
      const state: ServiceState = { abort: new AbortController(), accepting: false, closed: false };
      state.diagnose = deps.diagnose;
      const current = () => {
        state.abort.signal.throwIfAborted();
        if (active !== state || !state.accepting || !state.connection || state.connection.sourceRef !== deps.sourceRef) fail('ha_source_retired');
        assertion(state.connection.assertCurrent(), 'ha_source_custody_must_be_synchronous');
      };
      const gap = (code: HaEventDiagnosticCode = 'service_transport_gap') => {
        if (state.abort.signal.aborted) return;
        state.accepting = false;
        reportHaEventDiagnostic(deps.diagnose, code);
        state.abort.abort(); close(state);
        if (active === state) context.serviceHealth?.reportFailure(new Error('ha_event_gap_reconciliation_required'));
      };
      const latest = new Map<string, () => void>();
      const domainFailure = (id:string) => {
        if (!deps.retire) fail('ha_event_domain_failed');
        deps.retire(id);
        for (const key of latest.keys()) if (key === id || key.startsWith(id + '\0')) latest.delete(key);
        current(); // A lost transport or the last retired grant closes the service.
        reportHaEventDiagnostic(deps.diagnose, 'service_domain_failed');
        context.serviceHealth?.reportFailure(new Error('ha_event_definition_reconciliation_required'));
      };
      const route = initializeEventRoutes(deps.entries,domainFailure);
      active = state;
      try {
        const connection = await deps.connect(state.abort.signal);
        if (active !== state || state.abort.signal.aborted) { connection.close(); return; }
        state.connection = connection;
        if (connection.sourceRef !== deps.sourceRef || !Number.isSafeInteger(connection.subscriptionId) || connection.subscriptionId < 1) fail('ha_source_binding_invalid');
        const composite = deps.entries.some(entry => entry.composite);
        if (composite !== (connection.completionSubscriptionId !== undefined) || (composite && connection.completionSubscriptionId !== connection.subscriptionId + 1)) fail('ha_source_binding_invalid');
        state.accepting = true; current();
        const unsubscribe = await connection.subscribe('state_changed', frame => {
          let failure: HaEventDiagnosticCode = 'service_current_failed';
          try {
            current();
            failure = 'service_frame_bytes';
            if (typeof frame !== 'string' || Buffer.byteLength(frame, 'utf8') > MAX_HA_EVENT_BYTES) fail('ha_event_bytes_exceeded');
            failure = 'service_frame_json';
            const parsed: unknown = JSON.parse(frame);
            failure = 'service_frame_bounds';
            const raw = boundedCopy(parsed);
            failure = 'service_frame_shape';
            if (!plain(raw) || raw.type !== 'event' || !plain(raw.event) ||
                !((raw.id === connection.subscriptionId && raw.event.event_type === 'state_changed') ||
                  (composite && raw.id === connection.completionSubscriptionId && raw.event.event_type === HA_DREAME_TASK_EVENT)) || !plain(raw.event.data) || typeof raw.event.data.entity_id !== 'string') fail('ha_event_frame_invalid');
            failure = 'service_domain_failed';
            const matches = route(raw.event.event_type, raw.event.data.entity_id, freeze(raw),
              { type:'ha', ref:deps.sourceRef, inputId:'ha-' + createHash('sha256').update(frame).digest('hex') });
            for (const { entry, input } of matches) {
              const run = () => {
                current();
                let result: DomainResult | Promise<DomainResult>;
                try { result = entry.execute(input, current); }
                catch { domainFailure(entry.id); return; }
                const observe = (value: DomainResult) => { current(); deps.observe(value); };
                if (!(result instanceof Promise)) { observe(result); return; }
                state.pending = entry.scope;
                const drain = () => {
                  state.pending = undefined;
                  for (const [id, next] of latest) {
                    latest.delete(id); next();
                    if (state.pending) break;
                  }
                };
                void result.then(value => { observe(value); drain(); }, () => {
                  domainFailure(entry.id);
                  drain();
                }).catch(() => gap(failure));
              };
              if (!state.pending) run();
              else {
                // Keep distinct notification edges. Read-only overlaps still fail closed.
                const key = entry.composite || entry.scope === 'read' ? entry.id : entry.id + '\0' + input.source.inputId;
                if (state.pending === 'read' || (!latest.has(key) && latest.size >= MAX_RESPONSE_RESULTS))
                  fail('ha_event_overlap_reconciliation_required');
                latest.set(key,run);
              }
            }
          } catch { gap(failure); }
        }, () => gap());
        if (active !== state || state.abort.signal.aborted) unsubscribe();
        else { state.unsubscribe = unsubscribe; await deps.onSubscribed?.(state.abort.signal, current); current(); }
      } catch {
        gap('service_start_failed'); state.abort.abort();
        close(state);
        if (active === state) active = undefined;
        throw new Error('ha_event_service_start_failed');
      }
    },
    stop() {
      const state = active; if (!state) return;
      reportHaEventDiagnostic(state.diagnose, 'service_stop');
      active = undefined; state.accepting = false; state.abort.abort();
      try { state.unsubscribe?.(); } finally { close(state); }
    },
  };
}
