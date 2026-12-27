import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import type { ChatInputCommandInteraction } from 'discord.js';
import { consumeCommands } from '../../src/storage/CommandStream';
import { PlaylistRepository } from '../../src/storage/PlaylistRepository';
import { createMockInteraction, createMockButtonInteraction, createMockMessage } from '../__mocks__/discord-interaction';
import { mockYTSearchResults } from '../__fixtures__/playlist-entries';
import { cleanupCommands, commandClient } from '../__fixtures__/command-client';

const mockClient = commandClient();
jest.mock('../../src/helpers/redis', () => ({ redisClient: mockClient }));
jest.mock('../../src/helpers/youtube', () => ({
  search: jest.fn().mockResolvedValue(mockYTSearchResults as never),
}));
const { execute } = require('../../src/cmd_processor/commands/play') as {
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
};

const controller = new AbortController();
const repo = new PlaylistRepository(mockClient, 'channel', 'guild');
let worker: Promise<void>;
beforeAll(() => {
  process.env.VOICE_PARTITIONS = '1';
  worker = consumeCommands(mockClient, 0, async cmd => {
    const state = await repo.read();
    await repo.apply(cmd.interactionId, state.revision, {
      action: cmd.type === 'next' ? 'next' : 'append', tracks: cmd.tracks!,
    });
    return 'Queued ' + cmd.tracks![0].title;
  }, controller.signal);
});
afterAll(async () => {
  controller.abort();
  await worker;
  await cleanupCommands(mockClient, 'commands:{0}:first', 'commands:{0}:second',
    'playback:{channel}:state', 'playback:{channel}:queue');
});

async function play(id: string, index: number, booleanNext: boolean) {
  const song = mockYTSearchResults[index];
  const message = createMockMessage();
  message.awaitMessageComponent.mockResolvedValue(createMockButtonInteraction(song.id, song.name) as never);
  const interaction = createMockInteraction({ channelId: 'channel', guildId: 'guild', id, booleanNext });
  jest.mocked(interaction.editReply).mockResolvedValue(message as never);
  await execute(interaction);
  expect(interaction.editReply).toHaveBeenLastCalledWith({ content: 'Queued ' + song.name, components: [] });
}

it('search -> selection -> stream -> playlist preserves next ordering and deduplicates a retry', async () => {
  await play('first', 0, false);
  await play('second', 1, true);
  await play('first', 0, false);
  expect(await repo.read()).toMatchObject({ revision: 'second', queued: 2 });
  expect(await repo.apply('start', 'second', { action: 'advance' })).toMatchObject({
    current: { id: 'second:0', title: 'Test Song 2', audio: { type: 'youtube', videoId: 'def456' } },
    queued: 1,
  });
  expect(await repo.apply('next', 'start', { action: 'advance' })).toMatchObject({
    current: { id: 'first:0', title: 'Test Song 1', audio: { type: 'youtube', videoId: 'abc123' } },
    queued: 0,
  });
});
