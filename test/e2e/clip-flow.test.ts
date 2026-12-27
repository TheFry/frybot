import { execFileSync } from 'child_process';
import { createReadStream, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { BaseInteraction } from 'discord.js';
import * as common from '../../src/helpers/common';
import * as yt from '../../src/helpers/youtube';
import { clip } from '../../src/ffmpeg/clip';
import { deliverResponse, interactions } from '../../src/helpers/interactions';
import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Redis } from 'ioredis';
import { newClient } from '../../src/helpers/redis';
import { dequeue, enqueue } from '../../src/helpers/message_queue';
import { CLIP_QUEUE_KEY, INTERACTION_QUEUE_KEY, ClipJob } from '../../src/helpers/common';
import { DiscordResponse } from '../../src/helpers/interactions';

const REDIS_URL = process.env['VALKEY_URL'] || process.env['REDIS_URL'] || 'redis://localhost:6379';

// Use test-prefixed keys to avoid interference with live production processes
// (production ffmpeg/cmd_processor consume the real queues via BRPOP)
const TEST_CLIP_KEY = `test:${CLIP_QUEUE_KEY}`;
const TEST_INTERACTION_KEY = `test:${INTERACTION_QUEUE_KEY}`;

describe('E2E: Clip flow', () => {
  let client: Redis;

  beforeAll(async () => {
    client = await newClient(REDIS_URL);
  });

  beforeEach(async () => {
    await dequeue(TEST_CLIP_KEY, -1);
    await dequeue(TEST_INTERACTION_KEY, -1);
  });

  afterAll(async () => {
    await dequeue(TEST_CLIP_KEY, -1);
    await dequeue(TEST_INTERACTION_KEY, -1);
    client.disconnect();
  });

  it('trims real audio, queues the response and removes the delivered file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'frybot-e2e-'));
    const id = 'test-interaction';
    try {
      jest.replaceProperty(common, 'MEDIA_DIR', dir as typeof common.MEDIA_DIR);
      jest.replaceProperty(common, 'INTERACTION_QUEUE_KEY', TEST_INTERACTION_KEY as typeof common.INTERACTION_QUEUE_KEY);
      jest.spyOn(yt, 'download').mockImplementation(async (_id, path) => {
        const file = path + '.mp3';
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=4', file]);
        return createReadStream(file);
      });
      const job: ClipJob = {
        video: { name: 'Test Video', id: 'abc123', type: 'video' },
        startTime: '00:00:01', duration: 1, interactionId: id,
      };
      const [queued] = await enqueue(TEST_CLIP_KEY, [job]);
      expect(queued.status?.jsonSet).toBe('OK');
      expect(queued.status?.listPush).toBeGreaterThan(0);
      const [item] = await dequeue(TEST_CLIP_KEY, 1);
      expect(item.message).toEqual(job);
      await clip(item.message as ClipJob);
      const [response] = await dequeue(TEST_INTERACTION_KEY, 1);
      expect(response.error).toBeUndefined();
      const message = response.message as DiscordResponse;
      expect(message.interactionId).toBe(id);
      expect(message.content).toBe('Here is your file');
      expect(message.files).toHaveLength(1);
      const editReply = jest.fn(async ({ files }: { files: string[] }) => {
        const pcm = execFileSync('ffmpeg', [
          '-v', 'error', '-xerror', '-i', files[0], '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1',
        ]);
        // One second of 8 kHz mono 16-bit PCM, allowing MP3 frame padding.
        expect(pcm.length).toBeGreaterThan(15000);
        expect(pcm.length).toBeLessThan(17000);
      });
      interactions[id] = { isChatInputCommand: () => false, isModalSubmit: () => true, editReply } as unknown as BaseInteraction;
      await deliverResponse(message);
      expect(editReply).toHaveBeenCalledTimes(1);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      delete interactions[id];
      jest.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it('enqueues multiple clip jobs and dequeues them in order', async () => {
    const jobs: ClipJob[] = [
      { video: { name: 'Video 1', id: 'v1', type: 'video' }, startTime: '00:00:00', duration: 5, interactionId: 'i1' },
      { video: { name: 'Video 2', id: 'v2', type: 'video' }, startTime: '00:01:00', duration: 10, interactionId: 'i2' },
      { video: { name: 'Video 3', id: 'v3', type: 'video' }, startTime: '00:02:00', duration: 15, interactionId: 'i3' },
    ];

    for (const job of jobs) {
      await enqueue(TEST_CLIP_KEY, [job]);
    }

    const dequeued = await dequeue(TEST_CLIP_KEY, 3);
    expect(dequeued).toHaveLength(3);
    expect((dequeued[0].message as ClipJob).video.id).toBe('v1');
    expect((dequeued[1].message as ClipJob).video.id).toBe('v2');
    expect((dequeued[2].message as ClipJob).video.id).toBe('v3');
  });

  it('verifies production clip queue key constant is correct', () => {
    // Ensure the constant matches the expected production key so changes are caught
    expect(CLIP_QUEUE_KEY).toBe('frybot:clip-jobs-queue');
    expect(INTERACTION_QUEUE_KEY).toBe('frybot:interaction-queue');
  });
});
