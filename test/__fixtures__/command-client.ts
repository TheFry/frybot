import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';

// A per-suite namespace lets Jest workers use their own consumer groups safely.
export function commandClient() {
  const url = process.env.VALKEY_URL || process.env.REDIS_URL || 'redis://localhost:6379';
  return new Redis(url, { keyPrefix: 'frybot:v2:test:' + randomUUID() + ':' });
}

export async function cleanupCommands(client: Redis, ...keys: string[]) {
  try {
    await client.del('commands:{0}', ...keys);
  } finally {
    client.disconnect();
  }
}
