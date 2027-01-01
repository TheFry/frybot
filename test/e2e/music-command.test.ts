import { expect, it, jest } from '@jest/globals';
import type { Client } from 'discord.js';
import { randomUUID } from 'node:crypto';
import { consumeCommands } from '../../src/storage/CommandStream';
import { PlaylistRepository } from '../../src/storage/PlaylistRepository';
import { cleanupCommands, commandClient } from '../__fixtures__/command-client';

const mockRedis = commandClient();
jest.mock('../../src/helpers/redis', () => ({ redisClient: mockRedis }));
jest.mock('../../src/helpers/youtube', () => ({
  search: async () => [{ id: '12345678901', name: 'Test Song', type: 'video' }],
}));
const { runMusicCommand } = require('../../src/cmd_processor/music-command') as typeof import('../../src/cmd_processor/music-command');

it('deduplicates concurrent and completed music requests at the shared voice stream', async () => {
  process.env.VOICE_PARTITIONS = '1';
  const guildId = '111';
  const channelId = '222';
  const speakerId = '333';
  const guild = {
    available: true,
    members: { fetch: async () => ({ id: speakerId, user: { bot: false } }) },
    voiceStates: { fetch: async () => ({ id: speakerId, channelId }) },
  };
  const client = { isReady: () => true, guilds: { cache: new Map([[guildId, guild]]) } } as unknown as Client;
  const controller = new AbortController();
  const repo = new PlaylistRepository(mockRedis, channelId, guildId);
  const ids = { guildId, channelId, speakerId, requestId: randomUUID() };
  const play = () => runMusicCommand(client, { ...ids, type: 'play', query: 'test' }, controller.signal);
  const handled: string[] = [];
  const worker = consumeCommands(mockRedis, 0, async command => {
    handled.push(command.interactionId);
    const snapshot = await repo.read();
    await repo.apply('command:' + command.interactionId, snapshot.revision, { action: 'append', tracks: command.tracks! });
    return 'Queued.';
  }, controller.signal);
  try {
    const replies = await Promise.all([play(), play()]);
    expect([...replies, await play()]).toEqual(Array(3).fill({ status: 200, message: 'Queued.' }));
    expect(handled).toEqual(['api-' + ids.requestId]);
    expect(await runMusicCommand(client, { ...ids, requestId: randomUUID(), type: 'queue' }, controller.signal))
      .toEqual({ status: 200, message: '1 queued. Up next: Test Song' });
  } finally {
    controller.abort();
    await worker;
    await cleanupCommands(mockRedis, 'commands:{0}:api-' + ids.requestId,
      'playback:{222}:state', 'playback:{222}:queue', 'playback:{222}:op:command:api-' + ids.requestId);
  }
});
