import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { ChatInputCommandInteraction } from 'discord.js';
import { createMockInteraction, createMockButtonInteraction, createMockMessage } from '../../__mocks__/discord-interaction';
import { mockYTSearchResults } from '../../__fixtures__/playlist-entries';

const mockAddSong = jest.fn().mockResolvedValue([] as never);
const mockCheckIfWatched = jest.fn().mockResolvedValue(undefined as never);
const mockSetnx = jest.fn().mockResolvedValue(1 as never);

jest.mock('../../../src/helpers/redis', () => ({
  redisClient: {
    setnx: mockSetnx,
    checkIfWatched: mockCheckIfWatched,
  },
  newClient: jest.fn(),
}));

jest.mock('../../../src/helpers/playlist', () => ({
  addSong: mockAddSong,
  PlaylistEntry: {},
}));

jest.mock('../../../src/helpers/youtube', () => ({
  search: jest.fn().mockResolvedValue(mockYTSearchResults as never),
}));

 
const { execute } = require('../../../src/cmd_processor/commands/play') as {
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
};

const yt = require('../../../src/helpers/youtube') as { search: ReturnType<typeof jest.fn> };

describe('play command', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('enqueues song when user selects from search results', async () => {
    const mockMsg = createMockMessage();
    const btnInteraction = createMockButtonInteraction('abc123', 'Test Song 1');
    mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

    const interaction = createMockInteraction({ channelId: '12345', guildId: '99999', queryString: 'test query' });
    (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

    await execute(interaction);

    const { filter } = mockMsg.awaitMessageComponent.mock.calls[0][0] as { filter: (event: unknown) => boolean };
    expect(filter({ customId: 'abc123', user: { id: 'other' } })).toBe(false);
    expect(filter({ customId: 'not-offered', user: interaction.user })).toBe(false);
    expect(filter(btnInteraction)).toBe(true);
    expect(interaction.reply).toHaveBeenCalledWith({ content: 'Searching youtube for test query' });
    expect(yt.search).toHaveBeenCalledWith('test query', 5, 'video', process.env['YT_TOKEN']);
    expect(btnInteraction.update).toHaveBeenCalledWith({ content: 'Adding Test Song 1 to queue...', components: [] });
    expect(interaction.editReply).toHaveBeenLastCalledWith({ content: 'Added Test Song 1 to queue', components: [] });
    expect(mockSetnx).toHaveBeenCalledWith('discord:channel:12345:guild-id', '99999');
    expect(mockSetnx.mock.invocationCallOrder[0]).toBeLessThan(mockAddSong.mock.invocationCallOrder[0]);
    expect(mockAddSong.mock.invocationCallOrder[0]).toBeLessThan(mockCheckIfWatched.mock.invocationCallOrder[0]);
    expect(mockAddSong).toHaveBeenCalledWith('12345', [
      expect.objectContaining({
        youtubeVideoId: 'abc123',
        youtubeVideoTitle: 'Test Song 1',
      })
    ], false);
  });

  it.each([null, 'other-channel'])('does not queue if the requester moves to %s before selection', async channelId => {
    const interaction = createMockInteraction();
    const message = createMockMessage();
    message.awaitMessageComponent.mockImplementation(async () => {
      Object.assign(interaction.member!, { voice: { channelId } });
      return createMockButtonInteraction('abc123', 'Test Song 1');
    });
    jest.mocked(interaction.editReply).mockResolvedValue(message as never);
    await execute(interaction);
    expect(interaction.editReply).toHaveBeenLastCalledWith(expect.objectContaining({
      content: expect.stringContaining('voice channel changed'),
    }));
    expect(mockSetnx).not.toHaveBeenCalled();
    expect(mockAddSong).not.toHaveBeenCalled();
  });

  it('rejects non-guild interactions without dereferencing a missing member', async () => {
    const interaction = createMockInteraction();
    Object.assign(interaction, { member: null, inCachedGuild: () => false });
    await execute(interaction);
    expect(interaction.editReply).toHaveBeenCalledWith('You must be in a voice channel to play music!');
    expect(yt.search).not.toHaveBeenCalled();
  });

  it('replies with error when user is not in a voice channel', async () => {
    const interaction = createMockInteraction({ channelId: null, queryString: 'test' });
    await execute(interaction);

    expect(interaction.editReply).toHaveBeenCalledWith('You must be in a voice channel to play music!');
    expect(mockAddSong).not.toHaveBeenCalled();
  });

  it('stops before showing a picker when YouTube returns no results', async () => {
    yt.search.mockResolvedValueOnce([] as never);
    const mockMsg = createMockMessage();
    const interaction = createMockInteraction({ channelId: '12345', queryString: 'test' });
    (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValueOnce(mockMsg as never);

    await execute(interaction);

    expect(interaction.editReply).toHaveBeenCalledTimes(1);
    expect(interaction.editReply).toHaveBeenCalledWith('No YouTube results. Try another search or try again later.');
    expect(mockMsg.awaitMessageComponent).not.toHaveBeenCalled();
    expect(mockAddSong).not.toHaveBeenCalled();
  });

  it('handles button click timeout', async () => {
    const mockMsg = createMockMessage();
    mockMsg.awaitMessageComponent.mockRejectedValue(new Error('Timeout') as never);

    const interaction = createMockInteraction({ channelId: '12345', queryString: 'test' });
    (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValueOnce(mockMsg as never);

    await execute(interaction);

    expect(interaction.editReply).toHaveBeenCalledWith({ content: 'Timeout waiting for input', components: [] });
    expect(mockAddSong).not.toHaveBeenCalled();
  });

  it('uses inFront=true when next option is set', async () => {
    const mockMsg = createMockMessage();
    const btnInteraction = createMockButtonInteraction('abc123', 'Test Song 1');
    mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

    const interaction = createMockInteraction({ channelId: '12345', guildId: '99999', queryString: 'test', booleanNext: true });
    (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

    await execute(interaction);

    expect(mockAddSong).toHaveBeenCalledWith('12345', expect.anything(), true);
  });

  it('returns when query is null', async () => {
    const interaction = createMockInteraction({ channelId: '12345', queryString: null });
    await execute(interaction);

    expect(yt.search).not.toHaveBeenCalled();
    expect(mockAddSong).not.toHaveBeenCalled();
  });

  it('truncates button label when song name exceeds 80 characters', async () => {
    const longName = 'A'.repeat(85);
    yt.search.mockResolvedValueOnce([
      { name: longName, id: 'trunc1', type: 'video' },
    ] as never);

    const mockMsg = createMockMessage();
    const btnInteraction = createMockButtonInteraction('trunc1', longName.slice(0, 80));
    mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

    const interaction = createMockInteraction({ channelId: '12345', guildId: '99999', queryString: 'long title' });
    (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

    await execute(interaction);

    expect(mockAddSong).toHaveBeenCalledWith('12345', [
      expect.objectContaining({ youtubeVideoId: 'trunc1' }),
    ], false);
  });

  it('returns without adding song when button has no label', async () => {
    const { ButtonComponent } = jest.requireMock('discord.js') as { ButtonComponent: unknown };
    void ButtonComponent;

    const mockMsg = createMockMessage();
    const btnInteraction = createMockButtonInteraction('abc123', undefined);
    // Override component to have null label
    (btnInteraction as unknown as { component: { label: null } }).component = { label: null };
    mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

    const interaction = createMockInteraction({ channelId: '12345', queryString: 'test' });
    (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

    await execute(interaction);

    expect(mockAddSong).not.toHaveBeenCalled();
  });
});

it('loads play module without DEBUG set (covers false branch of DEBUG ternary)', () => {
  const savedDebug = process.env['DEBUG'];
  delete process.env['DEBUG'];
  jest.isolateModules(() => {
     
    require('../../../src/cmd_processor/commands/play');
  });
  if (savedDebug !== undefined) process.env['DEBUG'] = savedDebug;
});
