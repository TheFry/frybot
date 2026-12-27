import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import type { ChatInputCommandInteraction } from 'discord.js';
import { consumeCommands, VoiceCommand } from '../../src/storage/CommandStream';
import { createMockInteraction } from '../__mocks__/discord-interaction';
import { cleanupCommands, commandClient } from '../__fixtures__/command-client';

const mockClient = commandClient();
jest.mock('../../src/helpers/redis', () => ({ redisClient: mockClient }));

const controller = new AbortController();
const received: VoiceCommand[] = [];
const types = ['pause', 'unpause', 'skip', 'replay', 'stop'];
let worker: Promise<void>;

beforeAll(() => {
  process.env.VOICE_PARTITIONS = '1';
  worker = consumeCommands(mockClient, 0, async cmd => {
    received.push(cmd);
    return 'Applied ' + cmd.type;
  }, controller.signal);
});

afterAll(async () => {
  controller.abort();
  await worker;
  await cleanupCommands(mockClient, ...types.map(type => 'commands:{0}:request-' + type));
});

it.each(types)('routes /%s through the stream and reports the worker result', async type => {
  const { execute } = require('../../src/cmd_processor/commands/' + type) as {
    execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
  };
  const interaction = createMockInteraction({ id: 'request-' + type, channelId: 'channel', guildId: 'guild' });
  await execute(interaction);
  expect(received.at(-1)).toMatchObject({
    type, channelId: 'channel', guildId: 'guild', interactionId: interaction.id,
  });
  expect(interaction.editReply).toHaveBeenCalledWith('Applied ' + type);
  expect(await mockClient.xlen('commands:{0}')).toBe(0);
});
