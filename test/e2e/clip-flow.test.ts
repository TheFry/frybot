import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BaseInteraction } from 'discord.js';
import * as common from '../../src/helpers/common';
import * as yt from '../../src/helpers/youtube';
import { processClipJob } from '../../src/ffmpeg/clip';
import { deliverResponse, interactions, INTERACTION_TIMEOUT } from '../../src/helpers/interactions';
import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import Redis from 'ioredis';
import { ClipStreams, enqueueClip } from '../../src/storage/ClipStreams';

const url = process.env['VALKEY_URL'] || process.env['REDIS_URL'] || 'redis://localhost:6379';
const job: common.ClipJob = {
  video: { name: 'Test Video', id: 'abc12345678', type: 'video' },
  startTime: '00:00:01', duration: 1, interactionId: 'test-interaction',
};

describe('E2E: Clip streams', () => {
  let client: Redis;
  const jobs = 'clips:jobs';
  const responses = 'clips:responses';
  const ids = [job.interactionId, 'a', 'b', 'c'];
  beforeAll(() => {
    client = new Redis(url, { keyPrefix: 'frybot:v2:test:' + randomUUID() + ':' });
  });
  afterEach(async () => {
    await client.del(jobs, responses, ...ids.map(id => 'clips:seen:' + id));
  });
  afterAll(() => client.disconnect());

  it('trims real audio, retries Discord delivery, then removes the delivered file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'frybot-e2e-'));
    const id = job.interactionId;
    try {
      jest.replaceProperty(common, 'MEDIA_DIR', dir as typeof common.MEDIA_DIR);
      jest.spyOn(yt, 'download').mockImplementation(async (_id, path) => {
        const file = path + '.mp3';
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=4', file]);
        return createReadStream(file);
      });
      await enqueueClip(job, Date.now(), client);
      await new ClipStreams(client, 'jobs').poll(processClipJob);
      expect(await client.xlen(jobs)).toBe(0);
      expect(await client.xlen(responses)).toBe(1);
      const editReply = jest.fn(async ({ files }: {files: {attachment: Buffer}[]}) => {
        const pcm = execFileSync('ffmpeg', [
          '-v', 'error', '-xerror', '-i', 'pipe:0', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1',
        ], { input: files[0].attachment });
        // One second of 8 kHz mono 16-bit PCM, allowing MP3 frame padding.
        expect(pcm.length).toBeGreaterThan(15000);
        expect(pcm.length).toBeLessThan(17000);
      }).mockRejectedValueOnce(new Error('transient Discord failure'));
      interactions[id] = { isChatInputCommand: () => false, isModalSubmit: () => true, editReply } as unknown as BaseInteraction;
      const replies = new ClipStreams(client, 'responses', 0);
      await replies.poll(deliverResponse);
      expect(readdirSync(dir)).toHaveLength(1);
      expect(await client.xlen(responses)).toBe(1);
      await replies.poll(deliverResponse);
      expect(editReply).toHaveBeenCalledTimes(2);
      expect(editReply).toHaveBeenLastCalledWith(expect.objectContaining({ content: 'Here is your file' }));
      expect(await client.xlen(responses)).toBe(0);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      delete interactions[id];
      jest.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it('preserves FIFO order, suppresses duplicate submissions and drops expired jobs', async () => {
    for(const interactionId of ['a', 'b', 'a', 'c']) {
      await enqueueClip({ ...job, interactionId }, Date.now(), client);
    }
    await enqueueClip(job, Date.now() - INTERACTION_TIMEOUT, client);
    const stream = new ClipStreams(client, 'jobs');
    const received: string[] = [];
    const take = async (body: unknown) => { received.push((body as common.ClipJob).interactionId); };
    expect(await client.pttl(jobs)).toBeGreaterThan(0);
    expect(await client.pttl('clips:seen:a')).toBeGreaterThan(0);
    for(let i = 0; i < 4; i++) expect(await stream.poll(take)).toBe(true);
    await enqueueClip({ ...job, interactionId: 'a' }, Date.now(), client);
    expect(await stream.poll(take)).toBe(false);
    expect(received).toEqual(['a', 'b', 'c']);
  });

  it('fences a slow worker when a replacement claims and finishes its job', async () => {
    await enqueueClip(job, Date.now(), client);
    const first = new ClipStreams(client, 'jobs');
    const replacement = new ClipStreams(client, 'jobs', 0);
    await first.poll(async () => {
      await replacement.poll(async () => ({ interactionId: job.interactionId, content: 'winner' }));
      return { interactionId: job.interactionId, content: 'stale' };
    });
    expect(await client.xlen(responses)).toBe(1);
    expect((await client.xrange(responses, '-', '+'))[0][1][1]).toContain('winner');
    expect((await client.xpending(jobs, 'workers'))[0]).toBe(0);
  });

  it('leaves the job pending on failed publication and bounds abandoned retries', async () => {
    await enqueueClip(job, Date.now(), client);
    const stream = new ClipStreams(client, 'jobs', 0);
    await client.set(responses, 'wrong type');
    await expect(stream.poll(async () => ({ interactionId: job.interactionId, content: 'ready' }))).rejects.toThrow('WRONGTYPE');
    expect((await client.xpending(jobs, 'workers'))[0]).toBe(1);
    const fail = jest.fn(async (_body: unknown, _last: boolean) => { throw new Error('offline'); });
    await stream.poll(fail);
    await stream.poll(fail);
    expect(fail).toHaveBeenCalledTimes(2);
    expect(fail).toHaveBeenLastCalledWith(job, true);
    expect(await client.xlen(jobs)).toBe(0);
    expect((await client.xpending(jobs, 'workers'))[0]).toBe(0);
  });
});
