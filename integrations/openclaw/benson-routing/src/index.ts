import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { buildJsonPluginConfigSchema, definePluginEntry, type OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import { normalizePluginsConfig, resolveEffectiveEnableState } from 'openclaw/plugin-sdk/plugin-config-runtime';
import manifest from '../openclaw.plugin.json' with { type: 'json' };
import { VACUUM_ENTITY } from '../../../../agents/jessica-vacuum/lib/ha-read.js';
import { loadRegistry } from '../../../../agents/jessica-vacuum/lib/registry.js';
import { createJessicaWarningEventEntry } from '../../../../agents/jessica-vacuum/lib/task.js';
import { createHaEventHostBinding, HA_EVENT_ENDPOINT } from '../adapters/openclaw/ha-event-host.js';
import { createHaEventService } from '../adapters/openclaw/ha-event-service.js';
import { registerResponseController } from '../adapters/openclaw/response.js';
import { loadCanonicalIdentityContract } from '../../plugins/benson-reminder-tool/src/identity.js';

type Grant = Parameters<typeof createHaEventHostBinding>[0]['grant'];
type KnownEventAuthority = Pick<Grant, 'sourceRef' | 'subject' | 'authorityRef' | 'authorityRevision' | 'expiresAt'>;
const configSchema = buildJsonPluginConfigSchema(manifest.configSchema);

function knownEventAuthority(config: unknown): KnownEventAuthority | undefined {
  const parsed = configSchema.safeParse!(config === undefined ? {} : config);
  if (!parsed.success) throw new Error('benson_routing_config_invalid');
  return (parsed.data as { knownEventAuthority?: KnownEventAuthority }).knownEventAuthority;
}

function completionIngressEnabled(config: ReturnType<typeof normalizePluginsConfig>): boolean {
  const id = 'benson-jessica-tool';
  return resolveEffectiveEnableState({ id, origin: 'config', config }).enabled &&
    Object.hasOwn(config.entries[id]?.config ?? {}, 'completionAuthority');
}

function registerKnownEventIngress(api: OpenClawPluginApi): void {
  const configured = knownEventAuthority(api.pluginConfig);
  if (!configured) return;
  const bound = structuredClone(configured);
  const signal = api.lifecycle.signal;
  if (!signal || signal.aborted || bound.expiresAt <= Date.now() || completionIngressEnabled(normalizePluginsConfig(api.config.plugins))) {
    throw new Error('benson_ha_registration_unavailable');
  }

  const registryPath = api.resolvePath('../../../agents/jessica-vacuum/config/registry.v1.json');
  const registryText = readFileSync(registryPath, 'utf8');
  const registry = loadRegistry(JSON.parse(registryText));
  if (registry.mapBinding.deviceEntity !== VACUUM_ENTITY) throw new Error('benson_ha_device_binding_invalid');

  function assertGrantCurrent(): void {
    // Native publication can update an existing config object in place.
    const plugins = normalizePluginsConfig(api.runtime.config.current({ clone: true }).plugins);
    const enabled = resolveEffectiveEnableState({ id: manifest.id, origin: 'config', config: plugins }).enabled;
    const currentAuthority = enabled && !completionIngressEnabled(plugins)
      ? knownEventAuthority(plugins.entries[manifest.id]?.config) : undefined;
    if (!isDeepStrictEqual(currentAuthority, bound)) throw new Error('benson_ha_authority_changed');
  }

  const diagnose = (code: string) => api.logger.info(`benson.ed04.ha ${code}`);
  const host = createHaEventHostBinding({ endpoint: HA_EVENT_ENDPOINT, revoked: signal, now: Date.now,
    subscriptionId: 1, handshakeTimeoutMs: 10_000, assertGrantCurrent, diagnose,
    grant: { ...bound, sourceType: 'ha', domain: 'jessica-vacuum', scopes: ['read'], status: 'active',
      cancelled: false, replayState: 'fresh', commitment: 'uncommitted' } });
  const entry = createJessicaWarningEventEntry({ registry, now: Date.now, readAuthority: host.readAuthority });
  api.registerService(createHaEventService({ sourceRef: bound.sourceRef, connect: host.connect, diagnose,
    entries: [{ domain: 'jessica-vacuum', ...entry, scope: 'read',
      execute(input, assertCurrent) {
        if (readFileSync(registryPath, 'utf8') !== registryText) throw new Error('benson_ha_device_binding_changed');
        return entry.execute(input, assertCurrent);
      } }],
    observe(result) {
      api.logger.info(`benson.ed04.ha result ${JSON.stringify({ observation: result.evidence.observations[0],
        mode: result.executionMode, operation: result.operation, outcome: result.outcome, verified: result.facts.verified,
        effects: result.effects.status, pending: result.pendingContext !== null })}`);
    } }));
}

export default definePluginEntry({
  id: 'benson-routing', name: 'Benson Routing',
  description: 'Mandatory pre-Main Request admission, original input custody and Response control.',
  register(api) {
    if (api.registrationMode !== 'full') return;
    registerResponseController(api, loadCanonicalIdentityContract(api.resolvePath('../../../agents/reminder-service/config/recipients.json')));
    try { registerKnownEventIngress(api); }
    catch { api.logger.error('benson.ed04.ha registration_refused'); }
  },
});
