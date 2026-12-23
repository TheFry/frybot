import * as common from '../../../src/helpers/common';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it, jest, beforeEach, afterEach } from '@jest/globals';
import { addInteraction, deliverResponse, interactions } from '../../../src/helpers/interactions';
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
      expect(editReply).toHaveBeenCalledWith({ content: 'Error trimming file.', files: [] });
    } finally {
      delete interactions['789'];
    }
  });
});

describe('clip attachment lifecycle', () => {
  let dir: string;
  let path: string;
  const editReply = jest.fn<(payload: unknown) => Promise<void>>();
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clip-test-'));
    jest.replaceProperty(common, 'MEDIA_DIR', dir as typeof common.MEDIA_DIR);
    path = join(dir, 'audio_12345.mp3');
    writeFileSync(path, 'fixture');
    editReply.mockReset();
    interactions['42'] = { isChatInputCommand: () => true, editReply } as unknown as BaseInteraction;
  });
  afterEach(() => {
    delete interactions['42'];
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the file through a failed attempt and removes it after success', async () => {
    editReply.mockRejectedValueOnce(new Error('offline')).mockImplementationOnce(async () => {
      expect(existsSync(path)).toBe(true);
    });
    await deliverResponse({ content: 'Ready', interactionId: '42', files: [path] });
    expect(editReply).toHaveBeenCalledTimes(2);
    expect(editReply).toHaveBeenLastCalledWith({ content: 'Ready', files: [path] });
    expect(existsSync(path)).toBe(false);
  });

  it('bounds retries and removes a permanently undeliverable file', async () => {
    editReply.mockRejectedValue(new Error('offline'));
    await expect(deliverResponse({ content: 'Ready', interactionId: '42', files: [path] })).rejects.toThrow('offline');
    expect(editReply).toHaveBeenCalledTimes(3);
    expect(existsSync(path)).toBe(false);
  });

  it('cleans up expired responses without sending them', async () => {
    await deliverResponse({ content: 'Ready', interactionId: 'expired', files: [path] });
    expect(editReply).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(false);
  });

  it('refuses attachments outside the worker directory', async () => {
    await expect(deliverResponse({ content: 'Ready', interactionId: '42', files: ['/other/audio_12345.mp3'] }))
      .rejects.toThrow('Invalid interaction response');
    expect(editReply).not.toHaveBeenCalled();
  });
});

it('rejects malformed attachments and ignores expired interactions', async () => {
  await expect(deliverResponse({ interactionId: 'expired', content: 'Ready', files: [42 as never] }))
    .rejects.toThrow('Invalid interaction response');
  await expect(deliverResponse({ interactionId: 'expired', content: 'Too late' })).resolves.toBeUndefined();
});
