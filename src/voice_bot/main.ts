import { logConsole, LogType } from '../helpers/logger';
import { once } from 'node:events';
import { Client, GatewayIntentBits } from 'discord.js';
import { newClient } from '../helpers/redis';
import { consumeCommands } from '../storage/CommandStream';
import { acquireLease } from './lease';
import { VoiceManager } from './VoiceManager';

async function run() {
  const tokens = (process.env.VOICE_TOKENS ?? '').split(',').map(t => t.trim());
  const count = Number(process.env.VOICE_PARTITIONS ?? 1);
  const index = Number(process.env.VOICE_PARTITION ?? 0);
  if(tokens.some(t => !t) || new Set(tokens).size !== tokens.length ||
     !Number.isSafeInteger(count) || !Number.isSafeInteger(index) || index < 0 || index >= count) {
    throw new Error('Invalid manager configuration');
  }
  const redis = await newClient();
  const abort = new AbortController();
  const clients = tokens.map(() => new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] }));
  let manager: VoiceManager | undefined;
  const shutdown = () => {
    if(abort.signal.aborted) return;
    abort.abort();
    manager?.close();
    setTimeout(() => process.exit(1), 5000).unref();
  };
  const fail = () => { process.exitCode = 1; shutdown(); };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  const lease = await acquireLease(redis, index, fail);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.all(clients.map(async (client, i) => {
      client.on('error', fail);
      const ready = once(client, 'clientReady', { signal: AbortSignal.timeout(30000) });
      await Promise.all([ready, client.login(tokens[i])]);
    }));
    if(abort.signal.aborted) return;
    if(new Set(clients.map(client => client.user!.id)).size !== clients.length) {
      throw new Error('Duplicate voice identity');
    }
    manager = new VoiceManager(redis, clients, index, count, lease, fail);
    await manager.recover();
    // Also pick up persisted sessions after a disconnect or capacity shortage.
    let recovering = false;
    timer = setInterval(async () => {
      if(recovering) return;
      recovering = true;
      try { await manager!.recover(); } catch { fail(); }
      finally { recovering = false; }
    }, 30000);
    await consumeCommands(redis, index, cmd => manager!.handle(cmd), abort.signal);
  } finally {
    clearInterval(timer);
    shutdown();
    await Promise.all(clients.map(c => c.destroy()));
    await lease.release();
    redis.disconnect();
  }
}

void run().catch(() => {
  logConsole({ msg: 'Voice manager failed. Check client tokens, partition ownership and Valkey availability.', type: LogType.Error });
  process.exit(1);
});
