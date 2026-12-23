import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { Readable } from 'stream';
import { PlaylistEntry } from '../../../src/helpers/playlist';
import { ChannelEvent } from '../../../src/helpers/common';

const mockDelay = jest.fn().mockResolvedValue(undefined as never);
jest.mock('node:timers/promises', () => ({ setTimeout: mockDelay }));
const mockGetSong = jest.fn();
const mockAddSong = jest.fn().mockResolvedValue([] as never);
const mockDequeue = jest.fn().mockResolvedValue([] as never);
const mockDownload = jest.fn();
const mockReservation = jest.fn().mockResolvedValue(0 as never);
const expectRelease = (action = 'release') => expect(mockReservation).toHaveBeenCalledWith(
  'frybot:reserved-channels', 'frybot:free-channels', 'discord:channel:ch-1:bot-id',
  'discord:channel:ch-1:queue', 'discord:channel:ch-1:controls', 'ch-1', 'test-bot-id', action
);

const mockControlPop = jest.fn();
const mockControlBlock = jest.fn();
const mockControlDisconnect = jest.fn();
const mockAckPush = jest.fn().mockReturnThis();
const mockAckExpire = jest.fn().mockReturnThis();
const mockAckExec = jest.fn().mockResolvedValue([] as never);

jest.mock('../../../src/helpers/redis', () => ({
  redisClient: {
    channelReservation: mockReservation,
    duplicate: () => ({ lindex: mockControlPop, blmove: mockControlBlock, disconnect: mockControlDisconnect }),
    eval: jest.fn().mockResolvedValue(1 as never),
    multi: () => ({ lpush: mockAckPush, expire: mockAckExpire, exec: mockAckExec }),
  },
  newClient: jest.fn(),
}));

jest.mock('../../../src/helpers/playlist', () => ({
  getSong: mockGetSong,
  addSong: mockAddSong,
  PlaylistEntry: {},
}));

jest.mock('../../../src/helpers/message_queue', () => ({
  dequeue: mockDequeue,
}));

jest.mock('../../../src/helpers/youtube', () => ({
  downloadPlayback: mockDownload,
}));

jest.mock('../../../src/helpers/logger', () => ({
  logConsole: jest.fn(),
  LogType: { Error: 1, Warn: 2, Debug: 3 },
}));

// Mock @discordjs/voice
const mockPlayerStop = jest.fn().mockReturnValue(true);
const mockPlayerPause = jest.fn().mockReturnValue(true);
const mockPlayerUnpause = jest.fn().mockReturnValue(true);
const mockPlayerPlay = jest.fn();
const mockPlayerRemoveAllListeners = jest.fn();
const mockPlayerOn = jest.fn();

jest.mock('@discordjs/voice', () => ({
  createAudioPlayer: jest.fn().mockReturnValue({
    stop: mockPlayerStop,
    pause: mockPlayerPause,
    unpause: mockPlayerUnpause,
    play: mockPlayerPlay,
    on: mockPlayerOn,
    removeAllListeners: mockPlayerRemoveAllListeners,
    state: { status: 'idle' },
  }),
  createAudioResource: jest.fn().mockReturnValue({
    volume: { setVolume: jest.fn() },
  }),
  joinVoiceChannel: jest.fn().mockReturnValue({
    subscribe: jest.fn(),
    destroy: jest.fn(),
  }),
  getVoiceConnection: jest.fn().mockReturnValue(null),
  entersState: jest.fn().mockResolvedValue(undefined as never),
  AudioPlayerStatus: {
    Idle: 'idle',
    Playing: 'playing',
    Paused: 'paused',
    Buffering: 'buffering',
  },
  VoiceConnectionStatus: { Ready: 'ready' },
  NoSubscriberBehavior: { Pause: 'pause' },
}));

// Mock voice_bot/main to prevent top-level side effects
jest.mock('../../../src/voice_bot/main', () => ({
  client: {
    channels: {
      fetch: jest.fn().mockResolvedValue({
        isVoiceBased: jest.fn().mockReturnValue(true),
        name: 'test-channel',
      } as never),
    },
    guilds: {
      fetch: jest.fn().mockResolvedValue({
        voiceAdapterCreator: {},
      } as never),
    },
    application: { id: 'test-bot-id' },
  },
}));

jest.mock('fs', () => ({
  readFileSync: jest.fn(),
  existsSync: jest.fn().mockReturnValue(false),
  rmSync: jest.fn(),
}));

 
const { VoiceBot, voicebotList, connectedGuilds } = require('../../../src/voice_bot/VoiceBot') as {
  VoiceBot: typeof import('../../../src/voice_bot/VoiceBot').VoiceBot;
  voicebotList: Record<string, unknown>;
  connectedGuilds: Record<string, boolean>;
};

function createBot(): InstanceType<typeof VoiceBot> {
  const bot = new VoiceBot({
    channelId: 'ch-1',
    channelName: 'test-channel',
    guildId: 'guild-1',
    idleTimeout: 30,
    audioResources: {
      player: {
        stop: mockPlayerStop,
        pause: mockPlayerPause,
        unpause: mockPlayerUnpause,
        play: mockPlayerPlay,
        on: mockPlayerOn,
        removeAllListeners: mockPlayerRemoveAllListeners,
        state: { status: 'idle' },
      },
    } as unknown as ConstructorParameters<typeof VoiceBot>[0]['audioResources'],
    isConnected: true,
  });
  voicebotList['ch-1'] = bot;
  connectedGuilds['guild-1'] = true;
  return bot;
}

const testEntry: PlaylistEntry = {
  youtubeVideoId: 'abc123',
  youtubeVideoTitle: 'Test Song',
  interactionId: '999',
};

describe('VoiceBot', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of Object.keys(voicebotList)) delete voicebotList[k];
    for (const k of Object.keys(connectedGuilds)) delete connectedGuilds[k];
  });

  describe('constructor', () => {
    it('initializes with correct defaults', () => {
      const bot = createBot();
      expect(bot.channelId).toBe('ch-1');
      expect(bot.guildId).toBe('guild-1');
      expect(bot.redis_queueKey).toBe('discord:channel:ch-1:queue');
      expect(bot.readyForEvents).toBe(false);
      expect(bot.nowPlaying).toBeNull();
      expect(bot.lastPlayed).toBeNull();
    });

    it('stores isConnected=false when explicitly passed false', () => {
      const bot = new VoiceBot({
        channelId: 'ch-3',
        channelName: 'test',
        guildId: 'guild-3',
        audioResources: (createBot() as unknown as { audioResources: unknown }).audioResources,
        isConnected: false,
      } as unknown as ConstructorParameters<typeof VoiceBot>[0]);
      expect(bot.isConnected).toBe(false);
    });

    it('uses default idleTimeout of 30 when not provided (line 81 || branch)', () => {
      const bot = new VoiceBot({
        channelId: 'ch-2',
        channelName: 'test',
        guildId: 'guild-2',
        // idleTimeout intentionally omitted — hits the || 30 default
        audioResources: (createBot() as unknown as { audioResources: unknown }).audioResources,
        isConnected: true,
      } as unknown as ConstructorParameters<typeof VoiceBot>[0]);
      expect(bot.idleTimeout).toBe(30);
    });
  });

  describe('playNext', () => {
    it('returns immediately when player is already playing and skip=false', async () => {
      const bot = createBot();
      bot.audioResources.player.state = { status: 'playing' } as never;
      await bot.playNext();
      expect(mockGetSong).not.toHaveBeenCalled();
    });

    it('pushes an idle event when getSong returns nothing', async () => {
      const bot = createBot();
      mockGetSong.mockResolvedValue(undefined as never);
      await bot.playNext();
      expect(bot.eventList.len).toBe(1);
    });

    it('downloads and plays when getSong returns an entry', async () => {
      const bot = createBot();
      const { Readable } = require('stream');
      const mockStream = new Readable({ read() { this.push(null); } });
      mockGetSong.mockResolvedValue(testEntry as never);
      mockDownload.mockResolvedValue(mockStream as never);

      await bot.playNext();

      expect(mockDownload).toHaveBeenCalledWith('abc123', 'guild-1', expect.any(AbortSignal));
      expect(mockPlayerPlay).toHaveBeenCalled();
      expect(bot.nowPlaying).toEqual(testEntry);
    });

    it('skips three failed attempts and plays only the next fresh stream', async () => {
      const bot = createBot();
      const previous = Readable.from(['old']);
      const next = Readable.from(['new']);
      bot.audioResources.readStream = previous;
      bot.nowPlaying = { ...testEntry, youtubeVideoId: 'old' };
      const good = { ...testEntry, youtubeVideoId: 'next' };
      mockGetSong.mockResolvedValueOnce(testEntry as never).mockResolvedValueOnce(good as never)
        .mockResolvedValue(undefined as never);
      mockDownload.mockImplementation(async id => {
        if(id !== 'next') throw Object.assign(new Error('timeout'), { retryable: true });
        return next;
      });

      await bot.playNext();

      expect(mockDownload.mock.calls.map(([id]) => id)).toEqual(['abc123', 'abc123', 'abc123', 'next']);
      expect(mockDelay.mock.calls.map(([ms]) => ms)).toEqual([500, 1000]);
      expect(previous.destroyed).toBe(true);
      const { createAudioResource } = require('@discordjs/voice');
      expect(createAudioResource).toHaveBeenCalledTimes(1);
      expect(createAudioResource).toHaveBeenCalledWith(next, { inlineVolume: true });
      expect(mockPlayerPlay).toHaveBeenCalledTimes(1);
      expect(bot.nowPlaying).toBe(good);
      expect(bot.lastPlayed?.youtubeVideoId).toBe('old');
    });

    it.each([403, 429])('does not retry HTTP %i and advances to the next track', async status => {
      const bot = createBot();
      const next = { ...testEntry, youtubeVideoId: 'next' };
      mockGetSong.mockResolvedValueOnce(testEntry as never).mockResolvedValueOnce(next as never);
      const err = Object.assign(new Error(String(status)), { retryable: false, rateLimited: status === 429 });
      mockDownload.mockRejectedValueOnce(err as never).mockResolvedValueOnce(Readable.from(['audio']) as never);
      await bot.playNext();
      expect(mockDownload.mock.calls.map(([id]) => id)).toEqual(['abc123', 'next']);
      expect(mockDelay.mock.calls.map(([ms]) => ms)).toEqual(status === 429 ? [60000] : []);
      expect(bot.nowPlaying).toBe(next);
    });

    it('holds the queue cooldown across a skip after HTTP 429', async () => {
      const bot = createBot();
      const gate = Promise.withResolvers<void>();
      mockDelay.mockImplementationOnce((_ms, _value, opts) => {
        (opts as { signal: AbortSignal }).signal.addEventListener('abort', () => gate.reject(new Error('aborted')));
        return gate.promise;
      });
      mockGetSong.mockResolvedValueOnce(testEntry as never)
        .mockResolvedValueOnce({ ...testEntry, youtubeVideoId: 'B' } as never);
      mockDownload.mockRejectedValueOnce(Object.assign(new Error('429'), { rateLimited: true }) as never)
        .mockResolvedValueOnce(Readable.from(['B']) as never);
      const first = bot.playNext();
      await new Promise(resolve => setImmediate(resolve));
      const skipped = bot.playNext(true);
      await new Promise(resolve => setImmediate(resolve));
      const callsDuringCooldown = mockDownload.mock.calls.length;
      gate.resolve();
      await Promise.all([first, skipped]);
      expect(callsDuringCooldown).toBe(1);
      expect(mockDownload.mock.calls.map(([id]) => id)).toEqual(['abc123', 'B']);
    });

    it('interrupts a queue cooldown on stop', async () => {
      const bot = createBot();
      mockGetSong.mockResolvedValueOnce(testEntry as never);
      mockDownload.mockRejectedValueOnce(Object.assign(new Error('429'), { rateLimited: true }) as never);
      mockDelay.mockImplementationOnce((_ms, _value, opts) => new Promise((_, reject) => {
        (opts as {signal: AbortSignal}).signal.addEventListener('abort', () => reject(new Error('aborted')));
      }));
      const playing = bot.playNext();
      await new Promise(resolve => setImmediate(resolve));
      expect(mockDelay.mock.calls[0][0]).toBe(60000);
      await Promise.all([bot.stop(), playing]);
      expect(mockDownload).toHaveBeenCalledTimes(1);
      expect(mockPlayerPlay).not.toHaveBeenCalled();
    });

    it('cancels backoff on stop without downloading another song', async () => {
      const bot = createBot();
      mockGetSong.mockResolvedValueOnce(testEntry as never);
      mockDownload.mockRejectedValueOnce(new Error('timeout') as never);
      mockDelay.mockImplementationOnce((_ms, _value, options) => new Promise((_, reject) => {
        (options as { signal: AbortSignal }).signal.addEventListener('abort', () => reject(new Error('aborted')));
      }));
      const playing = bot.playNext();
      await new Promise(resolve => setImmediate(resolve));
      expect(mockDelay).toHaveBeenCalledTimes(1);
      await bot.stop();
      await playing;
      expect(mockDownload).toHaveBeenCalledTimes(1);
      expect(mockPlayerPlay).not.toHaveBeenCalled();
    });

    it('schedules shutdown after the last song fails, without reusing a resource', async () => {
      const bot = createBot();
      mockGetSong.mockResolvedValueOnce(testEntry as never).mockResolvedValue(undefined as never);
      mockDownload.mockRejectedValue(new Error('legacy error') as never);
      await bot.playNext();
      expect(mockDownload).toHaveBeenCalledTimes(3);
      expect(mockPlayerPlay).not.toHaveBeenCalled();
      expect(bot.eventList.rpop()?.type).toBe('idle');
    });

    it('sets lastPlayed from nowPlaying', async () => {
      const bot = createBot();
      bot.nowPlaying = testEntry;
      mockGetSong.mockResolvedValue(undefined as never);

      await bot.playNext();

      expect(bot.lastPlayed).toEqual(testEntry);
      expect(bot.nowPlaying).toBeNull();
    });

    it('proceeds with skip when player is playing and skip=true', async () => {
      const bot = createBot();
      bot.audioResources.player.state = { status: 'playing' } as never;
      mockGetSong.mockResolvedValue(undefined as never);
      await bot.playNext(true);
      expect(mockGetSong).toHaveBeenCalled();
    });
  });

  describe('stop', () => {
    it.each([false, true])('never drains an intact or late queue on passive shutdown (skip=%s)', async skip => {
      const bot = createBot();
      bot.readyForEvents = true;
      // getSong returns undefined on a Redis error as well as on timeout.
      mockGetSong.mockResolvedValueOnce(undefined as never);
      await bot.playNext(skip);
      await bot.processEvents();
      expect(mockDequeue).not.toHaveBeenCalled();
      expectRelease();
    });

    it('cleans up and releases channel', async () => {
      const bot = createBot();
      bot.readyForEvents = true;

      await bot.stop();

      expect(bot.readyForEvents).toBe(false);
      expect(mockPlayerStop).toHaveBeenCalled();
      expect(mockDequeue).toHaveBeenCalledWith('discord:channel:ch-1:queue', -1);
      expectRelease();
      expect(voicebotList['ch-1']).toBeUndefined();
      expect(connectedGuilds['guild-1']).toBeUndefined();
    });
  });

  describe('pause', () => {
    it('pauses when playing', async () => {
      const bot = createBot();
      bot.audioResources.player.state = { status: 'playing' } as never;
      await bot.pause(false);
      expect(mockPlayerPause).toHaveBeenCalled();
    });

    it('unpauses when paused', async () => {
      const bot = createBot();
      bot.audioResources.player.state = { status: 'paused' } as never;
      await bot.pause(true);
      expect(mockPlayerUnpause).toHaveBeenCalled();
    });

    it('reports a failed transition instead of acknowledging a pause the player refused', async () => {
      const bot = createBot();
      bot.audioResources.player.state = { status: 'playing' } as never;
      mockPlayerPause.mockReturnValueOnce(false);
      expect(await bot.pause()).toBe(false);
      expect(await bot.pause(true)).toBe(true);
      expect(mockPlayerUnpause).not.toHaveBeenCalled();
    });

    it('does not acknowledge unsupported player states', async () => {
      const bot = createBot();
      bot.audioResources.player.state = { status: 'autopaused' } as never;
      expect(await bot.pause()).toBe(false);
      expect(await bot.pause(true)).toBe(false);
      expect(mockPlayerPause).not.toHaveBeenCalled();
      expect(mockPlayerUnpause).not.toHaveBeenCalled();
    });

    it('does not pause when already paused', async () => {
      const bot = createBot();
      bot.audioResources.player.state = { status: 'paused' } as never;
      await bot.pause(false);
      expect(mockPlayerPause).not.toHaveBeenCalled();
    });
  });

  describe('replay', () => {
    it('re-enqueues nowPlaying with inFront=true', async () => {
      const bot = createBot();
      bot.nowPlaying = testEntry;
      await bot.replay();
      expect(mockAddSong).toHaveBeenCalledWith('ch-1', [testEntry], true);
    });

    it('rejects replay when Redis refused the new entry', async () => {
      const bot = createBot();
      bot.nowPlaying = testEntry;
      mockAddSong.mockResolvedValueOnce([{ content: 'enqueue failed' }] as never);
      expect(await bot.replay()).toBe(false);
    });

    it('re-enqueues lastPlayed when nowPlaying is null', async () => {
      const bot = createBot();
      bot.lastPlayed = testEntry;
      await bot.replay();
      expect(mockAddSong).toHaveBeenCalledWith('ch-1', [testEntry], true);
    });

    it('logs error when neither is set', async () => {
      const bot = createBot();
      await bot.replay();
      expect(mockAddSong).not.toHaveBeenCalled();
    });
  });

  describe('control inbox', () => {
    const encode = (type: string) => JSON.stringify({
      type, channelId: 'ch-1', interactionId: type, expires: Date.now() + 10000,
    });

    it('handles stop before the initial download without draining later requests', async () => {
      const bot = createBot();
      mockControlPop.mockResolvedValueOnce(encode('stop') as never);
      bot.startPlayback();
      await new Promise(resolve => setImmediate(resolve));
      expect(mockControlDisconnect).toHaveBeenCalledTimes(1);
      expect(mockGetSong).not.toHaveBeenCalled();
      expect(mockDequeue).not.toHaveBeenCalled();
      expect(mockAckPush).toHaveBeenCalledWith('discord:control-ack:stop', 'accepted');
      expect(mockAckExpire).toHaveBeenCalledWith('discord:control-ack:stop', 10);
    });

    it('handles startup skip before advancing and routes pause and stop while download is pending', async () => {
      const bot = createBot();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<Readable>();
      mockGetSong.mockResolvedValueOnce(testEntry as never).mockResolvedValueOnce(testEntry as never);
      mockDownload.mockImplementationOnce(() => { started.resolve(); return release.promise; });
      mockControlPop.mockResolvedValueOnce(encode('skip') as never).mockResolvedValueOnce(null as never);
      const pause = Promise.withResolvers<string>();
      const stop = Promise.withResolvers<string>();
      mockControlBlock.mockReturnValueOnce(pause.promise).mockReturnValueOnce(stop.promise)
        .mockReturnValueOnce(new Promise(() => {}));
      bot.startPlayback();
      await started.promise;
      expect(mockGetSong).toHaveBeenNthCalledWith(1, 'ch-1', -1);
      expect(mockGetSong).toHaveBeenCalledTimes(2);
      expect(mockAckPush).toHaveBeenCalledWith('discord:control-ack:skip', 'accepted');
      pause.resolve(encode('pause'));
      await new Promise(resolve => setImmediate(resolve));
      expect(mockAckPush).toHaveBeenCalledWith('discord:control-ack:pause', 'accepted');
      stop.resolve(encode('stop'));
      await new Promise(resolve => setImmediate(resolve));
      expect(mockControlDisconnect).toHaveBeenCalledTimes(1);
      expect(mockAckPush).not.toHaveBeenCalledWith('discord:control-ack:stop', 'accepted');
      release.resolve(Readable.from(['late']));
      await new Promise(resolve => setImmediate(resolve));
      expect(mockPlayerPlay).not.toHaveBeenCalled();
      expect(mockAckPush).toHaveBeenCalledWith('discord:control-ack:stop', 'accepted');
    });

    it('passes the control ID (not the song ID) to the atomic replay guard', async () => {
      const bot = createBot();
      bot.nowPlaying = testEntry;
      mockControlPop.mockResolvedValueOnce(encode('replay') as never).mockResolvedValueOnce(encode('stop') as never);
      bot.startPlayback();
      await new Promise(resolve => setImmediate(resolve));
      expect(mockAddSong).toHaveBeenCalledWith('ch-1', [testEntry], true, 'replay');
      expect(mockAckPush).toHaveBeenCalledWith('discord:control-ack:replay', 'accepted');
    });

    it('rejects replay when there is no song, and shuts down if its reader fails', async () => {
      const bot = createBot();
      mockControlPop.mockResolvedValueOnce(encode('replay') as never)
        .mockRejectedValueOnce(new Error('offline') as never);
      bot.startPlayback();
      await new Promise(resolve => setImmediate(resolve));
      expect(mockAckPush).toHaveBeenCalledWith('discord:control-ack:replay', 'rejected');
      expect(bot.isConnected).toBe(false);
      expect(mockControlDisconnect).toHaveBeenCalledTimes(1);
    });
  });

  describe('processEvents', () => {
    it('routes stop event', async () => {
      const bot = createBot();
      bot.readyForEvents = true;

      const stopEvent: ChannelEvent = { type: 'stop', channelId: 'ch-1' };
      bot.eventList.lpush(stopEvent);

      // processEvents will process the stop event and then exit
      await bot.processEvents();

      expect(bot.readyForEvents).toBe(false);
    });

    it('routes pause event', async () => {
      const bot = createBot();
      bot.readyForEvents = true;
      bot.audioResources.player.state = { status: 'playing' } as never;

      const pauseEvent: ChannelEvent = { type: 'pause', channelId: 'ch-1' };
      bot.eventList.lpush(pauseEvent);

      // Push a stop event to exit the loop
      const stopEvent: ChannelEvent = { type: 'stop', channelId: 'ch-1' };
      bot.eventList.lpush(stopEvent);

      await bot.processEvents();

      expect(mockPlayerPause).toHaveBeenCalled();
    });

    it('routes unpause event', async () => {
      const bot = createBot();
      bot.readyForEvents = true;
      bot.audioResources.player.state = { status: 'paused' } as never;

      const unpauseEvent: ChannelEvent = { type: 'unpause', channelId: 'ch-1' };
      bot.eventList.lpush(unpauseEvent);

      const stopEvent: ChannelEvent = { type: 'stop', channelId: 'ch-1' };
      bot.eventList.lpush(stopEvent);

      await bot.processEvents();

      expect(mockPlayerUnpause).toHaveBeenCalled();
    });

    it('rejects startup skip if no entry was removed', async () => {
      const bot = createBot();
      bot.readyForEvents = true;
      mockGetSong.mockResolvedValueOnce(undefined as never);
      bot.eventList.lpush({ type: 'skip', channelId: bot.channelId, interactionId: 'skip' });
      bot.eventList.lpush({ type: 'stop', channelId: bot.channelId, interactionId: 'stop' });
      await bot.processEvents();
      expect(mockAckPush).toHaveBeenCalledWith('discord:control-ack:skip', 'rejected');
      expect(mockDequeue).not.toHaveBeenCalled();
    });

    it('routes skip event', async () => {
      const bot = createBot();
      bot.readyForEvents = true;
      mockGetSong.mockResolvedValue(undefined as never);

      const skipEvent: ChannelEvent = { type: 'skip', channelId: 'ch-1' };
      bot.eventList.lpush(skipEvent);

      const stopEvent: ChannelEvent = { type: 'stop', channelId: 'ch-1' };
      bot.eventList.lpush(stopEvent);

      await bot.processEvents();

      expect(mockGetSong).toHaveBeenCalled();
    });

    it('routes replay event', async () => {
      const bot = createBot();
      bot.readyForEvents = true;
      bot.nowPlaying = testEntry;

      const replayEvent: ChannelEvent = { type: 'replay', channelId: 'ch-1' };
      bot.eventList.lpush(replayEvent);

      const stopEvent: ChannelEvent = { type: 'stop', channelId: 'ch-1' };
      bot.eventList.lpush(stopEvent);

      await bot.processEvents();

      expect(mockAddSong).toHaveBeenCalledWith('ch-1', [testEntry], true);
    });

    it('exits immediately when readyForEvents is false', async () => {
      const bot = createBot();
      bot.readyForEvents = false;
      await bot.processEvents();
      expect(mockPlayerPause).not.toHaveBeenCalled();
    });
  });

  describe('releaseChannel', () => {
    it('removes from reserved channels', async () => {
      const bot = createBot();
      await bot.releaseChannel();
      expectRelease();
      expect(mockReservation).toHaveBeenCalledTimes(1);
    });

    it('also adds to free channels when markFree=true', async () => {
      const bot = createBot();
      await bot.releaseChannel(true);
      expectRelease('error');
    });
  });

  describe('cleanupAudio', () => {
    it('stops player and removes listeners', () => {
      const bot = createBot();
      bot.cleanupAudio();
      expect(mockPlayerRemoveAllListeners).toHaveBeenCalled();
      expect(mockPlayerStop).toHaveBeenCalled();
    });

    it('removes only the mp3 output written by yt-dlp', () => {
      const fs = require('fs');
      fs.existsSync.mockReturnValueOnce(true);
      createBot().cleanupAudio();
      expect(fs.rmSync).toHaveBeenCalledTimes(1);
      expect(fs.rmSync).toHaveBeenCalledWith('./guild-1.mp3');
    });

    it('destroys read stream if present', () => {
      const bot = createBot();
      const mockDestroy = jest.fn();
      bot.audioResources.readStream = { destroy: mockDestroy } as never;
      bot.cleanupAudio();
      expect(mockDestroy).toHaveBeenCalled();
    });

    it('logs error when getVoiceConnection throws during cleanup', () => {
      const { getVoiceConnection } = require('@discordjs/voice') as typeof import('@discordjs/voice');
      (getVoiceConnection as jest.Mock).mockImplementationOnce(() => {
        throw new Error('connection error');
      });
      const bot = createBot();
      expect(() => bot.cleanupAudio()).not.toThrow();
    });
  });

  describe('addPlayerHandlers', () => {
    it('registers error and idle handlers on the player', async () => {
      const bot = createBot();
      await bot.addPlayerHandlers();
      expect(mockPlayerOn).toHaveBeenCalledWith('error', expect.any(Function));
      expect(mockPlayerOn).toHaveBeenCalledWith('idle', expect.any(Function));
    });

    it('idle handler calls playNext when transitioning from Playing', async () => {
      mockGetSong.mockResolvedValue(undefined as never);
      const bot = createBot();
      await bot.addPlayerHandlers();

      const idleHandler = (mockPlayerOn as jest.Mock).mock.calls.find(
        (call: unknown[]) => call[0] === 'idle'
      )?.[1] as ((oldState: { status: string }) => Promise<void>) | undefined;

      await idleHandler?.({ status: 'playing' });
      expect(mockGetSong).toHaveBeenCalled();
    });

    it('idle handler advances after a buffering failure', async () => {
      mockGetSong.mockResolvedValueOnce(undefined as never);
      const bot = createBot();
      await bot.addPlayerHandlers();

      const idleHandler = (mockPlayerOn as jest.Mock).mock.calls.find(
        (call: unknown[]) => call[0] === 'idle'
      )?.[1] as ((oldState: { status: string }) => Promise<void>) | undefined;

      await idleHandler?.({ status: 'buffering' });
      expect(mockGetSong).toHaveBeenCalledTimes(1);
    });

    it('error handler logs when called', async () => {
      const { logConsole } = require('../../../src/helpers/logger') as { logConsole: jest.Mock };
      const bot = createBot();
      await bot.addPlayerHandlers();

      const errorHandler = (mockPlayerOn as jest.Mock).mock.calls.find(
        (call: unknown[]) => call[0] === 'error'
      )?.[1] as ((err: Error) => void) | undefined;

      errorHandler?.(new Error('player broke'));
      expect(logConsole).toHaveBeenCalled();
    });

    it('idle handler handles playNext throwing by cleaning up and releasing', async () => {
      mockGetSong.mockRejectedValue(new Error('getSong failed') as never);
      const bot = createBot();
      await bot.addPlayerHandlers();

      const idleHandler = (mockPlayerOn as jest.Mock).mock.calls.find(
        (call: unknown[]) => call[0] === 'idle'
      )?.[1] as ((oldState: { status: string }) => Promise<void>) | undefined;

      expect(idleHandler).toBeDefined();
      // Should not throw — error is caught inside the handler
      await expect(idleHandler!({ status: 'playing' })).resolves.toBeUndefined();
      expect(mockPlayerStop).toHaveBeenCalled();
    });

    it('idle handler logs cleanup error when cleanupAudio also throws', async () => {
      mockGetSong.mockRejectedValue(new Error('getSong failed') as never);
      mockPlayerStop.mockImplementationOnce(() => { throw new Error('stop failed'); });
      const bot = createBot();
      await bot.addPlayerHandlers();

      const idleHandler = (mockPlayerOn as jest.Mock).mock.calls.find(
        (call: unknown[]) => call[0] === 'idle'
      )?.[1] as ((oldState: { status: string }) => Promise<void>) | undefined;

      expect(idleHandler).toBeDefined();
      // Should still not throw — nested catch handles the cleanup error
      await expect(idleHandler!({ status: 'playing' })).resolves.toBeUndefined();
    });
  });

  describe('playNext - cancellation', () => {
    it('stop aborts the underlying pending queue read', async () => {
      const bot = createBot();
      let aborted = false;
      mockGetSong.mockImplementationOnce((_channel, _timeout, signal) => new Promise<void>(resolve => {
        (signal as AbortSignal).addEventListener('abort', () => {
          aborted = true;
          resolve();
        });
      }));
      const playing = bot.playNext();
      await new Promise(resolve => setImmediate(resolve));
      await bot.stop();
      await playing;
      expect(aborted).toBe(true);
      expect(mockPlayerPlay).not.toHaveBeenCalled();
      expect(bot.eventList.len).toBe(0);
    });

    it('discards a download that finishes after stop and releases only once it settles', async () => {
      const bot = createBot();
      mockGetSong.mockResolvedValueOnce(testEntry as never);
      const { promise, resolve } = Promise.withResolvers<Readable>();
      mockDownload.mockReturnValueOnce(promise);
      const playing = bot.playNext();
      await new Promise(done => setImmediate(done));
      expect(mockDownload).toHaveBeenCalled();
      const stopped = bot.stop();
      expect(mockDownload.mock.calls[0][2]).toMatchObject({ aborted: true });
      expect(mockReservation).not.toHaveBeenCalled();
      expect(mockDequeue).toHaveBeenCalledWith(bot.redis_queueKey, -1);
      // The Lua release operation checks for late arrivals atomically (integration-tested).
      const late = Readable.from(['stopped']);
      resolve(late);
      await Promise.all([playing, stopped]);
      expect(late.destroyed).toBe(true);
      expect(mockPlayerPlay).not.toHaveBeenCalled();
      expect(mockReservation).toHaveBeenCalledTimes(1);
      expectRelease();
    });

    it('serializes skip with the previous download and ignores the cancelled track', async () => {
      const bot = createBot();
      const next = { ...testEntry, youtubeVideoId: 'next' };
      mockGetSong.mockResolvedValueOnce(testEntry as never).mockResolvedValueOnce(next as never);
      const { promise, resolve } = Promise.withResolvers<Readable>();
      mockDownload.mockReturnValueOnce(promise).mockResolvedValueOnce(Readable.from(['next']) as never);
      const initial = bot.playNext();
      await new Promise(done => setImmediate(done));
      const skipped = bot.playNext(true);
      expect(mockDownload).toHaveBeenCalledTimes(1);
      const late = Readable.from(['old']);
      resolve(late);
      await Promise.all([initial, skipped]);
      expect(late.destroyed).toBe(true);
      expect(mockPlayerPlay).toHaveBeenCalledTimes(1);
      expect(bot.nowPlaying).toBe(next);
    });

    it('applies both rapid skips while the first download is still pending', async () => {
      const bot = createBot();
      const queue = ['A', 'B', 'C'].map(youtubeVideoId => ({ ...testEntry, youtubeVideoId }));
      mockGetSong.mockImplementation(async () => queue.shift());
      const { promise, resolve } = Promise.withResolvers<Readable>();
      mockDownload.mockReturnValueOnce(promise).mockImplementation(async id => Readable.from([id]));
      const initial = bot.playNext();
      await new Promise(done => setImmediate(done));
      expect(mockDownload).toHaveBeenCalledWith('A', 'guild-1', expect.any(AbortSignal));
      const skipOne = bot.playNext(true);
      const skipTwo = bot.playNext(true);
      resolve(Readable.from(['A']));
      await Promise.all([initial, skipOne, skipTwo]);
      expect(mockDownload.mock.calls.map(([id]) => id)).toEqual(['A', 'C']);
      expect(mockPlayerPlay).toHaveBeenCalledTimes(1);
      expect(bot.nowPlaying?.youtubeVideoId).toBe('C');
    });

    it.each([false, true])('a startup skip consumes the first song even when its read has not completed (started=%s)', async started => {
      const bot = createBot();
      const queue = ['A', 'B'].map(youtubeVideoId => ({ ...testEntry, youtubeVideoId }));
      mockGetSong.mockImplementation(async () => queue.shift());
      if(started) {
        mockGetSong.mockImplementationOnce((_channel, _timeout, signal) => new Promise<void>(resolve => {
          (signal as AbortSignal).addEventListener('abort', () => resolve());
        }));
      }
      mockDownload.mockImplementation(async id => Readable.from([id]));
      const initial = bot.playNext();
      if(started) await new Promise(done => setImmediate(done));
      await Promise.all([initial, bot.playNext(true)]);
      expect(mockDownload.mock.calls.map(([id]) => id)).toEqual(['B']);
      expect(bot.nowPlaying?.youtubeVideoId).toBe('B');
    });

    it('applies pause from a pending download when audio starts', async () => {
      const bot = createBot();
      await bot.addPlayerHandlers();
      const playing = mockPlayerOn.mock.calls.find(([name]) => name === 'playing')![1] as () => void;
      mockGetSong.mockResolvedValueOnce(testEntry as never);
      const { promise, resolve } = Promise.withResolvers<Readable>();
      mockDownload.mockReturnValueOnce(promise);
      const initial = bot.playNext();
      await new Promise(done => setImmediate(done));
      await bot.pause();
      expect(mockPlayerPause).not.toHaveBeenCalled();
      resolve(Readable.from(['test']));
      await initial;
      playing();
      expect(mockPlayerPause).toHaveBeenCalledTimes(1);
    });

    it('does not play when getSong returns undefined (queue empty)', async () => {
      const bot = createBot();
      mockGetSong.mockResolvedValue(undefined as never);
      await bot.playNext();
      expect(mockPlayerPlay).not.toHaveBeenCalled();
    });
  });

  describe('playNext - player.play throws', () => {
    it('re-enqueues entry and rethrows when player.play throws', async () => {
      const bot = createBot();
      const { Readable } = require('stream');
      const mockStream = new Readable({ read() { this.push(null); } });
      mockGetSong.mockResolvedValue(testEntry as never);
      mockDownload.mockResolvedValue(mockStream as never);
      mockPlayerPlay.mockImplementationOnce(() => { throw new Error('play error'); });

      await expect(bot.playNext()).rejects.toThrow('play error');
      expect(mockAddSong).toHaveBeenCalledWith('ch-1', [testEntry], true);
    });
  });

  describe('static init and connect', () => {
    it.each([null, { isVoiceBased: () => false }])('does not start downloads for an invalid channel %p', async channel => {
      const { client } = require('../../../src/voice_bot/main');
      client.channels.fetch.mockResolvedValueOnce(channel);
      await expect(VoiceBot.init({
        channelId: 'ch-1', guildId: 'guild-1', voiceAdapter: {} as never, idleTimeout: 30,
      })).rejects.toThrow('VoiceBotInitError');
      expect(mockGetSong).not.toHaveBeenCalled();
      expect(mockDownload).not.toHaveBeenCalled();
    });

    it('discards a stale guild connection and cleans up an unsuccessful join', async () => {
      const voice = require('@discordjs/voice');
      const stale = { destroy: jest.fn() };
      const joining = { destroy: jest.fn(), subscribe: jest.fn() };
      voice.getVoiceConnection.mockReturnValueOnce(stale);
      voice.joinVoiceChannel.mockReturnValueOnce(joining);
      voice.entersState.mockRejectedValueOnce(new Error('join timed out'));
      await expect(VoiceBot.connect({
        channelId: 'ch-1', guildId: 'guild-1', voiceAdapter: {} as never,
      })).rejects.toThrow('join timed out');
      expect(stale.destroy.mock.invocationCallOrder[0]).toBeLessThan(voice.joinVoiceChannel.mock.invocationCallOrder[0]);
      expect(voice.joinVoiceChannel).toHaveBeenCalledWith(expect.objectContaining({ channelId: 'ch-1' }));
      expect(joining.subscribe).not.toHaveBeenCalled();
      expect(joining.destroy).toHaveBeenCalledTimes(1);
    });

    it('connect creates a voice connection and audio player', async () => {
      const { joinVoiceChannel, createAudioPlayer } = require('@discordjs/voice') as typeof import('@discordjs/voice');
      const result = await VoiceBot.connect({
        channelId: 'ch-1',
        guildId: 'guild-1',
        voiceAdapter: {} as never,
        channelName: 'test-channel',
      });
      expect(joinVoiceChannel).toHaveBeenCalled();
      expect(createAudioPlayer).toHaveBeenCalled();
      expect(result).toHaveProperty('player');
    });

    it('init fetches channel, connects, and returns a VoiceBot', async () => {
      const { client } = require('../../../src/voice_bot/main') as { client: { channels: { fetch: jest.Mock }, guilds: { fetch: jest.Mock } } };
      mockGetSong.mockResolvedValue(undefined as never);
      const bot = await VoiceBot.init({
        channelId: 'ch-1',
        guildId: 'guild-1',
        voiceAdapter: {} as never,
        idleTimeout: 30,
      });
      expect(client.channels.fetch).toHaveBeenCalledWith('ch-1');
      expect(bot).toBeInstanceOf(VoiceBot);
    });
  });
});
