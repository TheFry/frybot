import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { newClient } from '../../../src/helpers/redis';

describe('atomic voice channel ownership', () => {
  let redis: Redis;
  const prefix = `test:reservation:${randomUUID()}`;
  const [watched, free, owner, queue, controls] =
    ['watched', 'free', 'owner', 'queue', 'controls'].map(key => `${prefix}:${key}`);
  const channel = 'test-channel';
  const run = (action: string, bot = 'worker-a') =>
    redis.channelReservation(watched, free, owner, queue, controls, channel, bot, action);

  beforeAll(async () => { redis = await newClient(); });
  afterEach(async () => { await redis.del(watched, free, owner, queue, controls, owner + ':claim'); });
  afterAll(() => { redis.disconnect(); });

  it('returns the original win only for an exact retry after a lost reply', async () => {
    await redis.lpush(queue, 'song');
    await redis.lpush(free, channel);
    const claim = (attempt: string) => redis.eval(
      readFileSync('./redis_scripts/channelReservation.lua', 'utf8'), 5,
      watched, free, owner, queue, controls, channel, 'worker-a', 'claim', attempt);
    expect(await claim('original')).toBe(1);
    expect(await claim('original')).toBe(1);
    expect(await claim('different')).toBe(0);
    expect(await redis.llen(free)).toBe(0);
    await run('release');
    expect(await redis.exists(owner + ':claim')).toBe(0);
  });

  it('peeks without loss, replaces stale IDs and gives duplicate notifications only one winner', async () => {
    await redis.set(owner, 'stale-bot');
    await redis.lpush(queue, 'song');
    await redis.lpush(free, channel, channel);
    expect(await redis.blmove(free, free, 'RIGHT', 'RIGHT', 1)).toBe(channel);
    expect(await redis.llen(free)).toBe(2);
    expect(await Promise.all([run('claim'), run('claim', 'worker-b')])).toEqual([1, 0]);
    expect(await redis.llen(free)).toBe(0);
    await run('release', 'worker-b');
    expect(await run('recover', 'worker-b')).toBe(0);
    expect(await redis.get(owner)).toBe('worker-a');
    expect(await redis.smembers(watched)).toEqual([channel]);
    expect(await run('recover')).toBe(1);
  });

  it('adopts a legacy ownerless reservation once and cleans up empty queues on restart', async () => {
    await redis.sadd(watched, channel);
    await redis.lpush(queue, 'song');
    expect(await run('recover')).toBe(1);
    expect(await run('recover', 'worker-b')).toBe(0);
    await redis.del(queue);
    expect(await run('recover')).toBe(0);
    expect(await redis.exists(watched, owner, free)).toBe(0);
    expect(await run('recover')).toBe(0);
  });

  it('does not consume a different wakeup or connect after stop has emptied the queue', async () => {
    await redis.lpush(free, 'other');
    expect(await run('claim')).toBe(0);
    await redis.rpush(free, channel);
    expect(await run('claim')).toBe(0);
    expect(await redis.lrange(free, 0, -1)).toEqual(['other']);
    expect(await redis.exists(watched, owner)).toBe(0);
  });

  it('keeps retries behind ready channels and preserves controls until a session ends', async () => {
    await redis.lpush(queue, 'song');
    await redis.lpush(free, channel, 'other');
    await redis.lpush(controls, 'pause');
    expect(await run('claim')).toBe(1);
    await run('retry');
    expect(await redis.exists(watched, owner)).toBe(0);
    expect(await redis.lrange(controls, 0, -1)).toEqual(['pause']);
    expect(await redis.rpop(free)).toBe('other');
    await redis.lpush(free, 'another');
    await run('defer');
    expect(await redis.rpop(free)).toBe('another');
    expect(await run('claim', 'worker-b')).toBe(1);
    await redis.del(queue);
    await run('release', 'worker-b');
    expect(await redis.exists(watched, owner, controls, free)).toBe(0);
  });

  it('requeues a late arrival exactly once when a stopping worker releases', async () => {
    await redis.sadd(watched, channel);
    await redis.set(owner, 'worker-a');
    await redis.lpush(queue, 'late arrival');
    await run('release');
    await run('release');
    expect(await redis.lrange(free, 0, -1)).toEqual([channel]);
    expect(await redis.exists(watched, owner)).toBe(0);
    expect(await redis.lrange(queue, 0, -1)).toEqual(['late arrival']);
  });
});
