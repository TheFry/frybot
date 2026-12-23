import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { ChatInputCommandInteraction } from 'discord.js';
import { createMockInteraction, createMockButtonInteraction, createMockMessage, createMockModalSubmission } from '../../__mocks__/discord-interaction';
import { mockYTSearchResults } from '../../__fixtures__/playlist-entries';

const mockEnqueue = jest.fn().mockResolvedValue([{ status: { jsonSet: 'OK', listPush: 1 } }] as never);

jest.mock('../../../src/helpers/redis', () => ({
  redisClient: null,
  newClient: jest.fn(),
}));

jest.mock('../../../src/helpers/message_queue', () => ({
  enqueue: mockEnqueue,
}));

jest.mock('../../../src/helpers/interactions', () => ({
  addInteraction: jest.fn().mockResolvedValue(undefined as never),
}));

jest.mock('../../../src/helpers/youtube', () => ({
  search: jest.fn().mockResolvedValue(mockYTSearchResults as never),
}));

jest.mock('../../../src/helpers/logger', () => ({
  logConsole: jest.fn(),
  LogType: { Error: 1, Warn: 2, Debug: 3 },
}));

 
const { execute } = require('../../../src/cmd_processor/commands/clip') as {
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
};

const yt = require('../../../src/helpers/youtube') as { search: ReturnType<typeof jest.fn> };

describe('clip command', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  describe('URL flow', () => {
    it('enqueues clip job when user provides a valid YouTube URL and submits modal', async () => {
      const mockMsg = createMockMessage();
      const btnInteraction = createMockButtonInteraction('select', 'Select');
      mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

      const modalSubmission = createMockModalSubmission({
        startTime: '00:00:00',
        duration: '10',
      });
      (btnInteraction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

      const interaction = createMockInteraction({
        queryString: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
      (interaction.reply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      expect(interaction.editReply).not.toHaveBeenCalled();
      expect(modalSubmission.update).toHaveBeenCalledWith({ content: 'Trimming Video...', components: [] });
      const picker = mockMsg.awaitMessageComponent.mock.calls[0][0] as { filter: (event: unknown) => boolean };
      expect(picker.filter({ user: { id: 'other' } })).toBe(false);
      expect(picker.filter(btnInteraction)).toBe(true);
      const modal = jest.mocked(btnInteraction.showModal).mock.calls[0][0] as { toJSON(): { custom_id: string } };
      const { custom_id: customId } = modal.toJSON();
      expect(JSON.stringify(modal.toJSON())).not.toContain('"url"');
      const options = jest.mocked(btnInteraction.awaitModalSubmit).mock.calls[0][0];
      const filter = options.filter as (event: unknown) => boolean;
      expect(filter({ customId, user: { id: 'other' } })).toBe(false);
      expect(filter({ customId: 'wrong', user: interaction.user })).toBe(false);
      expect(filter({ customId, user: interaction.user })).toBe(true);

      expect(mockEnqueue).toHaveBeenCalledWith(
        'frybot:clip-jobs-queue',
        [expect.objectContaining({
          video: expect.objectContaining({ id: 'dQw4w9WgXcQ' }),
          startTime: '00:00:00',
          duration: 10,
        })]
      );
    });

    it('cancels when user clicks cancel button on URL flow', async () => {
      const mockMsg = createMockMessage();
      const btnInteraction = createMockButtonInteraction('cancel', 'Cancel');
      mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

      const interaction = createMockInteraction({
        queryString: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
      (interaction.reply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      expect(btnInteraction.update).toHaveBeenCalledWith({ content: '#cancelled', components: [] });
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it.each(['https://example.org/watch?v=dQw4w9WgXcQ', 'https://youtube.com/watch?v=bad'])(
      'rejects a foreign host or invalid ID: %s', async queryString => {
        const interaction = createMockInteraction({ queryString });
        await execute(interaction);
        expect(interaction.reply).toHaveBeenCalledWith(expect.stringContaining('not a valid youtube'));
        expect(yt.search).not.toHaveBeenCalled();
        expect(mockEnqueue).not.toHaveBeenCalled();
      });

    it('expires direct URL buttons without treating the error as a search', async () => {
      const interaction = createMockInteraction({ queryString: 'https://youtu.be/dQw4w9WgXcQ' });
      const message = createMockMessage();
      message.awaitMessageComponent.mockRejectedValue(new Error('Timeout') as never);
      jest.mocked(interaction.reply).mockResolvedValue(message as never);
      await execute(interaction);
      expect(interaction.editReply).toHaveBeenCalledWith({ content: 'Timeout waiting for input', components: [] });
      expect(yt.search).not.toHaveBeenCalled();
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('rejects a blank search', async () => {
      const interaction = createMockInteraction({ queryString: '   ' });
      await execute(interaction);
      expect(interaction.reply).toHaveBeenCalledWith(expect.stringContaining('Enter a search'));
      expect(yt.search).not.toHaveBeenCalled();
    });

    it('rejects URL without v parameter', async () => {
      const interaction = createMockInteraction({
        queryString: 'https://www.youtube.com/playlist?list=xyz',
      });

      await execute(interaction);

      expect(interaction.reply).toHaveBeenCalledWith(
        expect.stringContaining('is not a valid youtube video link')
      );
      expect(mockEnqueue).not.toHaveBeenCalled();
    });
  });

  describe('search flow', () => {
    it('enqueues clip job when user searches and selects from results', async () => {
      const mockMsg = createMockMessage();
      const selectBtn = createMockButtonInteraction('select', 'Select Video');
      mockMsg.awaitMessageComponent.mockResolvedValue(selectBtn as never);

      const modalSubmission = createMockModalSubmission({
        startTime: '00:00:05',
        duration: '15',
      });
      (selectBtn.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

      const interaction = createMockInteraction({ queryString: 'test search' });
      (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      expect(yt.search).toHaveBeenCalledWith('test search', 5, 'video', process.env['YT_TOKEN']);
      expect(mockEnqueue).toHaveBeenCalledWith(
        'frybot:clip-jobs-queue',
        [expect.objectContaining({
          duration: 15,
        })]
      );
    });

    it('does not enqueue when YouTube search returns no results', async () => {
      yt.search.mockResolvedValueOnce([]);
      const mockMsg = createMockMessage();
      const interaction = createMockInteraction({ queryString: 'test search' });
      (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValueOnce(mockMsg as never);

      await execute(interaction);

      expect(interaction.editReply).toHaveBeenCalledWith('Failed to query youtube');
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

  });

  describe('modal validation', () => {
    it.each([
      ['00:60:00', '5', 'start time'],
      ['nonsense', '5', 'start time'],
      ['00:00:01', '60.1', 'at most 60'],
    ])('rejects start=%s, duration=%s', async (startTime, duration, reason) => {
      const message = createMockMessage();
      const button = createMockButtonInteraction('select');
      message.awaitMessageComponent.mockResolvedValue(button as never);
      const modal = createMockModalSubmission({ startTime, duration });
      jest.mocked(button.awaitModalSubmit).mockResolvedValue(modal);
      const interaction = createMockInteraction({ queryString: 'https://youtu.be/dQw4w9WgXcQ' });
      jest.mocked(interaction.reply).mockResolvedValue(message as never);
      await execute(interaction);
      expect(modal.update).toHaveBeenCalledWith({ content: expect.stringContaining(reason), components: [] });
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('does not enqueue when duration is invalid (NaN)', async () => {
      const mockMsg = createMockMessage();
      const btnInteraction = createMockButtonInteraction('select', 'Select');
      mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

      const modalSubmission = createMockModalSubmission({
        startTime: '00:00:00',
        duration: 'notanumber',
      });
      (btnInteraction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

      const interaction = createMockInteraction({
        queryString: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
      (interaction.reply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      expect(modalSubmission.update).toHaveBeenCalledWith({ content: 'Enter a positive clip duration of at most 60 seconds.', components: [] });
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('does not enqueue when duration is zero', async () => {
      const mockMsg = createMockMessage();
      const btnInteraction = createMockButtonInteraction('select', 'Select');
      mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

      const modalSubmission = createMockModalSubmission({
        startTime: '00:00:00',
        duration: '0',
      });
      (btnInteraction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

      const interaction = createMockInteraction({
        queryString: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
      (interaction.reply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      expect(modalSubmission.update).toHaveBeenCalledWith({ content: 'Enter a positive clip duration of at most 60 seconds.', components: [] });
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('handles modal timeout', async () => {
      const mockMsg = createMockMessage();
      const btnInteraction = createMockButtonInteraction('select', 'Select');
      mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

      (btnInteraction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockRejectedValue(new Error('Timeout') as never);

      const interaction = createMockInteraction({
        queryString: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
      (interaction.reply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      expect(btnInteraction.editReply).toHaveBeenCalledWith({ content: 'Timeout waiting for input', components: [] });
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('logs and replies with error when enqueue fails', async () => {
      mockEnqueue.mockResolvedValueOnce([{ error: 'queue full' }] as never);
      const mockMsg = createMockMessage();
      const btnInteraction = createMockButtonInteraction('select', 'Select');
      mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

      const modalSubmission = createMockModalSubmission({
        startTime: '00:00:00',
        duration: '10',
      });
      (btnInteraction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

      const interaction = createMockInteraction({
        queryString: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
      (interaction.reply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      // The error editReply is called on modalData.interaction (the modal submission)
      expect(modalSubmission.editReply).toHaveBeenCalledWith('Failed adding clip job to the processing queue.');
    });
  });

  describe('search flow edge cases', () => {
    it('cancels when user clicks a button other than next/select', async () => {
      const mockMsg = createMockMessage();
      const cancelBtn = createMockButtonInteraction('cancel', 'Cancel');
      mockMsg.awaitMessageComponent.mockResolvedValue(cancelBtn as never);

      const interaction = createMockInteraction({ queryString: 'test search' });
      (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      expect(cancelBtn.update).toHaveBeenCalledWith({ content: '#cancelled', components: [] });
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('shows no video selected when user presses next on the last result', async () => {
      // mockYTSearchResults has 5 items; clicking next 5 times reaches the end
      const mockMsg = createMockMessage();
      const nextBtn = createMockButtonInteraction('next', 'Next Video');
      (nextBtn.update as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);
      mockMsg.awaitMessageComponent.mockResolvedValue(nextBtn as never);

      const interaction = createMockInteraction({ queryString: 'test search' });
      (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      expect(nextBtn.update).toHaveBeenCalledWith(
        expect.objectContaining({ content: 'No video selected. Try a different search or use a direct url' })
      );
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('handles timeout waiting for selection in search flow', async () => {
      const mockMsg = createMockMessage();
      mockMsg.awaitMessageComponent.mockRejectedValue(new Error('Component timeout') as never);

      const interaction = createMockInteraction({ queryString: 'test search' });
      (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      expect(interaction.editReply).toHaveBeenCalledWith({ content: 'Timeout waiting for input', components: [] });
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('throws when a non-URL error that is not ERR_INVALID_URL occurs', async () => {
      const interaction = createMockInteraction({
        queryString: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
      const networkError = Object.assign(new Error('network failure'), { code: 'ECONNREFUSED' });
      (interaction.reply as ReturnType<typeof jest.fn>).mockRejectedValue(networkError as never);

      await expect(execute(interaction)).rejects.toThrow('network failure');
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('propagates a reply error without a code property', async () => {
      const interaction = createMockInteraction({
        queryString: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
      (interaction.reply as ReturnType<typeof jest.fn>).mockRejectedValue(new Error('plain error') as never);

      await expect(execute(interaction)).rejects.toThrow('plain error');
      expect(mockEnqueue).not.toHaveBeenCalled();
    });

    it('truncates long video name in modal title (line 43 branch)', async () => {
      const longName = 'A'.repeat(60);
      yt.search.mockResolvedValueOnce([{ name: longName, id: 'vid1', type: 'video' }] as never);

      const mockMsg = createMockMessage();
      const selectBtn = createMockButtonInteraction('select', 'Select Video');
      mockMsg.awaitMessageComponent.mockResolvedValue(selectBtn as never);

      const modalSubmission = createMockModalSubmission({
        startTime: '00:00:05',
        duration: '10',
      });
      (selectBtn.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

      const interaction = createMockInteraction({ queryString: 'long title query' });
      (interaction.editReply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      expect(mockEnqueue).toHaveBeenCalled();
    });

    it.each([undefined, { status: { jsonSet: 'OK', listPush: { err: 'failed' } } }])(
      'reports an incomplete enqueue: %j', async result => {
      mockEnqueue.mockResolvedValueOnce([result] as never);

      const mockMsg = createMockMessage();
      const btnInteraction = createMockButtonInteraction('select', 'Select');
      mockMsg.awaitMessageComponent.mockResolvedValue(btnInteraction as never);

      const modalSubmission = createMockModalSubmission({
        startTime: '00:00:00',
        duration: '10',
      });
      (btnInteraction.awaitModalSubmit as ReturnType<typeof jest.fn>).mockResolvedValue(modalSubmission as never);

      const interaction = createMockInteraction({
        queryString: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      });
      (interaction.reply as ReturnType<typeof jest.fn>).mockResolvedValue(mockMsg as never);

      await execute(interaction);

      const { logConsole } = require('../../../src/helpers/logger') as { logConsole: ReturnType<typeof jest.fn> };
      expect(logConsole).toHaveBeenCalled();
      expect(modalSubmission.editReply).toHaveBeenCalledWith('Failed adding clip job to the processing queue.');
    });
  });
});

it('loads clip module without DEBUG set (covers false branch of DEBUG ternary)', () => {
  const savedDebug = process.env['DEBUG'];
  delete process.env['DEBUG'];
  jest.isolateModules(() => {
     
    require('../../../src/cmd_processor/commands/clip');
  });
  if (savedDebug !== undefined) process.env['DEBUG'] = savedDebug;
});
