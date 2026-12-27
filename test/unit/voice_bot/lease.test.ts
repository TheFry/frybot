import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import type Redis from 'ioredis';
import { acquireLease } from '../../../src/voice_bot/lease';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

it('rejects a second owner, renews the current lease and releases conditionally', async () => {
  const set = jest.fn(async () => 'OK').mockResolvedValueOnce('');
  const run = jest.fn<(...args: unknown[]) => Promise<number>>(async () => 1);
  const client = { set, eval: run } as unknown as Redis;
  const lost = jest.fn();
  await expect(acquireLease(client, 0, lost)).rejects.toThrow('unavailable');
  const lease = await acquireLease(client, 0, lost);
  await jest.advanceTimersByTimeAsync(26000);
  expect(run).toHaveBeenCalledTimes(5);
  await lease.release();
  expect(run).toHaveBeenLastCalledWith(expect.stringContaining('DEL'), 1, lease.key, lease.token);
  await jest.advanceTimersByTimeAsync(30000);
  expect(lost).not.toHaveBeenCalled();
});
it.each(['lost','error','stuck'])('shuts down once on %s renewal', async mode => {
  const lost = jest.fn();
  const client = { set: async () => 'OK', eval: async () => {
    if(mode === 'error') throw new Error('connection');
    if(mode === 'stuck') return new Promise(() => {});
    return 0;
  } } as unknown as Redis;
  await acquireLease(client, 1, lost);
  await jest.advanceTimersByTimeAsync(30000);
  expect(lost).toHaveBeenCalledTimes(1);
});
