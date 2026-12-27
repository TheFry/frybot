import { expect, it, jest } from '@jest/globals';
import type Redis from 'ioredis';
import { ClipStreams, enqueueClip } from '../../../src/storage/ClipStreams';
import { cleanupResponse, INTERACTION_TIMEOUT } from '../../../src/helpers/interactions';
import type { ClipJob } from '../../../src/helpers/common';

jest.mock('../../../src/helpers/interactions', () => ({
  INTERACTION_TIMEOUT: 825_000, cleanupResponse: jest.fn(),
}));
jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn() }));

const job: ClipJob = {
  interactionId: '42', duration: 5, startTime: '00:00:00',
  video: { id: 'abc12345678', type: 'video', name: 'Test' },
};
const until = Date.now() + INTERACTION_TIMEOUT;
const entry = ['123-0', ['body', JSON.stringify(job), 'until', String(until)]];
function fixture(kind: 'jobs' | 'responses' = 'jobs') {
  const client = {
    xgroup: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue('OK'),
    xautoclaim: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(['0-0', []]),
    xreadgroup: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue([['stream', [entry]]]),
    xpending: jest.fn<(...args: unknown[]) => Promise<unknown>>(),
    eval: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(1),
  };
  const redis = client as unknown as Redis;
  return { client, redis, stream: new ClipStreams(redis, kind) };
}

it('uses the interaction ID as idempotency key, preserves the deadline and fails closed without capacity', async () => {
  const { client, redis } = fixture();
  await enqueueClip(job, 123, redis);
  expect(client.eval).toHaveBeenCalledWith(expect.any(String), 3, 'clips:jobs', 'clips:responses',
    'clips:seen:42', JSON.stringify(job), 123 + INTERACTION_TIMEOUT, 900_000);
  client.eval.mockResolvedValueOnce(0);
  await expect(enqueueClip(job, 123, redis)).rejects.toThrow('full');
  await expect(enqueueClip(job, 123)).rejects.toThrow('unavailable');
});

it('reads a new job without blocking and waits for work before publishing and acknowledging', async () => {
  const { client, stream } = fixture();
  const reply = { interactionId: '42', content: 'done' };
  const handle = jest.fn(async (_body: unknown, _last: boolean) => {
    expect(client.eval).not.toHaveBeenCalled();
    return reply;
  });
  expect(await stream.poll(handle)).toBe(true);
  expect(handle).toHaveBeenCalledWith(job, false);
  expect(client.eval).toHaveBeenCalledWith(expect.any(String), 2, 'clips:jobs', 'clips:responses', 'workers',
    '123-0', expect.any(String), JSON.stringify(reply), until, 900_000);
  expect(client.xreadgroup).toHaveBeenCalledWith('GROUP', 'workers', expect.any(String), 'COUNT', 1, 'STREAMS', 'clips:jobs', '>');
});

it('continues the reclaim scan, skipping entries already taken by another worker', async () => {
  const { client, stream } = fixture();
  client.xgroup.mockRejectedValueOnce(new Error('BUSYGROUP already exists'));
  client.xautoclaim.mockResolvedValueOnce(['222-0', [entry]]).mockResolvedValueOnce(['0-0', [entry]]);
  client.xpending.mockResolvedValueOnce([]).mockResolvedValueOnce([['123-0', 'worker', 0, 3]]);
  const handle = jest.fn(async (_body: unknown, _last: boolean) => {});
  expect(await stream.poll(handle)).toBe(false);
  expect(await stream.poll(handle)).toBe(true);
  expect(client.xgroup).toHaveBeenCalledTimes(1);
  expect(client.xautoclaim).toHaveBeenLastCalledWith('clips:jobs', 'workers', expect.any(String), 150_000, '222-0', 'COUNT', 1);
  expect(handle).toHaveBeenCalledTimes(1);
  expect(handle).toHaveBeenCalledWith(job, true);
});

it('leaves a failed delivery pending; only cleans up after the terminal ACK', async () => {
  const { client, stream } = fixture('responses');
  jest.mocked(cleanupResponse).mockClear();
  const handle = jest.fn(async () => { throw new Error('offline'); });
  await stream.poll(handle);
  expect(client.eval).not.toHaveBeenCalled();
  expect(cleanupResponse).not.toHaveBeenCalled();
  client.xautoclaim.mockResolvedValue(['0-0', [entry]]);
  client.xpending.mockResolvedValue([['123-0', 'worker', 0, 3]]);
  client.eval.mockResolvedValueOnce(0);
  await stream.poll(handle);
  expect(cleanupResponse).not.toHaveBeenCalled();
  await stream.poll(handle);
  expect(cleanupResponse).toHaveBeenCalledWith(job);
});

it.each([
  ['body', 'not JSON', 'until', String(until)],
  ['unexpected', '{}', 'until', String(until)],
  ['body', '{}', 'unexpected', String(until)],
  ['body', '{}', 'until', 'NaN'],
  ['body', '{}', 'until', '1'],
])('discards malformed/expired stream fields (%s, %s, %s, %s)', async (...fields) => {
  const { stream, client } = fixture();
  client.xreadgroup.mockResolvedValue([['stream', [['bad', fields]]]]);
  const handle = jest.fn(async () => {});
  expect(await stream.poll(handle)).toBe(true);
  expect(handle).not.toHaveBeenCalled();
  expect(client.eval).toHaveBeenCalledTimes(1);
});

it('recovers from group expiry or an outage, idles on an empty stream and exits on abort', async () => {
  const { stream, client } = fixture();
  const stop = new AbortController();
  client.xgroup.mockRejectedValueOnce(new Error('offline'));
  client.xreadgroup.mockResolvedValueOnce(null);
  await stream.watch(async () => { stop.abort(); }, stop.signal);
  expect(client.xgroup).toHaveBeenCalledTimes(2);
  expect(client.xreadgroup).toHaveBeenCalledTimes(2);
  expect(client.eval).toHaveBeenCalledTimes(1);
});
