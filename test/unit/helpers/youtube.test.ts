import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { PassThrough } from 'stream';
import { buffer } from 'stream/consumers';
import { EventEmitter, getEventListeners } from 'events';

const mockAxiosGet = jest.fn();
const mockSpawn = jest.fn();
const mockOpen = jest.fn();
const mockRm = jest.fn();
const mockTemp = jest.fn().mockResolvedValue('/tmp/frybot-test' as never);

jest.mock('axios', () => ({ get: mockAxiosGet }));

jest.mock('child_process', () => ({ spawn: mockSpawn }));

jest.mock('fs/promises', () => ({ open: mockOpen, mkdtemp: mockTemp, rm: mockRm }));

jest.mock('../../../src/helpers/logger', () => ({
  logConsole: jest.fn(),
  LogType: { Error: 1, Warn: 2, Debug: 3 },
}));

 
const yt = require('../../../src/helpers/youtube') as typeof import('../../../src/helpers/youtube');

function makeProcess(overrides: Record<string, unknown> = {}) {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: EventEmitter;
    killed: boolean;
  };
  proc.stdout = new PassThrough();
  proc.stderr = new EventEmitter();
  Object.assign(proc, overrides);
  return proc;
}

describe('youtube unit', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  describe('search', () => {
    it('returns empty array when request fails', async () => {
      mockAxiosGet.mockRejectedValue(new Error('network error') as never);
      const result = await yt.search('query', 5, 'video', 'key');
      expect(result).toEqual([]);
      expect(mockAxiosGet).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ timeout: 10_000 }));
    });

    it('returns results for a single page', async () => {
      mockAxiosGet.mockResolvedValue({
        data: {
          items: [
            { snippet: { title: 'Video 1' }, id: { kind: 'youtube#video', videoId: 'v1' } },
            { snippet: { title: 'Video 2' }, id: { kind: 'youtube#video', videoId: 'v2' } },
          ],
        },
      } as never);
      const result = await yt.search('query', 2, 'video', 'key');
      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('v1');
    });

    function video(index: number) {
      return { snippet: { title: `Video ${index}` }, id: { kind: 'youtube#video', videoId: `v${index}` } };
    }

    it('uses the next page token and returns 51 distinct videos despite a page overlap', async () => {
      mockAxiosGet
        .mockResolvedValueOnce({
          data: { items: Array.from({ length: 50 }, (_, i) => video(i)), nextPageToken: 'second' },
        } as never)
        .mockResolvedValueOnce({
          data: { items: [video(49), video(50), video(51)], nextPageToken: 'third' },
        } as never);

      const results = await yt.search('query', 51, 'video', 'key');

      expect(mockAxiosGet).toHaveBeenCalledTimes(2);
      expect(mockAxiosGet).toHaveBeenNthCalledWith(2, expect.stringContaining('/search'), expect.objectContaining({
        params: expect.objectContaining({ q: 'query', type: 'video', maxResults: 50, pageToken: 'second' }),
      }));
      expect(results.map(result => result.id)).toEqual(Array.from({ length: 51 }, (_, i) => `v${i}`));
    });

    it('stops when the API omits the next page token', async () => {
      mockAxiosGet.mockResolvedValue({ data: { items: [video(1)] } } as never);
      const results = await yt.search('query', 51, 'video', 'key');
      expect(results).toHaveLength(1);
      expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });

    it('stops when a token repeats rather than wasting API quota', async () => {
      mockAxiosGet.mockResolvedValue({ data: { items: [video(1)], nextPageToken: 'stuck' } } as never);
      const results = await yt.search('query', 250, 'video', 'key');
      expect(results).toHaveLength(1);
      expect(mockAxiosGet).toHaveBeenCalledTimes(2);
    });

    it('caps a large request at 250 results across five pages', async () => {
      for(let page = 0; page < 5; page++) {
        mockAxiosGet.mockResolvedValueOnce({
          data: { items: Array.from({ length: 50 }, (_, i) => video(page * 50 + i)), nextPageToken: `next${page}` },
        } as never);
      }
      const results = await yt.search('query', 300, 'video', 'key');
      expect(results).toHaveLength(250);
      expect(mockAxiosGet).toHaveBeenCalledTimes(5);
    });

    it('returns playlist id for playlist type results', async () => {
      mockAxiosGet.mockResolvedValue({
        data: {
          items: [
            { snippet: { title: 'Playlist 1' }, id: { kind: 'youtube#playlist', playlistId: 'pl1' } },
          ],
        },
      } as never);
      const result = await yt.search('query', 1, 'playlist', 'key');
      expect(result[0].id).toBe('pl1');
      expect(result[0].type).toBe('playlist');
    });

    it('logs http error details when axios throws with response data', async () => {
      const { logConsole } = require('../../../src/helpers/logger') as { logConsole: jest.Mock };
      mockAxiosGet.mockRejectedValue({
        response: { data: { error: 'forbidden secret' }, status: 403 },
      } as never);
      await yt.search('q', 5, 'video', 'key');
      expect(logConsole).toHaveBeenCalledWith(expect.objectContaining({
        msg: expect.stringContaining('YouTube Data API HTTP 403'),
      }));
      expect(JSON.stringify(logConsole.mock.calls)).not.toContain('secret');
    });
  });

  describe('list', () => {
    it('returns empty array when request fails', async () => {
      mockAxiosGet.mockRejectedValue(new Error('network error') as never);
      const result = await yt.list(['v1'], 'video', 'key');
      expect(result).toEqual([]);
    });

    it('returns results for given ids', async () => {
      mockAxiosGet.mockResolvedValue({
        data: {
          items: [{ snippet: { title: 'Song' }, id: 'v1' }],
        },
      } as never);
      const result = await yt.list(['v1'], 'video', 'key');
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('v1');
    });

    it('uses playlist endpoint when type is playlist (line 195 branch)', async () => {
      mockAxiosGet.mockResolvedValue({
        data: { items: [] },
      } as never);
      const result = await yt.list(['pl1'], 'playlist', 'key');
      expect(result).toEqual([]);
      expect(mockAxiosGet).toHaveBeenCalledWith(
        expect.stringContaining('playlistItems'),
        expect.anything()
      );
    });
  });

  describe('playlistToVideos', () => {
    it('returns empty array when request fails', async () => {
      mockAxiosGet.mockRejectedValue(new Error('network error') as never);
      const result = await yt.playlistToVideos('pl1', 'key');
      expect(result).toEqual([]);
    });

    it('returns videos from a single page playlist', async () => {
      mockAxiosGet.mockResolvedValue({
        data: {
          items: [
            { snippet: { title: 'Song 1', resourceId: { videoId: 'v1' } } },
          ],
          nextPageToken: undefined,
        },
      } as never);
      const result = await yt.playlistToVideos('pl1', 'key');
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('v1');
    });

    it('fetches multiple pages when nextPageToken is present (lines 230,243 branches)', async () => {
      mockAxiosGet
        .mockResolvedValueOnce({
          data: {
            items: [{ snippet: { title: 'Song 1', resourceId: { videoId: 'v1' } } }],
            nextPageToken: 'page2token',
          },
        } as never)
        .mockResolvedValueOnce({
          data: {
            items: [{ snippet: { title: 'Song 2', resourceId: { videoId: 'v2' } } }],
            nextPageToken: undefined,
          },
        } as never);

      const result = await yt.playlistToVideos('pl1', 'key');
      expect(result).toHaveLength(2);
      expect(result[0].id).toBe('v1');
      expect(result[1].id).toBe('v2');
      // Second call should pass the pageToken
      expect(mockAxiosGet).toHaveBeenCalledTimes(2);
    });
  });

  it('does not launch a pre-cancelled download', async () => {
    const signal = AbortSignal.abort();
    await expect(yt.download('v1', 'test', signal)).rejects.toBe(signal.reason);
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('terminates the isolated downloader group and waits for close before releasing the file', async () => {
    const ac = new AbortController();
    const proc = makeProcess({ pid: 12345, kill: jest.fn() });
    mockSpawn.mockReturnValueOnce(proc);
    const kill = jest.spyOn(process, 'kill').mockReturnValue(true);
    try {
      const result = yt.download('v1', 'test', ac.signal);
      let settled = false;
      const check = result.catch(err => { settled = true; return err; });
      ac.abort();
      await Promise.resolve();
      expect(settled).toBe(false);
      if(process.platform !== 'win32') {
        expect(mockSpawn).toHaveBeenCalledWith('yt-dlp', expect.anything(), expect.objectContaining({ detached: true }));
        expect(kill).toHaveBeenCalledWith(-12345, 'SIGKILL');
      }
      proc.emit('close', null);
      expect(await check).toBe(ac.signal.reason);
      expect(mockOpen).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  it('removes the cancellation listener after normal completion', async () => {
    const ac = new AbortController();
    const proc = makeProcess();
    mockSpawn.mockReturnValueOnce(proc);
    const result = buffer(await yt.download('v1', undefined, ac.signal));
    proc.stdout.end();
    proc.emit('close', 0);
    await result;
    expect(getEventListeners(ac.signal, 'abort')).toHaveLength(0);
  });

  it('cancels streaming downloads without reporting success', async () => {
    const ac = new AbortController();
    const kill = jest.fn();
    const proc = makeProcess({ kill });
    mockSpawn.mockReturnValueOnce(proc);
    const result = buffer(await yt.download('v1', undefined, ac.signal));
    ac.abort();
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    proc.emit('close', null);
    await expect(result).rejects.toBe(ac.signal.reason);
  });

  describe('download (streaming, no path)', () => {
    it('returns stdout stream when no path is given', async () => {
      const proc = makeProcess();
      mockSpawn.mockReturnValue(proc);

      const stream = await yt.download('v1');
      proc.stdout.end('audio');
      proc.emit('close', 0);
      expect(await buffer(stream)).toEqual(Buffer.from('audio'));
    });

    it('propagates an unreadable stdout pipe', async () => {
      const proc = makeProcess();
      mockSpawn.mockReturnValue(proc);
      const result = buffer(await yt.download('v1'));
      proc.stdout.destroy(new Error('broken pipe'));
      await expect(result).rejects.toThrow('broken pipe');
    });

    it('identifies a challenge failure separately from a media 403', async () => {
      const proc = makeProcess();
      mockSpawn.mockReturnValue(proc);
      const result = buffer(await yt.download('v1'));
      proc.stderr.emit('data', Buffer.from('JavaScript runtime missing'));
      proc.emit('close', 1);
      await expect(result).rejects.toThrow(/challenge failed.*Node.*yt-dlp-ejs/);
    });

    it('throws when spawn returns process with null stdout (line 274 branch)', async () => {
      const proc = makeProcess({ stdout: null });
      mockSpawn.mockReturnValue(proc);

      await expect(yt.download('v1')).rejects.toThrow('No stdout from yt-dlp process');
    });

    it('emits error on stdout when process closes with non-zero code', async () => {
      const proc = makeProcess();
      mockSpawn.mockReturnValue(proc);

      const stream = await yt.download('v1');
      const result = buffer(stream);
      proc.stdout.end('partial');
      await new Promise(resolve => setImmediate(resolve));
      proc.stderr.emit('data', Buffer.from('HTTP Error 403'));
      proc.emit('close', 1);
      await expect(result).rejects.toThrow(/403/);
    });

    it('forwards process errors to stdout stream', async () => {
      const proc = makeProcess();
      mockSpawn.mockReturnValue(proc);

      const stream = await yt.download('v1');
      const result = buffer(stream);
      proc.emit('error', new Error('spawn error'));
      await expect(result).rejects.toThrow('spawn error');
    });

    it('throws when spawn throws', async () => {
      mockSpawn.mockImplementation(() => { throw new Error('no yt-dlp'); });
      await expect(yt.download('v1')).rejects.toThrow('no yt-dlp');
    });

    it('does not emit error on stdout when process closes with code 0 (line 285 false branch)', async () => {
      const proc = makeProcess();
      mockSpawn.mockReturnValue(proc);

      const stream = await yt.download('v1');
      let errorEmitted = false;
      stream.on('error', () => { errorEmitted = true; });
      proc.emit('close', 0);
      expect(errorEmitted).toBe(false);
    });
  });

  it('prefers source Opus for playback, opens the result and removes temporary files', async () => {
    const proc = makeProcess();
    mockSpawn.mockReturnValueOnce(proc);
    const audio = new PassThrough();
    mockOpen.mockResolvedValueOnce({ createReadStream: () => audio } as never);
    const result = yt.downloadPlayback('v1', '123');
    await Promise.resolve();
    proc.emit('close', 0);
    await expect(result).resolves.toBe(audio);
    const args = mockSpawn.mock.calls[0][1];
    expect(args).toContain('bestaudio[acodec=opus][ext=webm]/bestaudio/best');
    expect(args).not.toContain('-x');
    expect(mockOpen).toHaveBeenCalledWith('/tmp/frybot-test/123.audio', 'r');
    expect(mockRm).toHaveBeenCalledWith('/tmp/frybot-test', { recursive: true, force: true });
  });

  it('waits for cancelled playback to close before cleaning the temporary directory', async () => {
    const ac = new AbortController();
    const kill = jest.fn();
    const proc = makeProcess({ kill });
    mockSpawn.mockReturnValueOnce(proc);
    const result = yt.downloadPlayback('v1', '123', ac.signal);
    await Promise.resolve();
    ac.abort();
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    expect(mockRm).not.toHaveBeenCalled();
    proc.emit('close', null);
    await expect(result).rejects.toBe(ac.signal.reason);
    expect(mockRm).toHaveBeenCalledWith('/tmp/frybot-test', { recursive: true, force: true });
  });

  it('removes partial playback downloads on failure', async () => {
    const proc = makeProcess();
    mockSpawn.mockReturnValueOnce(proc);
    const result = yt.downloadPlayback('v1', '123');
    await Promise.resolve();
    proc.stderr.emit('data', 'HTTP Error 403');
    proc.emit('close', 1);
    await expect(result).rejects.toMatchObject({ retryable: false });
    expect(mockRm).toHaveBeenCalledWith('/tmp/frybot-test', { recursive: true, force: true });
  });

  describe('download (file, with path)', () => {
    beforeEach(() => {
      // Default: open() succeeds and returns a mock file handle
      const mockStream = new (require('events').EventEmitter)();
      mockOpen.mockResolvedValue({ createReadStream: () => mockStream } as never);
    });

    it.each([
      ['HTTP Error 429', 'rate limited', false, true],
      ['HTTP Error 403: Forbidden; missing PO Token; timeout', '403: PO token warning', false, false],
      ['Private video', 'unavailable', false, false],
      ['ERROR: Postprocessing: failed', 'FFmpeg', false, false],
      ['Connection reset', 'temporary network', true, false],
      ['HTTP Error 503', 'temporary network', true, false],
      ['unknown', 'exited', false, false],
    ] as const)('classifies %s without disclosing URLs', async (message, reason, retryable, rateLimited) => {
      const proc = makeProcess();
      mockSpawn.mockReturnValueOnce(proc);
      const result = yt.download('v1', '/tmp/test');
      proc.stderr.emit('data', message + ' https://example.org/?secret=token');
      proc.emit('close', 1);
      await expect(result).rejects.toMatchObject({ message: expect.stringContaining(reason), retryable, rateLimited });
      await expect(result).rejects.not.toThrow('secret');
    });

    it('uses Node for challenges and distinguishes a media 403 without exposing signed URLs', async () => {
      const proc = makeProcess();
      mockSpawn.mockReturnValueOnce(proc);
      const result = yt.download('v1', '/tmp/test');
      proc.stderr.emit('data', Buffer.from('HTTP Error 403: Forbidden https://example.org/?secret=token'));
      proc.emit('close', 1);
      await expect(result).rejects.toThrow(/yt-dlp.*403/);
      await expect(result).rejects.not.toThrow('secret');
      expect(mockSpawn).toHaveBeenCalledWith('yt-dlp',
        expect.arrayContaining(['--js-runtimes', 'node', '--no-remote-components', '--retries', '0']), expect.anything());
    });

    it('rejects when process exits with non-zero code', async () => {
      const proc = makeProcess();
      mockSpawn.mockReturnValue(proc);

      const downloadPromise = yt.download('v1', '/tmp/test');
      proc.emit('close', 1);
      await expect(downloadPromise).rejects.toThrow('yt-dlp exited with code 1');
    });

    it('rejects when process emits error event', async () => {
      const proc = makeProcess();
      mockSpawn.mockReturnValue(proc);

      const downloadPromise = yt.download('v1', '/tmp/test');
      proc.emit('error', new Error('spawn error'));
      await expect(downloadPromise).rejects.toThrow('spawn error');
    });

    it('resolves with a read stream on successful exit', async () => {
      const proc = makeProcess();
      mockSpawn.mockReturnValue(proc);

      const downloadPromise = yt.download('v1', '/tmp/test');
      proc.emit('close', 0);
      await expect(downloadPromise).resolves.toBeDefined();
    });

    it('rejects when open() throws after successful exit (lines 309-310)', async () => {
      mockOpen.mockRejectedValueOnce(new Error('file not found') as never);
      const proc = makeProcess();
      mockSpawn.mockReturnValue(proc);

      const downloadPromise = yt.download('v1', '/tmp/test');
      proc.emit('close', 0);
      await expect(downloadPromise).rejects.toThrow('file not found');
    });
  });
});
