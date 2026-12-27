import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { Readable } from 'stream';
import { ClipJob } from '../../../src/helpers/common';

const mockEnqueue = jest.fn().mockResolvedValue([{ status: { jsonSet: 'OK', listPush: 1 } }] as never);
const mockRmSync = jest.fn();
const mockDownload = jest.fn();

// Capture the ffmpeg event handlers so we can trigger them in tests
let ffmpegHandlers: Record<string, (...args: unknown[]) => void> = {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const mockFfmpegChain: any = {};
mockFfmpegChain.setStartTime = jest.fn().mockReturnValue(mockFfmpegChain);
mockFfmpegChain.setDuration = jest.fn().mockReturnValue(mockFfmpegChain);
mockFfmpegChain.output = jest.fn().mockReturnValue(mockFfmpegChain);
mockFfmpegChain.on = jest.fn().mockImplementation((...args: unknown[]) => {
  ffmpegHandlers[args[0] as string] = args[1] as (...a: unknown[]) => void;
  return mockFfmpegChain;
});
mockFfmpegChain.run = jest.fn();
const mockFfmpeg = jest.fn().mockReturnValue(mockFfmpegChain);

jest.mock('fluent-ffmpeg', () => mockFfmpeg);
jest.mock('../../../src/helpers/message_queue', () => ({
  enqueue: mockEnqueue,
}));
jest.mock('../../../src/helpers/youtube', () => ({
  download: mockDownload,
}));
jest.mock('fs', () => ({
  rmSync: mockRmSync,
  mkdtempSync: () => '/tmp/fixture',
  readFileSync: jest.fn(), // needed by redis module if transitively loaded
}));
jest.mock('../../../src/helpers/redis', () => ({
  redisClient: null,
  newClient: jest.fn(),
}));
jest.mock('../../../src/helpers/logger', () => ({
  logConsole: jest.fn(),
  LogType: { Error: 1, Warn: 2, Debug: 3 },
}));

 
const { clip, validateClipJob, processClipJob } = require('../../../src/ffmpeg/clip') as {
  clip: (job: ClipJob) => Promise<void>;
  processClipJob: (message: unknown) => Promise<void>;
  validateClipJob: (message: unknown) => boolean;
};

const testJob: ClipJob = {
  video: { name: 'Test Video', id: 'abc123', type: 'video' },
  startTime: '00:00:05',
  duration: 10,
  interactionId: '999',
};

describe('clip function', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    ffmpegHandlers = {};
    mockDownload.mockResolvedValue(new Readable({ read() { this.push(null); } }) as never);
  });

  it('answers legacy jobs above the new limit without starting a download', async () => {
    await processClipJob({ ...testJob, duration: 90 });
    expect(mockEnqueue).toHaveBeenCalledWith('frybot:interaction-queue', [
      { interactionId: '999', content: expect.stringContaining('at most 60 seconds') },
    ]);
    expect(mockDownload).not.toHaveBeenCalled();
  });

  it('does not issue a response to a missing interaction', async () => {
    await processClipJob(null);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('downloads video and sets up ffmpeg pipeline', async () => {
    const pending = processClipJob(testJob);
    await new Promise(resolve => setImmediate(resolve));

    expect(mockDownload).toHaveBeenCalledWith('abc123', expect.any(String));
    expect(mockFfmpeg).toHaveBeenCalled();
    expect(mockFfmpegChain.setStartTime).toHaveBeenCalledWith('00:00:05');
    expect(mockFfmpegChain.setDuration).toHaveBeenCalledWith(10);
    expect(mockFfmpegChain.output).toHaveBeenCalled();
    expect(mockFfmpegChain.run).toHaveBeenCalled();
    expect(mockEnqueue).not.toHaveBeenCalled();
    ffmpegHandlers.end();
    await pending;
  });

  it('enqueues success response and cleans up raw file on end', async () => {
    const pending = clip(testJob);
    await new Promise(resolve => setImmediate(resolve));

    expect(ffmpegHandlers['end']).toBeDefined();
    ffmpegHandlers.end();
    await pending;

    expect(mockEnqueue).toHaveBeenCalledWith(
      'frybot:interaction-queue',
      [expect.objectContaining({
        content: 'Here is your file',
        interactionId: '999',
        files: expect.arrayContaining([expect.stringContaining('.mp3')]),
      })]
    );
    expect(mockRmSync).toHaveBeenCalled();
  });

  it('enqueues error response and cleans up files on error', async () => {
    const pending = clip(testJob);
    await new Promise(resolve => setImmediate(resolve));

    expect(ffmpegHandlers['error']).toBeDefined();
    ffmpegHandlers.error(new Error('ffmpeg failed'));
    await expect(pending).rejects.toThrow('ffmpeg failed');

    expect(mockEnqueue).toHaveBeenCalledWith(
      'frybot:interaction-queue',
      [expect.objectContaining({
        content: 'Error trimming file.',
        interactionId: '999',
      })]
    );
    // Should attempt to clean up both files
    expect(mockRmSync).toHaveBeenCalledTimes(2);
  });

  it('handles cleanup failure on error without throwing', async () => {
    mockRmSync.mockImplementationOnce(() => { throw new Error('file not found'); });

    const pending = clip(testJob);
    await new Promise(resolve => setImmediate(resolve));
    ffmpegHandlers.error(new Error('ffmpeg failed'));
    await expect(pending).rejects.toThrow('ffmpeg failed');

    expect(mockRmSync).toHaveBeenCalledTimes(2);
    expect(mockEnqueue).toHaveBeenCalled();
  });

  it('waits for FFmpeg and removes the output if Redis rejects delivery', async () => {
    mockEnqueue.mockResolvedValueOnce([{ error: 'offline' }] as never);
    const pending = clip(testJob);
    const result = await Promise.race([pending.then(() => 'early'), new Promise(resolve => setImmediate(() => resolve('waiting')))]);
    expect(result).toBe('waiting');
    ffmpegHandlers.end();
    await expect(pending).rejects.toThrow('Could not queue clip response');
    expect(mockRmSync).toHaveBeenCalledWith(mockFfmpegChain.output.mock.calls[0][0], expect.objectContaining({force:true}));
    expect(mockRmSync).toHaveBeenCalledWith('/tmp/fixture', { recursive: true, force: true });
  });

  it('propagates download failure', async () => {
    mockDownload.mockRejectedValue(new Error('download failed') as never);

    await expect(clip(testJob)).rejects.toThrow('download failed');
    expect(mockEnqueue).toHaveBeenCalledWith('frybot:interaction-queue', [
      { interactionId: '999', content: 'Error downloading audio.' },
    ]);
  });
});

describe('validateClipJob', () => {
  it.each([61, -1, Infinity, NaN])('rejects duration %s even for externally queued jobs', duration => {
    expect(validateClipJob({ ...testJob, duration })).toBe(false);
  });

  it.each(['abc', '00:60:01', '1:30', 5])('rejects invalid or non-canonical worker start time %s', startTime => {
    expect(validateClipJob({ ...testJob, startTime })).toBe(false);
  });

  it('accepts a 60-second clip', () => {
    expect(validateClipJob({ ...testJob, duration: 60 })).toBe(true);
  });

  it('returns true for valid clip job', () => {
    expect(validateClipJob(testJob)).toBe(true);
  });

  it('returns false for null', () => {
    expect(validateClipJob(null)).toBe(false);
  });

  it('returns false for undefined', () => {
    expect(validateClipJob(undefined)).toBe(false);
  });

  it('returns false when duration is missing', () => {
    expect(validateClipJob({ ...testJob, duration: 0 })).toBe(false);
  });

  it('returns false when video is missing', () => {
    expect(validateClipJob({ ...testJob, video: null })).toBe(false);
  });

  it('returns false when interactionId is missing', () => {
    expect(validateClipJob({ ...testJob, interactionId: '' })).toBe(false);
  });

  it('returns false when startTime is missing', () => {
    expect(validateClipJob({ ...testJob, startTime: '' })).toBe(false);
  });
});
