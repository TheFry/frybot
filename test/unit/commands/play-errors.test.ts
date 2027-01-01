import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ChatInputCommandInteraction } from 'discord.js';
import { createMockButtonInteraction, createMockInteraction, createMockMessage } from '../../__mocks__/discord-interaction';

// Exercise the real search -> play -> stream contracts. Only mock external I/O.
const mockFetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
afterAll(() => mockFetch.mockRestore());
const mockSubmit = jest.fn();
jest.mock('../../../src/helpers/redis', () => ({ redisClient: { eval: mockSubmit } }));
jest.mock('../../../src/helpers/logger', () => ({ logConsole: jest.fn(), LogType: { Error: 1 } }));

const { execute } = require('../../../src/cmd_processor/commands/play') as {
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
};

describe('play failures', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('turns a YouTube 403 into a final reply without displaying a picker or waiting for input', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ error: 'forbidden' }, { status: 403 }));
    const interaction = createMockInteraction();
    const message = createMockMessage();
    jest.mocked(interaction.editReply).mockResolvedValue(message as never);

    await execute(interaction);

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledWith('No YouTube results. Try another search or try again later.');
    expect(message.awaitMessageComponent).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  function selectSong() {
    mockFetch.mockResolvedValueOnce(Response.json({
      items: [{ snippet: { title: 'My song' }, id: { kind: 'youtube#video', videoId: 'abc' } }],
    }));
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
