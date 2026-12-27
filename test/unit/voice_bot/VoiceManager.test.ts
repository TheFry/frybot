import { beforeEach, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'events';
import type { Client } from 'discord.js';
import type Redis from 'ioredis';
import { VoiceManager } from '../../../src/voice_bot/VoiceManager';

const mockSessions: FakeSession[] = [];
const mockConnections: FakeConnection[] = [];
const mockJoin = jest.fn<(opts: {group:string}) => FakeConnection>(() => new FakeConnection());
const mockReady = jest.fn<() => Promise<void>>();
const mockActive = jest.fn<() => Promise<{guildId:string;channelId:string}[]>>();
const mockRead = jest.fn(async () => ({ revision: 'r' }));
const mockApply = jest.fn(async () => ({ status: 'applied' }));
class FakeSession {
  stopped = false;
  idle = true;
  close = jest.fn();
  handle = jest.fn(async () => 'ok');
  recover = jest.fn(async () => {});
  constructor(public options: { onIdle: () => void }) { mockSessions.push(this); }
}
class FakeConnection extends EventEmitter {
  state = { status: 'ready' };
  subscribe = jest.fn();
  destroy = jest.fn();
  constructor() { super(); mockConnections.push(this); }
}
jest.mock('@discordjs/voice', () => ({
  createAudioPlayer: () => ({}), NoSubscriberBehavior: { Pause: 'pause' },
  joinVoiceChannel: (...args: [{group:string}]) => mockJoin(...args),
  entersState: () => mockReady(), VoiceConnectionStatus: { Ready: 'ready', Destroyed: 'destroyed', Disconnected: 'disconnected' }
}));
jest.mock('../../../src/voice_bot/PlaybackSession', () => ({
  get PlaybackSession() { return FakeSession; }
}));
jest.mock('../../../src/storage/PlaylistRepository', () => ({
  PlaylistRepository: class {
    static active() { return mockActive(); }
    read = mockRead;
    apply = mockApply;
  }
}));

const clients = ['1','2','3'].map(id => ({
  user: { id }, isReady: () => true,
  guilds: { cache: new Map(['a','b'].map(g => [g, { voiceAdapterCreator: id }])) }
})) as unknown as Client[];
const play = { type: 'play', guildId: 'a', channelId: '1', interactionId: 'i' } as const;
const make = (count = 1) => new VoiceManager({} as Redis, clients, 0, count, { key: 'k', token: 't' }, jest.fn());
beforeEach(() => {
  jest.clearAllMocks();
  mockSessions.length = mockConnections.length = 0;
  mockActive.mockResolvedValue([]);
  mockReady.mockResolvedValue();
});

it('allocates three independent groups in one guild, reuses accounts across guilds and reclaims stopped slots', async () => {
  const manager = make();
  for(const channelId of ['1','2','3']) await manager.handle({ ...play, channelId });
  expect(mockJoin.mock.calls.map(call => call[0].group)).toEqual(['1','2','3']);
  expect(await manager.handle({ ...play, channelId: '4' })).toMatch(/No voice bot/);
  await manager.handle({ ...play, channelId: '5', guildId: 'b' });
  expect(mockConnections[3].subscribe).toHaveBeenCalled();
  mockSessions[1].stopped = true;
  await manager.handle({ ...play, channelId: '2', type: 'stop' });
  expect(mockConnections[1].destroy).toHaveBeenCalled();
  expect(mockConnections[0].destroy).not.toHaveBeenCalled();
  expect(await manager.handle({ ...play, channelId: '4' })).toBe('ok');
  await expect(manager.handle({ ...play, guildId: 'b' })).rejects.toThrow('mismatch');
  manager.close();
  await expect(manager.handle(play)).rejects.toThrow('Wrong manager');
});

it('ignores stale disconnects and idle timers, and recovers only this partition', async () => {
  const manager = make(2);
  const cmd = { ...play, guildId: 'b' };
  mockActive.mockResolvedValue([play, cmd, cmd]);
  await manager.recover();
  expect(mockSessions).toHaveLength(1);
  mockSessions[0].idle = false;
  mockSessions[0].options.onIdle();
  await manager.handle(cmd);
  expect(mockSessions[0].close).not.toHaveBeenCalled();
  mockSessions[0].idle = true;
  mockSessions[0].options.onIdle();
  await manager.handle(cmd);
  mockConnections[0].emit('disconnected');
  expect(mockSessions[1].close).not.toHaveBeenCalled();
  mockConnections[1].state.status = 'destroyed';
  mockConnections[1].emit('destroyed');
  expect(mockSessions[1].close).toHaveBeenCalled();
  manager.close();
  await manager.recover();
  expect(mockSessions).toHaveLength(2);
  await expect(make(2).handle(play)).rejects.toThrow('Wrong manager');
});

it('handles stale and offline commands without joining a voice channel', async () => {
  const manager = make();
  const stop = { ...play, type: 'stop' } as const;
  expect(await manager.handle({ ...play, expiresAt: 1 })).toMatch(/expired/);
  expect(await manager.handle({ ...play, type: 'pause' })).toMatch(/Nothing/);
  expect(await manager.handle(stop)).toMatch(/Stopped/);
  mockRead.mockResolvedValueOnce({ revision: 'command:i' });
  await manager.handle(stop);
  expect(mockApply).toHaveBeenCalledTimes(1);
  mockApply.mockResolvedValueOnce({ status: 'conflict' });
  await expect(manager.handle(stop)).rejects.toThrow('changed');
  expect(mockJoin).not.toHaveBeenCalled();
});

it('releases failed connections and sessions', async () => {
  const manager = make();
  mockReady.mockRejectedValueOnce(new Error('join'));
  await manager.handle(play);
  expect(mockSessions[0].close).toHaveBeenCalled();
  await manager.handle(play);
  mockSessions[1].handle.mockRejectedValueOnce(new Error('failed'));
  await expect(manager.handle(play)).rejects.toThrow('failed');
  expect(mockSessions[1].close).toHaveBeenCalled();
});
