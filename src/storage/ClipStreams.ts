import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type Redis from 'ioredis';
import type { ClipJob } from '../helpers/common';
import { cleanupResponse, DiscordResponse, INTERACTION_TIMEOUT } from '../helpers/interactions';
import { logConsole, LogType } from '../helpers/logger';
import { redisClient } from '../helpers/redis';

const GROUP = 'workers';
const JOBS = 'clips:jobs';
const RESPONSES = 'clips:responses';
const ATTEMPTS = 3;
const RETENTION = 900_000;

// Bound the combined backlog without ever evicting a live job to make room.
// Expire idle streams too; consumers recreate their groups from the beginning.
const enqueue = `
  if redis.call('EXISTS', KEYS[3]) == 1 then return 1 end
  local now = tonumber(redis.call('TIME')[1]) * 1000
  for i = 1, 2 do
    redis.call('XTRIM', KEYS[i], 'MINID', tostring(now - tonumber(ARGV[3])) .. '-0')
  end
  if redis.call('XLEN', KEYS[1]) + redis.call('XLEN', KEYS[2]) >= 2000 then return 0 end
  redis.call('XADD', KEYS[1], '*', 'body', ARGV[1], 'until', ARGV[2])
  redis.call('PEXPIRE', KEYS[1], ARGV[3])
  redis.call('SET', KEYS[3], '1', 'PX', ARGV[3])
  return 1
`;

// A reclaimed worker cannot ACK the new owner's job or publish a second reply.
// Publish before ACK: a failed XADD must leave the job pending.
const finish = `
  local entry = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)[1]
  if not entry or entry[2] ~= ARGV[3] then return 0 end
  if ARGV[4] ~= '' then
    redis.call('XADD', KEYS[2], '*', 'body', ARGV[4], 'until', ARGV[5])
    redis.call('PEXPIRE', KEYS[2], ARGV[6])
  end
  redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
  redis.call('XDEL', KEYS[1], ARGV[2])
  return 1
`;

export async function enqueueClip(job: ClipJob, createdTimestamp: number, client = redisClient) {
  const accepted = await client?.eval(enqueue, 3, JOBS, RESPONSES, 'clips:seen:' + job.interactionId,
    JSON.stringify(job), createdTimestamp + INTERACTION_TIMEOUT, RETENTION);
  if(accepted !== 1) throw new Error('Clip queue unavailable or full');
}

type Entry = [string, string[]];
type Handler = (body: unknown, finalAttempt: boolean) => Promise<DiscordResponse | void>;

export class ClipStreams {
  private readonly consumer = randomUUID();
  private readonly key: string;
  private cursor = '0-0';
  private ready = false;

  constructor(private client: Redis, kind: 'jobs' | 'responses',
    // Longer than the downloader + FFmpeg timeouts. Shorter lease for Discord.
    private idleMs = kind === 'jobs' ? 150_000 : 45_000) {
    this.key = kind === 'jobs' ? JOBS : RESPONSES;
  }

  private async next(): Promise<[Entry, number] | undefined> {
    if(!this.ready) {
      try {
        await this.client.xgroup('CREATE', this.key, GROUP, '0', 'MKSTREAM');
      } catch(err) {
        if(!String(err).includes('BUSYGROUP')) throw err;
      }
      this.ready = true;
    }
    const [cursor, claimed] = await this.client.xautoclaim(this.key, GROUP, this.consumer,
      this.idleMs, this.cursor, 'COUNT', 1) as [string, Entry[]];
    this.cursor = cursor;
    if(claimed.length) {
      const [id] = claimed[0];
      const [pending] = await this.client.xpending(this.key, GROUP, id, id, 1, this.consumer) as [string, string, number, number][];
      if(pending) return [claimed[0], pending[3]];
      return;
    }
    // Never BLOCK on the shared command client.
    const read = await this.client.xreadgroup('GROUP', GROUP, this.consumer, 'COUNT', 1, 'STREAMS', this.key, '>');
    if(read) return [read[0][1][0] as Entry, 1];
  }

  async poll(handle: Handler): Promise<boolean> {
    const item = await this.next();
    if(!item) return false;
    const [[id, fields], attempt] = item;
    const until = Number(fields[3]);
    let body: unknown;
    try {
      if(fields[0] === 'body' && fields[2] === 'until') body = JSON.parse(fields[1]);
    } catch {
      logConsole({ msg: 'Malformed clip stream entry', type: LogType.Error });
    }

    let reply: DiscordResponse | void = undefined;
    if(body && Number.isSafeInteger(until) && until > Date.now() && attempt <= ATTEMPTS) {
      try {
        reply = await handle(body, attempt === ATTEMPTS);
      } catch {
        logConsole({ msg: `Failed ${this.key} attempt ${attempt}`, type: LogType.Error });
        if(attempt < ATTEMPTS) return true; // leave pending for XAUTOCLAIM
      }
    }
    // On a transport error we cannot know if the reply was published. Keep
    // its attachment; the worker sweeps orphaned outputs after expiration.
    const committed = await this.client.eval(finish, 2, this.key, RESPONSES,
      GROUP, id, this.consumer, reply ? JSON.stringify(reply) : '', until, RETENTION);
    if(this.key === RESPONSES && committed) cleanupResponse(body);
    return true;
  }

  async watch(handle: Handler, signal?: AbortSignal) {
    while(!signal?.aborted) {
      try {
        if(!await this.poll(handle)) await delay(250);
      } catch {
        this.ready = false;
        logConsole({ msg: `Cannot read or complete ${this.key}; retrying`, type: LogType.Error });
        await delay(1000);
      }
    }
  }
}
