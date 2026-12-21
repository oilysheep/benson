import type { OpenClawPluginApi } from 'openclaw/plugin-sdk/plugin-entry';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
type NativeAdapter = Awaited<ReturnType<OpenClawPluginApi['runtime']['channel']['outbound']['loadAdapter']>>;
export const outbound: NonNullable<NativeAdapter> = {
  deliveryMode: 'gateway',
  resolveTarget({to,allowFrom}) {
    return to && allowFrom?.includes(to) ? {ok:true,to} : {ok:false,error:Error('offline route denied')};
  },
  async sendText({ cfg, to, text, accountId, assertDirectAdapterHandoff, signal }) {
    if (to !== cfg.plugins?.entries?.whatsapp?.config?.expectedPeer || accountId !== 'offline-account') throw Error('unexpected offline route');
    const dir = cfg.plugins?.entries?.whatsapp?.config?.dir;
    if (typeof dir !== 'string') throw Error('missing offline sink');
    const messageId = randomUUID();
    signal?.throwIfAborted();
    const admit:((jid:string)=>void) | undefined = assertDirectAdapterHandoff;
    admit?.(to.slice(1)+'@s.whatsapp.net');
    appendFileSync(join(dir, 'messages'), JSON.stringify({ to, text, messageId }) + '\n');
    if (existsSync(join(dir, 'lose-ack'))) throw Error('synthetic acknowledgement lost');
    return { channel: 'whatsapp', messageId, toJid:to.slice(1)+'@s.whatsapp.net' };
  }
};
Object.defineProperty(outbound,Symbol.for('benson.whatsapp.notice.2026.10.10'),{value:Symbol.for('benson.whatsapp.socket.2026.10.10')});
export default { id: 'whatsapp', register(api: OpenClawPluginApi) {
  api.registerChannel({ plugin: { id: 'whatsapp', meta: { id: 'whatsapp', label: 'Offline', selectionLabel: 'Offline',
    docsPath: '/offline', blurb: 'Isolated text sink' }, capabilities: { chatTypes: ['direct'] },
    config: { listAccountIds: () => ['offline-account'], resolveAccount: () => ({ enabled: true, accountId: 'offline-account' }) },
    outbound } });
} };
