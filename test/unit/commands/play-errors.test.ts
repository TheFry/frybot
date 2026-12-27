import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ChatInputCommandInteraction } from 'discord.js';
import { createMockButtonInteraction, createMockInteraction, createMockMessage } from '../../__mocks__/discord-interaction';

// Exercise the real search -> play -> stream contracts. Only mock external I/O.
const mockGet = jest.fn();
const mockSubmit = jest.fn();
jest.mock('axios', () => ({ get: mockGet }));
jest.mock('../../../src/helpers/redis', () => ({ redisClient: { eval: mockSubmit } }));
jest.mock('../../../src/helpers/logger', () => ({ logConsole: jest.fn(), LogType: { Error: 1 } }));

const { execute } = require('../../../src/cmd_processor/commands/play') as {
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
};

describe('play failures', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('turns a YouTube 403 into a final reply without displaying a picker or waiting for input', async () => {
    mockGet.mockRejectedValueOnce({ response: { status: 403, data: { error: 'forbidden' } } } as never);
    const interaction = createMockInteraction();
    const message = createMockMessage();
    jest.mocked(interaction.editReply).mockResolvedValue(message as never);

    await execute(interaction);

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledWith('No YouTube results. Try another search or try again later.');
    expect(message.awaitMessageComponent).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  function selectSong() {
    mockGet.mockResolvedValueOnce({ data: {
      items: [{ snippet: { title: 'My song' }, id: { kind: 'youtube#video', videoId: 'abc' } }],
    } } as never);
    const interaction = createMockInteraction();
    const message = createMockMessage();
    message.awaitMessageComponent.mockResolvedValueOnce(createMockButtonInteraction('abc', 'My song') as never);
    jest.mocked(interaction.editReply).mockResolvedValue(message as never);
    return interaction;
  }

  it('does not claim success when the command stream is full', async () => {
    const interaction = selectSong();
    mockSubmit.mockResolvedValueOnce(null as never);
    await execute(interaction);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content: expect.stringContaining('queue is full'), components: [],
    });
  });

  it('never confirms a song when Valkey fails', async () => {
    const interaction = selectSong();
    mockSubmit.mockRejectedValueOnce(new Error('Valkey down') as never);
    await execute(interaction);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content: expect.stringContaining('Could not confirm'), components: [],
    });
  });
});
