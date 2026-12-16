import { buildJsonPluginConfigSchema, definePluginEntry, type OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import { normalizePluginsConfig, resolveEffectiveEnableState } from 'openclaw/plugin-sdk/plugin-config-runtime';
import manifest from '../openclaw.plugin.json' with { type: 'json' };
import { createHaEventHostBinding, HA_EVENT_ENDPOINT, type MonitoringGrant } from '../adapters/openclaw/ha-event-host.js';
import { createHaEventService, type HaEventOptions } from '../adapters/openclaw/ha-event-service.js';
import { assertion } from '../core/value.js';
import type { EventDefinition } from '../core/request-control.js';
import { registerResponseController } from '../adapters/openclaw/response.js';
import { loadCanonicalIdentityContract } from '../../plugins/benson-reminder-tool/src/identity.js';

type GrantTerms = Pick<MonitoringGrant, 'subject' | 'authorityRef' | 'authorityRevision' | 'expiresAt'>;
type KnownEventAuthority = GrantTerms & { sourceRef:string; faultNotify?: GrantTerms };
const configSchema = buildJsonPluginConfigSchema(manifest.configSchema);
export function knownEventAuthority(config: unknown): KnownEventAuthority | undefined {
  const parsed = configSchema.safeParse!(config === undefined ? {} : config);
  if (!parsed.success) throw new Error('benson_routing_config_invalid');
  return (parsed.data as { knownEventAuthority?: KnownEventAuthority }).knownEventAuthority;
}

// Plugin registration order is unspecified. Collect native, lifecycle-bound
// contributions at service start, after all full-mode registrations.
export const eventContext = (accountId:string) => ({ channelId:'ha', accountId, capability:'benson.event-definitions.v1' });
export type DomainEvents = {
  definitions: { grant: MonitoringGrant; entry: EventDefinition; assertCurrent():void }[];
  observeServiceCall?(event:unknown):void;
  onSubscribed?: HaEventOptions['onSubscribed'];
};
type IO = Pick<Parameters<typeof createHaEventHostBinding>[0], 'loadSocket' | 'readCredential'> & { observe?: HaEventOptions['observe'] };

function registerKnownEventIngress(api: OpenClawPluginApi, io: IO) {
  const plugins = normalizePluginsConfig(api.config?.plugins);
  const enabled = (id:string) => resolveEffectiveEnableState({id,origin:'config',config:plugins}).enabled;
  const owners = [...new Set([...plugins.allow, ...Object.keys(plugins.entries)])].filter(enabled).sort();
  const known = knownEventAuthority(api.pluginConfig);
  const completion = owners.some(id => Object.hasOwn(plugins.entries[id]?.config ?? {},'completionAuthority'));
  if (!known && !completion) return;
  const signal = api.lifecycle.signal;
  if (!signal) throw new Error('benson_ha_registration_unavailable');
  const diagnose = (code: string) => api.logger.info('benson.ed04.ha ' + code);
  api.registerService(createHaEventService(() => {
    const contexts = api.runtime.channel.runtimeContexts;
    const domains = owners.flatMap(id => {
      const key = eventContext(id), domain = contexts.get<DomainEvents>(key);
      if (!domain) return [];
      return [{ domain, current() {
        signal.throwIfAborted();
        if (contexts.get(key) !== domain) throw new Error('ha_event_domain_retired');
      } }];
    });
    const bindings = domains.flatMap(({domain,current}) => domain.definitions.map(({grant,entry,assertCurrent}) => {
      let retired = false;
      const check = () => {
        current();
        if (retired || Date.now() >= grant.expiresAt) throw new Error('ha_event_grant_retired');
        assertion(assertCurrent(),'ha_event_authority_async');
      };
      const live = () => { try { check(); return true; } catch { retired = true; return false; } };
      return { grant, live, retire() { retired = true; }, entry:{ ...entry,
        prepareRequest(frame:unknown) { return live() ? entry.prepareRequest(frame) : null; },
        execute(input, guard) { return entry.execute(input, () => { guard(); check(); }); }
      } satisfies EventDefinition };
    }));
    const primary = bindings.find(b => b.entry.composite) ?? bindings[0];
    if (!primary || completion && !primary.entry.composite || known && !bindings.some(b => b.entry.scope === 'read') ||
        bindings.some(({grant,entry}) => grant.sourceRef !== primary.grant.sourceRef || grant.domain !== entry.domain ||
          grant.scopes.length !== 1 || grant.scopes[0] !== entry.scope) ||
        new Set(bindings.map(b=>b.grant.authorityRef)).size !== bindings.length) throw new Error('ha_event_binding_invalid');
    const witnesses = domains.filter(d => d.domain.observeServiceCall);
    const active = (domain:DomainEvents) => bindings.find(b=>b.entry.composite &&
      domain.definitions.some(d=>d.entry.id===b.entry.id));
    const host = createHaEventHostBinding({ endpoint:HA_EVENT_ENDPOINT, subscriptionId:1, handshakeTimeoutMs:10_000,
      revoked:signal, now:Date.now, grant:primary.grant, monitorUntil:Math.max(...bindings.map(b=>b.grant.expiresAt)), diagnose,
      assertGrantCurrent() {
        if (!bindings.map(b=>b.live()).some(Boolean)) throw new Error('benson_ha_authority_changed');
      },
      ...(io.loadSocket ? {loadSocket:io.loadSocket} : {}), ...(io.readCredential ? {readCredential:io.readCredential} : {}),
      ...(witnesses.length ? {observeServiceCall(event:unknown) {
        for (const {domain} of witnesses) if (active(domain)?.live()) domain.observeServiceCall!(event);
      }} : {}),
    },primary.entry.scope);
    return {sourceRef:primary.grant.sourceRef, connect:host.connect, diagnose, entries:bindings.map(b=>b.entry),
      retire(id) { bindings.find(b => b.entry.id === id)!.retire(); },
      async onSubscribed(abort,guard) {
        for (const {domain} of domains) {
          const observer = active(domain);
          if (domain.onSubscribed && observer?.live()) await domain.onSubscribed(abort,()=>{
            guard();
            if (!observer.live()) throw new Error('ha_event_domain_retired');
          });
        }
      },
      observe:io.observe ?? (result => api.logger.debug?.('benson.ha ' + result.operation + ' ' + result.outcome.disposition)) };
  }));
}

export function createRoutingEntry(io:IO = {}) {
  return definePluginEntry({
    id: 'benson-routing', name: 'Benson Routing',
    description: 'Mandatory pre-Main Request admission, original input custody and Response control.',
    register(api) {
      if (api.registrationMode !== 'full') return;
      registerResponseController(api, loadCanonicalIdentityContract(api.resolvePath('../../../agents/reminder-service/config/recipients.json')));
      registerKnownEventIngress(api,io);
    },
  });
}
export default createRoutingEntry();
