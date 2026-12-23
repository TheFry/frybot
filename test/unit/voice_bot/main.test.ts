import { describe, expect, it, jest, beforeEach } from '@jest/globals';

// ─── Mock control references ──────────────────────────────────────────────────
// Declared at module scope so factories can close over them.

const mockSubscriberOn = jest.fn();
const mockGet = jest.fn();
const mockReservation = jest.fn();
const mockSmembers = jest.fn();
const mockFreeClientBlmove = jest.fn();

// ─── Mock declarations ────────────────────────────────────────────────────────

jest.mock('timers/promises', () => ({
  setTimeout: jest.fn().mockResolvedValue(undefined as never),
}));

jest.mock('../../../src/helpers/logger', () => ({
  logConsole: jest.fn(),
  LogType: { Error: 1, Warn: 2, Debug: 3 },
}));

jest.mock('../../../src/helpers/redis', () => ({
  newClient: jest.fn().mockResolvedValue({
    get: mockGet,
    channelReservation: mockReservation,
    smembers: mockSmembers,
    // Both reserveChannels (blmove) and watchChannelEvents (subscribe) call duplicate().
    // Returning a single object with both methods is sufficient for these tests.
    duplicate: jest.fn().mockReturnValue({
      blmove: mockFreeClientBlmove,
      on: mockSubscriberOn,
      subscribe: jest.fn(),
    }),
    on: jest.fn(),
  } as never),
}));

jest.mock('../../../src/voice_bot/VoiceBot', () => ({
  VoiceBot: {
    init: jest.fn().mockResolvedValue({
      advance: jest.fn().mockResolvedValue(undefined as never),
      eventList: { lpush: jest.fn() },
      processEvents: jest.fn().mockResolvedValue(undefined as never),
      readyForEvents: false,
      cleanupAudio: jest.fn(),
      releaseChannel: jest.fn().mockResolvedValue(undefined as never),
    } as never),
  },
  connectedGuilds: {},
  voicebotList: {},
}));

jest.mock('discord.js', () => {
  const EventEmitter = require('events').EventEmitter;
  const inst = new EventEmitter();
  inst.login = jest.fn().mockResolvedValue('token' as never);
  inst.guilds = { fetch: jest.fn().mockResolvedValue({ voiceAdapterCreator: {} } as never) };
  inst.application = { id: 'test-bot-id' };
  return {
    Client: jest.fn().mockImplementation(() => inst),
    GatewayIntentBits: { Guilds: 1, GuildVoiceStates: 2 },
  };
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

type VBModule = {
  VoiceBot: { init: jest.MockedFunction<(...args: unknown[]) => Promise<unknown>> };
  connectedGuilds: Record<string, boolean>;
  voicebotList: Record<string, unknown>;
};

/**
 * Reload main.ts and VoiceBot fresh so each test gets an unregistered
 * client.once handler and a clean connectedGuilds object.
 */
function loadFresh() {
  jest.resetModules();
  const main = require('../../../src/voice_bot/main') as { client: import('events').EventEmitter };
  const vb = require('../../../src/voice_bot/VoiceBot') as VBModule;
  return { client: main.client, ...vb };
}

/** Returns a minimal bot stub accepted by initChannel after VoiceBot.init. */
function makeBotStub() {
  return {
    advance: jest.fn().mockResolvedValue(undefined as never),
    eventList: { lpush: jest.fn() },
    processEvents: jest.fn().mockResolvedValue(undefined as never),
    readyForEvents: false,
    cleanupAudio: jest.fn(),
    releaseChannel: jest.fn().mockResolvedValue(undefined as never),
  };
}

/**
 * Resolves once the free-channels while loop calls blmove for the first time,
 * which means startup recovery has fully completed. The blmove then hangs so
 * the loop does not spin.
 */
function onNextBlmove(): Promise<void> {
  return new Promise(resolve => {
    mockFreeClientBlmove.mockImplementationOnce(() => {
      resolve();
      return new Promise(() => {});
    });
  });
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('voice_bot/main — reserveChannels', () => {
  beforeEach(() => {
    // Reset all mock state, then restore the defaults needed across every test.
    jest.resetAllMocks();
    mockReservation.mockResolvedValue(1 as never);
    mockSmembers.mockResolvedValue([] as never);
    mockFreeClientBlmove.mockReturnValue(new Promise(() => {}));
  });

  // ── Startup recovery: channels already in WATCHED_CHANNELS_KEY on boot ──────

  describe('startup recovery', () => {
    it('skips a channel when its guildId is missing from redis', async () => {
      const { client, VoiceBot } = loadFresh();
      mockSmembers.mockResolvedValueOnce(['ch-1'] as never);
      mockGet.mockResolvedValueOnce(null as never); // no guild-id key in redis

      const done = onNextBlmove();
      client.emit('clientReady', client);
      await done;

      expect(VoiceBot.init).not.toHaveBeenCalled();
      expect(mockReservation.mock.calls.map(args => args[7])).toEqual(['recover', 'retry']);
    });

    it('skips a channel when its guild is already connected (deduplication guard)', async () => {
      const { client, VoiceBot, connectedGuilds } = loadFresh();
      connectedGuilds['guild-1'] = true; // bot already owns a channel in this guild

      mockSmembers.mockResolvedValueOnce(['ch-2'] as never); // second channel, same guild
      mockGet.mockResolvedValueOnce('guild-1' as never);

      const done = onNextBlmove();
      client.emit('clientReady', client);
      await done;

      expect(VoiceBot.init).not.toHaveBeenCalled();
      expect(mockReservation.mock.calls.map(args => args[7])).toEqual(['recover', 'retry']);
      expect(connectedGuilds['guild-1']).toBe(true); // pre-existing entry untouched
    });

    it('skips a channel owned by a different bot instance', async () => {
      const { client, VoiceBot } = loadFresh();
      mockSmembers.mockResolvedValueOnce(['ch-1'] as never);
      mockReservation.mockResolvedValueOnce(0 as never); // owned by a different application

      const done = onNextBlmove();
      client.emit('clientReady', client);
      await done;

      expect(VoiceBot.init).not.toHaveBeenCalled();
    });

    it('initializes VoiceBot and marks guild connected when channel is free', async () => {
      const { client, VoiceBot, connectedGuilds } = loadFresh();
      mockSmembers.mockResolvedValueOnce(['ch-1'] as never);
      mockGet.mockResolvedValueOnce('guild-1' as never);

      const initCalled = new Promise<void>(resolve => {
        VoiceBot.init.mockImplementationOnce(async () => { resolve(); return makeBotStub(); });
      });

      client.emit('clientReady', client);
      await initCalled;
      // One setImmediate lets the lines after `await VoiceBot.init()` in
      // initChannel run (setting connectedGuilds and calling advance).
      await new Promise(resolve => setImmediate(resolve));

      expect(VoiceBot.init).toHaveBeenCalledWith(expect.objectContaining({
        channelId: 'ch-1',
        guildId: 'guild-1',
      }));
      expect(connectedGuilds['guild-1']).toBe(true);
    });

    it('preserves commands during connection and dispatches while the first download is pending', async () => {
      const { client, VoiceBot } = loadFresh();
      const bot = makeBotStub();
      const { promise, resolve } = Promise.withResolvers<typeof bot>();
      const started = Promise.withResolvers<void>();
      bot.advance.mockReturnValueOnce(new Promise(() => {}));
      mockSmembers.mockResolvedValueOnce(['ch-1'] as never);
      mockGet.mockResolvedValueOnce('guild-1' as never);
      VoiceBot.init.mockImplementationOnce(() => {
        started.resolve();
        return promise;
      });
      client.emit('clientReady', client);
      await started.promise;
      const publish = mockSubscriberOn.mock.calls.find(([name]) => name === 'message')![1] as
        (channel: string, payload: string) => Promise<void>;
      const pause = { type: 'pause', channelId: 'ch-1' };
      const stop = { type: 'stop', channelId: 'ch-1' };
      await publish('discord:channel-events', JSON.stringify(pause));
      resolve(bot);
      await new Promise(done => setImmediate(done));
      expect(bot.advance).toHaveBeenCalledTimes(1);
      expect(bot.processEvents).toHaveBeenCalledTimes(1);
      await publish('discord:channel-events', JSON.stringify(stop));
      expect(bot.eventList.lpush.mock.calls).toEqual([[pause], [stop]]);
    });

    it('releases channel without setting connectedGuilds when VoiceBot.init throws', async () => {
      const { client, VoiceBot, connectedGuilds } = loadFresh();
      mockSmembers.mockResolvedValueOnce(['ch-1'] as never);
      mockGet.mockResolvedValueOnce('guild-1' as never);
      VoiceBot.init.mockRejectedValueOnce(new Error('voice connect failed') as never);

      const done = onNextBlmove();
      client.emit('clientReady', client);
      await done;

      expect(VoiceBot.init).toHaveBeenCalled();
      expect(connectedGuilds['guild-1']).toBeUndefined();
      expect(mockReservation.mock.calls.map(args => args[7])).toEqual(['recover', 'retry']);
    });
  });

  // ── Free-channels while loop: channels arriving at runtime ──────────────────

  describe('free-channels loop', () => {
    it('backs off failed connections without preventing another guild from starting', async () => {
      const { client, VoiceBot, connectedGuilds } = loadFresh();
      mockGet.mockResolvedValueOnce('guild-1' as never).mockResolvedValueOnce('guild-2' as never);
      VoiceBot.init.mockRejectedValueOnce(new Error('connection failed'));
      mockFreeClientBlmove.mockResolvedValueOnce('ch-1' as never)
        .mockResolvedValueOnce('ch-1' as never).mockResolvedValueOnce('ch-2' as never);
      const done = onNextBlmove();
      client.emit('clientReady', client);
      await done;
      expect(mockFreeClientBlmove).toHaveBeenCalledWith('frybot:free-channels', 'frybot:free-channels', 'RIGHT', 'RIGHT', 0);
      const attempts = mockReservation.mock.calls.filter(args => args[7] === 'claim').map(args => args[8]);
      expect(attempts).toEqual([expect.any(String), expect.any(String)]);
      expect(attempts[0]).not.toBe(attempts[1]);
      expect(mockReservation.mock.calls.map(args => args.slice(5, 8))).toEqual([
        ['ch-1', 'test-bot-id', 'claim'], ['ch-1', 'test-bot-id', 'retry'],
        ['ch-1', 'test-bot-id', 'defer'], ['ch-2', 'test-bot-id', 'claim'],
      ]);
      expect(VoiceBot.init).toHaveBeenCalledTimes(2);
      expect(connectedGuilds).toEqual({ 'guild-2': true });
    });

    it('reconciles a lost claim response instead of unconditionally releasing it', async () => {
      const { client, VoiceBot } = loadFresh();
      mockFreeClientBlmove.mockResolvedValueOnce('ch-1' as never);
      mockSmembers.mockResolvedValueOnce([] as never).mockResolvedValueOnce(['ch-1'] as never);
      mockReservation.mockRejectedValueOnce(new Error('lost response') as never).mockResolvedValueOnce(0 as never);
      const done = onNextBlmove();
      client.emit('clientReady', client);
      await done;
      expect(mockReservation.mock.calls.map(args => args[7])).toEqual(['claim', 'recover']);
      expect(VoiceBot.init).not.toHaveBeenCalled();
    });

    it('skips channel when the atomic claim returns 0 (race — another bot instance won)', async () => {
      const { client, VoiceBot } = loadFresh();
      mockReservation.mockResolvedValueOnce(0 as never);

      // First blmove returns a channel; second signals that the first iteration
      // fully completed (so we can assert without a timing dependency).
      const firstIterationDone = new Promise<void>(resolve => {
        mockFreeClientBlmove
          .mockReturnValueOnce(Promise.resolve('ch-1') as never)
          .mockImplementationOnce(() => { resolve(); return new Promise(() => {}); });
      });

      client.emit('clientReady', client);
      await firstIterationDone;

      expect(VoiceBot.init).not.toHaveBeenCalled();
    });

    it('initializes VoiceBot and marks guild connected when the atomic claim returns 1', async () => {
      const { client, VoiceBot, connectedGuilds } = loadFresh();
      mockReservation.mockResolvedValueOnce(1 as never);
      mockGet.mockResolvedValueOnce('guild-1' as never);

      const initCalled = new Promise<void>(resolve => {
        VoiceBot.init.mockImplementationOnce(async () => { resolve(); return makeBotStub(); });
      });

      mockFreeClientBlmove
        .mockReturnValueOnce(Promise.resolve('ch-1') as never)
        .mockReturnValue(new Promise(() => {}));

      client.emit('clientReady', client);
      await initCalled;
      await new Promise(resolve => setImmediate(resolve));

      expect(VoiceBot.init).toHaveBeenCalledWith(expect.objectContaining({
        channelId: 'ch-1',
        guildId: 'guild-1',
      }));
      expect(connectedGuilds['guild-1']).toBe(true);
    });
  });
});
