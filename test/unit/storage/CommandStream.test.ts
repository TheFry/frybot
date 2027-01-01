import { afterEach, expect, it, jest } from '@jest/globals';
import type Redis from 'ioredis';
import { consumeCommands, partitionFor, sendCommand, VoiceCommand } from '../../../src/storage/CommandStream';

const command: VoiceCommand = {
  type: 'pause', guildId: '123456789012345678', channelId: 'channel', interactionId: 'request',
};
afterEach(() => { jest.useRealTimers(); });

it('uses the full snowflake, consistent routing, and rejects invalid partition counts', () => {
  expect(partitionFor('123456789012345678', 16)).not.toBe(partitionFor('123456789012345679', 16));
  expect(partitionFor('mock-guild', 1)).toBe(0);
  expect(() => partitionFor('guild', 0)).toThrow('Invalid VOICE_PARTITIONS');
  expect(() => partitionFor('guild', 1.5)).toThrow('Invalid VOICE_PARTITIONS');
});

it('does not enqueue oversized messages or batches', async () => {
  const client = {} as Redis;
  const track = { id: 'id', title: 'title', audio: { type: 'youtube' as const, videoId: 'video' } };
  const play = { ...command, type: 'play' as const };
  expect(await sendCommand(client, { ...play, tracks: [{ ...track, title: '🎵'.repeat(20000) }] })).toMatch(/smaller/);
  expect(await sendCommand(client, { ...play, tracks: Array(1001).fill(track) })).toMatch(/1000/);
});

it.each(['stalled', 'pending'])('bounds %s command requests and stops polling after timeout', async mode => {
  jest.useFakeTimers();
  const get = jest.fn(async () => null);
  const client = { eval: async () => mode === 'stalled' ? new Promise(() => {}) : '0-1', get } as unknown as Redis;
  const result = sendCommand(client, command);
  await jest.advanceTimersByTimeAsync(12_100);
  expect(await result).toMatch(/timed out/);
  expect(jest.getTimerCount()).toBe(0);
});

it('fails closed on unexpected group setup errors and releases its reader', async () => {
  const disconnect = jest.fn();
  const reader = { eval: async () => { throw new Error('not available'); }, disconnect };
  const client = { duplicate: () => reader } as unknown as Redis;
  await expect(consumeCommands(client, 0, async () => 'ok', new AbortController().signal)).rejects.toThrow('not available');
  expect(disconnect).toHaveBeenCalledTimes(1);
});

it.each(['before', 'during'])('leaves work pending on lease loss %s application', async when => {
  const controller = new AbortController();
  const data = JSON.stringify({ ...command, expiresAt: Date.now() + 1000 });
  const reader = {
    eval: jest.fn(async () => 'OK'),
    xautoclaim: async () => ['0-0', [['1-0', ['command', data]]]],
    get: async () => {
      if(when === 'before') controller.abort();
      return '1-0';
    },
    disconnect: jest.fn(),
  };
  const client = { duplicate: () => reader } as unknown as Redis;
  const handle = jest.fn(async () => {
    controller.abort();
    return 'ok';
  });
  await consumeCommands(client, partitionFor(command.guildId, Number(process.env.VOICE_PARTITIONS ?? 1)),
    handle, controller.signal);
  expect(reader.eval).toHaveBeenCalledTimes(1); // group setup only, no acknowledgement
  expect(handle).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
  expect(reader.disconnect).toHaveBeenCalledTimes(1);
});

it('bounds total UTF-8 command bytes independently of the per-title limit', async () => {
  const track = { id: 'x'.repeat(90), title: '🎵'.repeat(100), audio: { type: 'youtube' as const, videoId: '12345678901' } };
  expect(await sendCommand({} as Redis, { ...command, type: 'play', tracks: Array(1000).fill(track) })).toMatch(/smaller/);
});
