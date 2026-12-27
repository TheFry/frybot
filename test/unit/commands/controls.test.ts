import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import type { ChatInputCommandInteraction } from 'discord.js';
import { createMockInteraction } from '../../__mocks__/discord-interaction';

const mockSend = jest.fn().mockResolvedValue('Applied.' as never);
jest.mock('../../../src/helpers/redis', () => ({ redisClient: {} }));
jest.mock('../../../src/storage/CommandStream', () => ({ sendCommand: mockSend }));

describe.each([
  ['pause', 'Pausing queue'],
  ['unpause', 'Unpausing queue'],
  ['stop', 'Clearing the queue'],
  ['skip', 'Skipping Song'],
  ['replay', 'Replaying...'],
])('%s command', (type, status) => {
  const { execute } = require('../../../src/cmd_processor/commands/' + type) as {
    execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
  };
  beforeEach(() => { jest.clearAllMocks(); });

  it('routes by guild and reports the actual worker reply', async () => {
    const interaction = createMockInteraction({ channelId: '12345', guildId: '6789' });
    await execute(interaction);
    expect(interaction.reply).toHaveBeenCalledWith(status);
    expect(mockSend).toHaveBeenCalledWith({}, {
      type, channelId: '12345', guildId: '6789', interactionId: interaction.id,
    });
    expect(interaction.editReply).toHaveBeenCalledWith('Applied.');
  });

  it.each([true, false])('rejects a missing voice channel (cached guild: %s)', async cached => {
    const interaction = createMockInteraction({ channelId: null });
    if(!cached) Object.assign(interaction, { inCachedGuild: () => false, member: null });
    await execute(interaction);
    expect(interaction.editReply).toHaveBeenCalledWith('You need to be in a voice channel to run this command');
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('exposes the production command name', () => {
    const savedDebug = process.env.DEBUG;
    delete process.env.DEBUG;
    try {
      jest.isolateModules(() => {
        expect(require('../../../src/cmd_processor/commands/' + type).data.name).toBe(type);
      });
    } finally {
      if(savedDebug !== undefined) process.env.DEBUG = savedDebug;
    }
  });
});

it('reports unavailable storage without submitting or confirming playback', async () => {
  const redis = require('../../../src/helpers/redis');
  const client = redis.redisClient;
  redis.redisClient = null;
  mockSend.mockClear();
  try {
    const interaction = createMockInteraction();
    await require('../../../src/cmd_processor/commands/pause').execute(interaction);
    expect(mockSend).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(expect.stringContaining('Could not confirm'));
  } finally {
    redis.redisClient = client;
  }
});
