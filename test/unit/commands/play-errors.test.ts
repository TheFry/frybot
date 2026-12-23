import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ChatInputCommandInteraction } from 'discord.js';
import { createMockButtonInteraction, createMockInteraction, createMockMessage } from '../../__mocks__/discord-interaction';

// Exercise the real search -> play -> playlist -> queue contracts. Only mock external I/O.
const mockGet = jest.fn();
const mockEnqueue = jest.fn();
const mockSetnx = jest.fn();
const mockCheckIfWatched = jest.fn();
jest.mock('axios', () => ({ get: mockGet }));
jest.mock('../../../src/helpers/redis', () => ({
  redisClient: { enqueue: mockEnqueue, setnx: mockSetnx, checkIfWatched: mockCheckIfWatched },
}));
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
    expect(mockEnqueue).not.toHaveBeenCalled();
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

  it('warns when a song is queued but the voice bot could not be notified', async () => {
    const interaction = selectSong();
    mockEnqueue.mockResolvedValueOnce(['OK', 1] as never);
    mockCheckIfWatched.mockRejectedValueOnce(new Error('Redis down') as never);

    await execute(interaction);

    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenLastCalledWith({
      content: 'Added My song to queue. Could not notify the voice bot; playback may be delayed.',
      components: [],
    });
  });

  it.each(['channel registration', 'enqueue'])('never confirms a song when Redis fails at %s', async step => {
    const interaction = selectSong();
    const failingCall = step === 'enqueue' ? mockEnqueue : mockSetnx;
    failingCall.mockRejectedValueOnce(new Error('Redis down') as never);

    await execute(interaction);

    expect(failingCall).toHaveBeenCalled();
    expect(mockCheckIfWatched).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenLastCalledWith({ content: 'Error adding My song to queue.', components: [] });
    expect(interaction.editReply).not.toHaveBeenCalledWith(expect.objectContaining({ content: expect.stringMatching(/^Added/) }));
  });
});
