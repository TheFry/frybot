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

describe('play playlist URLs', () => {
  beforeEach(() => { jest.clearAllMocks(); });
  const first = { snippet: { title: 'One', resourceId: { videoId: 'abc-_567890' } } };
  const second = { snippet: { title: 'Two', resourceId: { videoId: 'def-_567890' } } };
  const url = 'https://www.youtube.com/playlist?list=PL_1-2&si=private';

  it.each([
    [url, false],
    ['https://music.youtube.com/playlist?list=PL_1-2', true],
    ['https://m.youtube.com/watch?v=abc-_567890&list=PL_1-2&index=2', true],
    ['https://youtu.be/abc-_567890?list=PL_1-2', false],
  ] as const)('queues a single ordered batch for %s', async (queryString, booleanNext) => {
    mockFetch.mockResolvedValueOnce(Response.json({ items: [first], nextPageToken: 'more' }))
      .mockResolvedValueOnce(Response.json({ items: [second, first] }));
    mockSubmit.mockResolvedValueOnce('!Queued 3 songs.' as never);
    const interaction = createMockInteraction({ queryString, booleanNext });
    await execute(interaction);

    expect(mockFetch).toHaveBeenCalledTimes(2);
    const request = new URL(String(mockFetch.mock.calls[0][0]));
    expect(request.origin + request.pathname).toBe('https://www.googleapis.com/youtube/v3/playlistItems');
    expect(request.searchParams.get('playlistId')).toBe('PL_1-2');
    expect(request.searchParams.has('si')).toBe(false);
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockSubmit.mock.calls[0][4] as string)).toMatchObject({
      type: booleanNext ? 'next' : 'play', interactionId: interaction.id,
      tracks: ['abc-_567890', 'def-_567890', 'abc-_567890'].map((videoId, index) => ({
        id: interaction.id + ':' + index, audio: { type: 'youtube', videoId },
      })),
    });
    expect(interaction.reply).toHaveBeenCalledWith({ content: 'Loading YouTube playlist...' });
    expect(interaction.editReply).toHaveBeenCalledWith({ content: 'Queued 3 songs.', components: [] });
  });

  it.each([
    'https://youtube.com/playlist',
    'https://youtube.com/playlist?list=',
    'https://youtube.com/playlist?list=A&list=B',
    'https://youtube.com/playlist?list=PL%26evil',
    'https://youtube.com.evil.test/playlist?list=A',
    'https://evil.test@youtube.com/playlist?list=A',
    'https://youtube.com:9000/playlist?list=A',
    'https://youtube.com:invalid/playlist?list=PL_123&si=example',
    'www.youtube.com/playlist?list=PL_123&si=example',
    'ftp://youtube.com/playlist?list=A',
    'https://youtu.be/bad/other?list=A',
  ])('does not search or enqueue invalid playlist URL %s', async queryString => {
    const interaction = createMockInteraction({ queryString });
    await execute(interaction);
    expect(interaction.reply).toHaveBeenCalledWith({ content: 'Loading YouTube playlist...' });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(expect.stringContaining('valid YouTube playlist URL'));
  });

  it('keeps video-only links on the single-song search path', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ items: [] }));
    await execute(createMockInteraction({ queryString: 'https://youtu.be/abc-_567890' }));
    expect(new URL(String(mockFetch.mock.calls[0][0])).pathname).toBe('/youtube/v3/search');
  });

  it('does not enqueue a partial playlist after a page error', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ items: [first], nextPageToken: 'more' }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const interaction = createMockInteraction({ queryString: url });
    await execute(interaction);
    expect(interaction.editReply).toHaveBeenCalledWith(expect.stringContaining('No songs added'));
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('checks voice membership again after resolving the playlist', async () => {
    const interaction = createMockInteraction({ queryString: url });
    mockFetch.mockImplementationOnce(async () => {
      Object.assign(interaction.member!, { voice: { channelId: 'moved' } });
      return Response.json({ items: [first] });
    });
    await execute(interaction);
    expect(mockSubmit).not.toHaveBeenCalled();
    expect(interaction.editReply).toHaveBeenCalledWith(expect.objectContaining({
      content: expect.stringContaining('voice channel changed'),
    }));
  });
});
