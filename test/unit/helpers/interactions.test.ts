import fs from 'node:fs/promises';
import * as common from '../../../src/helpers/common';
import { existsSync, mkdtempSync, rmSync, writeFileSync, symlinkSync, utimesSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it, jest, beforeEach, afterEach } from '@jest/globals';
import { addInteraction, deliverResponse, interactions, cleanupResponse } from '../../../src/helpers/interactions';
import { sweepClips } from '../../../src/ffmpeg/clip';
import { BaseInteraction } from 'discord.js';

const CLEARLY_EXPIRED_TIMESTAMP = Date.now() - 1e9;

function mockInteraction(id: string, createdTimestamp: number): BaseInteraction {
  return { id, createdTimestamp } as unknown as BaseInteraction;
}

describe('addInteraction', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    for (const key of Object.keys(interactions)) {
      delete interactions[key];
    }
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('adds the interaction to the map', async () => {
    const interaction = mockInteraction('123', Date.now());
    await addInteraction(interaction);
    expect(interactions['123']).toBe(interaction);
  });

  it('removes the interaction after the timeout elapses', async () => {
    const interaction = mockInteraction('123', Date.now());
    await addInteraction(interaction);
    jest.runAllTimers();
    expect(interactions['123']).toBeUndefined();
  });

  it('does not pass a negative timeout for an already-expired interaction', async () => {
    const spy = jest.spyOn(global, 'setTimeout');
    try {
      await addInteraction(mockInteraction('456', CLEARLY_EXPIRED_TIMESTAMP));
      const timeoutMs = spy.mock.calls[0][1] as number;
      expect(timeoutMs).toBeGreaterThanOrEqual(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('removes an already-expired interaction immediately', async () => {
    await addInteraction(mockInteraction('456', CLEARLY_EXPIRED_TIMESTAMP));
    jest.runAllTimers();
    expect(interactions['456']).toBeUndefined();
  });
});

describe('clip responses', () => {
  it('delivers an attachment-free failure to the original modal', async () => {
    const editReply = jest.fn();
    interactions['789'] = {
      isChatInputCommand: () => false,
      isModalSubmit: () => true,
      editReply,
    } as unknown as BaseInteraction;
    try {
      await deliverResponse({ interactionId: '789', content: 'Error trimming file.' });
      expect(editReply).toHaveBeenCalledWith({ content: 'Error trimming file.', files: [], attachments: [] });
    } finally {
      delete interactions['789'];
    }
  });
});

describe('clip attachment lifecycle', () => {
  it('sends a terminal text response when the last attachment read fails', async () => {
    rmSync(path);
    await deliverResponse({ interactionId: '42', content: 'audio', files: [path] }, true);
    expect(editReply).toHaveBeenCalledWith(expect.stringContaining('Could not deliver'));
    expect(interactions['42']).toBeUndefined();
  });
  let dir: string;
  let path: string;
  const editReply = jest.fn<(payload: unknown) => Promise<void>>();
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clip-test-'));
    jest.replaceProperty(common, 'MEDIA_DIR', dir as typeof common.MEDIA_DIR);
    path = join(dir, 'clip-v2-1234567890123456789012.mp3');
    writeFileSync(path, 'fixture');
    editReply.mockReset();
    interactions['42'] = { isChatInputCommand: () => true, editReply } as unknown as BaseInteraction;
  });
  afterEach(() => {
    delete interactions['42'];
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the file through retries until ACK and suppresses duplicate edits', async () => {
    const response = { content: 'Ready', interactionId: '42', files: [path] };
    editReply.mockRejectedValueOnce(new Error('offline'));
    await expect(deliverResponse(response)).rejects.toThrow('offline');
    expect(existsSync(path)).toBe(true);
    await deliverResponse(response);
    await deliverResponse(response);
    expect(editReply).toHaveBeenCalledTimes(2);
    expect(editReply).toHaveBeenLastCalledWith({
      content: 'Ready', attachments: [],
      files: [{ attachment: Buffer.from('fixture'), name: 'clip-v2-1234567890123456789012.mp3' }],
    });
    expect(existsSync(path)).toBe(true);
    cleanupResponse(response);
    expect(existsSync(path)).toBe(false);
  });

  it('ignores expired responses and cleans up only validated paths', async () => {
    await deliverResponse({ content: 'Ready', interactionId: 'expired', files: [path] });
    expect(editReply).not.toHaveBeenCalled();
    const other = join(dir, 'other');
    writeFileSync(other, 'other');
    cleanupResponse({ files: [other, path] });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it('never follows symlinks or sends non-regular files', async () => {
    const link = join(dir, 'clip-v2-1234567890123456789013.mp3');
    symlinkSync(path, link);
    await expect(deliverResponse({ content: 'Ready', interactionId: '42', files: [link] })).rejects.toThrow();
    cleanupResponse({ files: [link] });
    mkdirSync(link);
    await expect(deliverResponse({ content: 'Ready', interactionId: '42', files: [link] })).rejects.toThrow('Invalid clip attachment');
    cleanupResponse({ files: [link] });
    expect(existsSync(path)).toBe(true);
    expect(editReply).not.toHaveBeenCalled();
  });

  it('tolerates a concurrent delivery removing a file while sweeping', async () => {
    jest.spyOn(fs, 'lstat').mockRejectedValueOnce(new Error('gone'));
    await sweepClips();
    expect(existsSync(path)).toBe(true);
    expect(fs.lstat).toHaveBeenCalledWith(path);
    cleanupResponse({});
  });

  it('sweeps only stale worker outputs, never unrelated or live files', async () => {
    const other = join(dir, 'other');
    writeFileSync(other, 'other');
    utimesSync(other, 1, 1);
    await sweepClips();
    expect(existsSync(path)).toBe(true);
    utimesSync(path, 1, 1);
    await sweepClips();
    expect(existsSync(path)).toBe(false);
    expect(existsSync(other)).toBe(true);
    rmSync(dir, { force: true, recursive: true });
    await expect(sweepClips()).resolves.toBeUndefined();
  });

  it('refuses attachments outside the worker directory', async () => {
    await expect(deliverResponse({ content: 'Ready', interactionId: '42', files: ['/other/clip-v2-1234567890123456789012.mp3'] }))
      .rejects.toThrow('Invalid interaction response');
    expect(editReply).not.toHaveBeenCalled();
  });
});

it('rejects malformed attachments and ignores expired interactions', async () => {
  await expect(deliverResponse({ interactionId: 'expired', content: 'Ready', files: [42 as never] }))
    .rejects.toThrow('Invalid interaction response');
  await expect(deliverResponse({ interactionId: 'expired', content: 'Too late' })).resolves.toBeUndefined();
});

it('reports an outstanding clip timeout but leaves completed interactions alone', async () => {
  jest.useFakeTimers();
  try {
    const editReply = jest.fn<(payload: string) => Promise<void>>(async () => {});
    for(const id of ['timeout', 'done']) {
      await addInteraction({ id, createdTimestamp: Date.now(), isModalSubmit: () => true, editReply } as unknown as BaseInteraction, true);
    }
    delete interactions.done;
    await jest.advanceTimersByTimeAsync(825000);
    expect(editReply).toHaveBeenCalledTimes(1);
    expect(editReply).toHaveBeenCalledWith(expect.stringContaining('timed out'));
  } finally {
    jest.useRealTimers();
  }
});

it('does not overwrite a clip edit that completes across its deadline', async () => {
  jest.useFakeTimers();
  const pending = Promise.withResolvers<void>();
  const editReply = jest.fn(() => pending.promise);
  try {
    await addInteraction({ id: 'slow', createdTimestamp: Date.now(), isChatInputCommand: () => false,
      isModalSubmit: () => true, editReply } as unknown as BaseInteraction, true);
    const delivered = deliverResponse({ interactionId: 'slow', content: 'Done' });
    await jest.advanceTimersByTimeAsync(825000);
    pending.resolve();
    await delivered;
    expect(editReply).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});
