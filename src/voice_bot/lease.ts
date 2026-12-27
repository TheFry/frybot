import type Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

const renew = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('PEXPIRE', KEYS[1], 30000)`;
const release = `
if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end`;

// Fail closed well before expiry, even if the Valkey socket is half-open.
export async function acquireLease(client: Redis, partition: number, lost: () => void) {
  const key = 'manager:' + partition;
  const token = randomUUID();
  const started = performance.now();
  if(!await client.set(key, token, 'PX', 30000, 'NX') || performance.now() - started >= 10000) {
    throw new Error('Voice partition unavailable');
  }
  let closed = false;
  const fail = () => {
    if(closed) return;
    closed = true;
    clearInterval(refresh);
    clearTimeout(watchdog);
    lost();
  };
  const watchdog = setTimeout(fail, 15000);
  const refresh = setInterval(async () => {
    try {
      if(await client.eval(renew, 1, key, token) !== 1) return fail();
      if(!closed) watchdog.refresh();
    } catch { fail(); }
  }, 5000);
  return { key, token, async release() {
    closed = true;
    clearInterval(refresh);
    clearTimeout(watchdog);
    await client.eval(release, 1, key, token);
  } };
}
