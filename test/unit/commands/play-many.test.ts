import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { ChatInputCommandInteraction } from 'discord.js';
import { createMockInteraction, createMockModalSubmission } from '../../__mocks__/discord-interaction';
import { mockYTSearchResults } from '../../__fixtures__/playlist-entries';

const mockAddSong = jest.fn().mockResolvedValue([] as never);
const mockSetnx = jest.fn().mockResolvedValue(1 as never);
const mockCheckIfWatched = jest.fn().mockResolvedValue(undefined as never);

jest.mock('../../../src/helpers/redis', () => ({
  redisClient: {
    setnx: mockSetnx,
    checkIfWatched: mockCheckIfWatched,
  },
  newClient: jest.fn(),
}));

jest.mock('../../../src/helpers/playlist', () => ({
  addSong: mockAddSong,
}));

jest.mock('../../../src/helpers/youtube', () => ({
  list: jest.fn().mockResolvedValue(mockYTSearchResults.slice(0, 2) as never),
}));

jest.mock('../../../src/helpers/logger', () => ({
  logConsole: jest.fn(),
  LogType: { Error: 1, Warn: 2, Debug: 3 },
}));

 
const { execute } = require('../../../src/cmd_processor/commands/play-many') as {
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
};

const yt = require('../../../src/helpers/youtube') as { list: ReturnType<typeof jest.fn> };

describe('play-many command', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  it('replies with error when user is not in a voice channel', async () => {
    const interaction = createMockInteraction({ channelId: null });
    await execute(interaction);

    expect(interaction.reply).toHaveBeenCalledWith('You must be in a voice channel to play music!');
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.showModal).not.toHaveBeenCalled();
    expect(mockAddSong).not.toHaveBeenCalled();
  });

  it('enqueues songs when modal has valid YouTube URLs', async () => {
    const validLinks = [
      'https://www.youtube.com/watch?v=abc12345678',
      'https://www.youtube.com/watch?v=def45678901',
    ].join('\n');

    const modalSubmission = createMockModalSubmission({});
    // Override getTextInputValue to return our links for any field
    (modalSubmission.fields.getTextInputValue as ReturnType<typeof jest.fn>).mockReturnValue(validLinks);

    const interaction = createMockInteraction({ channelId: '12345', guildId: '99999' });
    (interaction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

    await execute(interaction);

    const modal = jest.mocked(interaction.showModal).mock.calls[0][0] as { toJSON(): { custom_id: string } };
    const { custom_id: customId } = modal.toJSON();
    const options = jest.mocked(interaction.awaitModalSubmit).mock.calls[0][0];
    const filter = options.filter as (event: unknown) => boolean;
    expect(filter({ customId, user: { id: 'other' } })).toBe(false);
    expect(filter({ customId: 'wrong', user: interaction.user })).toBe(false);
    expect(filter({ customId, user: interaction.user })).toBe(true);
    expect(yt.list).toHaveBeenCalledWith(['abc12345678', 'def45678901'], 'video', process.env['YT_TOKEN']);
    expect(mockAddSong).toHaveBeenCalled();
    expect(mockSetnx).toHaveBeenCalledWith('discord:channel:12345:guild-id', '99999');
    expect(mockSetnx.mock.invocationCallOrder[0]).toBeLessThan(mockAddSong.mock.invocationCallOrder[0]);
    expect(mockAddSong.mock.invocationCallOrder[0]).toBeLessThan(mockCheckIfWatched.mock.invocationCallOrder[0]);
    expect(modalSubmission.editReply).toHaveBeenLastCalledWith('Queued 2 of 2 songs.');
  });

  it.each(['modal', 'metadata'])('refuses to queue if the requester leaves during %s', async stage => {
    const interaction = createMockInteraction();
    const submission = createMockModalSubmission({});
    jest.mocked(submission.fields.getTextInputValue).mockReturnValue('https://youtu.be/dQw4w9WgXcQ');
    const leave = () => Object.assign(interaction.member!, { voice: { channelId: null } });
    jest.mocked(interaction.awaitModalSubmit).mockImplementation(async () => {
      if(stage === 'modal') leave();
      return submission;
    });
    if(stage === 'metadata') {
      yt.list.mockImplementationOnce(async () => {
        leave();
        return mockYTSearchResults;
      });
    }
    await execute(interaction);
    if(stage === 'modal') expect(yt.list).not.toHaveBeenCalled();
    expect(submission.editReply).toHaveBeenLastCalledWith(expect.stringContaining('voice channel changed'));
    expect(mockAddSong).not.toHaveBeenCalled();
    expect(mockSetnx).not.toHaveBeenCalled();
  });

  it('rejects non-guild interactions before opening a modal', async () => {
    const interaction = createMockInteraction();
    Object.assign(interaction, { member: null, inCachedGuild: () => false });
    await execute(interaction);
    expect(interaction.showModal).not.toHaveBeenCalled();
  });

  async function submitTwoLinks() {
    const submission = createMockModalSubmission({});
    jest.mocked(submission.fields.getTextInputValue).mockReturnValue(
      'https://www.youtube.com/watch?v=abc12345678\nhttps://www.youtube.com/watch?v=def45678901'
    );
    const interaction = createMockInteraction();
    jest.mocked(interaction.awaitModalSubmit).mockResolvedValue(submission);
    await execute(interaction);
    return submission;
  }

  it('does not reserve a bot or report success when YouTube returns no videos', async () => {
    yt.list.mockResolvedValueOnce([] as never);
    const submission = await submitTwoLinks();
    expect(submission.editReply).toHaveBeenLastCalledWith('No videos found. Check the links or try again later.');
    expect(mockSetnx).not.toHaveBeenCalled();
    expect(mockAddSong).not.toHaveBeenCalled();
    expect(mockCheckIfWatched).not.toHaveBeenCalled();
  });

  it('does not notify a voice bot when every enqueue fails', async () => {
    mockAddSong.mockResolvedValueOnce([{ content: 'Error 1' }, { content: 'Error 2' }] as never);
    const submission = await submitTwoLinks();
    expect(submission.editReply).toHaveBeenLastCalledWith('Error adding songs');
    expect(mockCheckIfWatched).not.toHaveBeenCalled();
  });

  it('notifies after partial enqueue and discloses a failed notification without retrying', async () => {
    mockAddSong.mockResolvedValueOnce([{ content: 'Error 2' }] as never);
    mockCheckIfWatched.mockRejectedValueOnce(new Error('Redis down') as never);
    const submission = await submitTwoLinks();
    expect(mockAddSong).toHaveBeenCalledTimes(1);
    expect(mockCheckIfWatched).toHaveBeenCalledTimes(1);
    expect(submission.editReply).toHaveBeenLastCalledWith(
      'Queued 1 of 2 songs. Could not notify the voice bot; playback may be delayed.'
    );
  });

  it('counts missing metadata against the original request even when list consumes its input', async () => {
    yt.list.mockImplementationOnce((ids: unknown) => {
      (ids as string[]).splice(0);
      return Promise.resolve(mockYTSearchResults.slice(0, 1));
    });
    const submission = await submitTwoLinks();
    expect(mockCheckIfWatched).toHaveBeenCalledTimes(1);
    expect(submission.editReply).toHaveBeenLastCalledWith('Queued 1 of 2 songs.');
  });

  it('reports bad links alongside valid ones', async () => {
    yt.list.mockResolvedValueOnce(mockYTSearchResults.slice(0, 1) as never);
    const mixedLinks = [
      'https://www.youtube.com/watch?v=abc12345678',
      '',
      'not-a-url',
      'https://www.youtube.com/watch?v=abc',
      'https://example.com',
    ].join('\n');

    const modalSubmission = createMockModalSubmission({});
    (modalSubmission.fields.getTextInputValue as ReturnType<typeof jest.fn>).mockReturnValue(mixedLinks);

    const interaction = createMockInteraction({ channelId: '12345', guildId: '99999' });
    (interaction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

    await execute(interaction);

    expect(modalSubmission.editReply).toHaveBeenCalledWith(
      expect.stringContaining('Invalid Links: 3 skipped.')
    );
    expect(yt.list).toHaveBeenCalledWith(['abc12345678'], 'video', process.env['YT_TOKEN']);
  });

  it('returns early when no valid links provided', async () => {
    const badLinks = ['not-a-url', 'also-not-a-url'].join('\n');

    const modalSubmission = createMockModalSubmission({});
    (modalSubmission.fields.getTextInputValue as ReturnType<typeof jest.fn>).mockReturnValue(badLinks);

    const interaction = createMockInteraction({ channelId: '12345', guildId: '99999' });
    (interaction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

    await execute(interaction);

    expect(modalSubmission.editReply).toHaveBeenCalledWith('No valid links provided');
    expect(mockAddSong).not.toHaveBeenCalled();
  });

  it('handles modal timeout', async () => {
    const interaction = createMockInteraction({ channelId: '12345' });
    (interaction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockRejectedValue(new Error('Timeout') as never);

    await execute(interaction);

    expect(mockAddSong).not.toHaveBeenCalled();
  });

  it('logs error and replies when addSong throws', async () => {
    mockAddSong.mockRejectedValueOnce(new Error('redis down') as never);

    const validLinks = 'https://www.youtube.com/watch?v=abc12345678';
    const modalSubmission = createMockModalSubmission({});
    (modalSubmission.fields.getTextInputValue as ReturnType<typeof jest.fn>).mockReturnValue(validLinks);

    const interaction = createMockInteraction({ channelId: '12345', guildId: '99999' });
    (interaction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

    await execute(interaction);

    const { logConsole } = require('../../../src/helpers/logger') as { logConsole: ReturnType<typeof jest.fn> };
    expect(logConsole).toHaveBeenCalled();
    expect(modalSubmission.editReply).toHaveBeenCalledWith('Error adding songs');
  });
});

it('loads play-many module without DEBUG set (covers false branch of DEBUG ternary)', () => {
  const savedDebug = process.env['DEBUG'];
  delete process.env['DEBUG'];
  jest.isolateModules(() => {
     
    require('../../../src/cmd_processor/commands/play-many');
  });
  if (savedDebug !== undefined) process.env['DEBUG'] = savedDebug;
});
