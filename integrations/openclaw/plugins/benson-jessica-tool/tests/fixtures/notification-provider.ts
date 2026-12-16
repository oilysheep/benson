import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
export default { id: 'whatsapp', register(api: OpenClawPluginApi) {
  api.registerChannel({ plugin: { id: 'whatsapp', meta: { id: 'whatsapp', label: 'Offline', selectionLabel: 'Offline',
    docsPath: '/offline', blurb: 'Isolated text sink' }, capabilities: { chatTypes: ['direct'] },
    config: { listAccountIds: () => ['offline-account'], resolveAccount: () => ({ enabled: true, accountId: 'offline-account' }) },
    outbound: { deliveryMode: 'direct', async sendText({ cfg, to, text, accountId }) {
      if (to !== cfg.plugins?.entries?.whatsapp?.config?.expectedPeer || accountId !== 'offline-account') throw Error('unexpected offline route');
      const dir = cfg.plugins?.entries?.whatsapp?.config?.dir;
      if (typeof dir !== 'string') throw Error('missing offline sink');
      const messageId = randomUUID();
      appendFileSync(join(dir, 'messages'), JSON.stringify({ to, text, messageId }) + '\n');
      if (existsSync(join(dir, 'lose-ack'))) throw Error('synthetic acknowledgement lost');
      return { channel: 'whatsapp', messageId };
    } }
  } });
} };
