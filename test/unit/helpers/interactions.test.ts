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

it('retains an attachment after failed delivery and removes it only after success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'clip-test-'));
  const path = join(dir, 'audio.mp3');
  const editReply = jest.fn<(payload: unknown) => Promise<void>>().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
  interactions['42'] = { isChatInputCommand: () => true, editReply } as unknown as BaseInteraction;
  try {
    writeFileSync(path, 'fixture');
    const response = { content: 'Ready', interactionId: '42', files: [path] };
    await expect(deliverResponse(response)).rejects.toThrow('offline');
    expect(existsSync(path)).toBe(true);
    await deliverResponse(response);
    expect(editReply).toHaveBeenLastCalledWith({ content: 'Ready', files: [path] });
    expect(existsSync(path)).toBe(false);
  } finally {
    delete interactions['42'];
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rejects malformed attachments and ignores expired interactions', async () => {
  await expect(deliverResponse({ interactionId: 'expired', content: 'Ready', files: [42 as never] }))
    .rejects.toThrow('Invalid interaction response');
  await expect(deliverResponse({ interactionId: 'expired', content: 'Too late' })).resolves.toBeUndefined();
});
