import { beforeEach, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'events';
import type { Client } from 'discord.js';
import type Redis from 'ioredis';
import { VoiceManager } from '../../../src/voice_bot/VoiceManager';

const mockSessions: FakeSession[] = [];
const mockConnections: FakeConnection[] = [];
const mockJoin = jest.fn<(opts: {group:string; channelId:string}) => FakeConnection>(opts => new FakeConnection(opts));
const mockReady = jest.fn<() => Promise<void>>();
const mockActive = jest.fn<() => Promise<{guildId:string;channelId:string}[]>>();
const mockRead = jest.fn(async () => ({ revision: 'r', queued: 1, current: null }));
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
  unsubscribe = jest.fn();
  subscribe = jest.fn(() => ({ unsubscribe: this.unsubscribe }));
  destroy = jest.fn();
  constructor(public joinConfig: {channelId: string}) { super(); mockConnections.push(this); }
}
jest.mock('@discordjs/voice', () => ({
  createAudioPlayer: () => ({ pause: jest.fn() }), NoSubscriberBehavior: { Pause: 'pause' },
  joinVoiceChannel: (...args: [{group:string; channelId:string}]) => mockJoin(...args),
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

const clients = ['1','2','3'].map(id => Object.assign(new EventEmitter(), {
  user: { id }, isReady: () => true,
  guilds: { cache: new Map(['a','b'].map(g => [g, { voiceAdapterCreator: id }])) }
})) as unknown as Client[];
const play = { type: 'play', guildId: 'a', channelId: '1', interactionId: 'i' } as const;
const make = (count = 1) => new VoiceManager({} as Redis, clients, 0, count, { key: 'k', token: 't' }, jest.fn());
beforeEach(() => {
  jest.clearAllMocks();
  mockRead.mockReset().mockResolvedValue({ revision: 'r', queued: 1, current: null });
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
  await new Promise(resolve => setImmediate(resolve));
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
  mockRead.mockResolvedValueOnce({ revision: 'command:i', queued: 0, current: null });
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
  await new Promise(resolve => setImmediate(resolve));
  expect(mockSessions[0].close).toHaveBeenCalled();
  await manager.handle(play);
  mockSessions[1].handle.mockRejectedValueOnce(new Error('failed'));
  await expect(manager.handle(play)).rejects.toThrow('failed');
  await new Promise(resolve => setImmediate(resolve));
  expect(mockSessions[1].close).toHaveBeenCalled();
});

it('does not join a channel cleared since the recovery scan', async () => {
  const manager = make();
  mockActive.mockResolvedValue([play]);
  mockRead.mockResolvedValueOnce({ revision: 'command:stop', queued: 0, current: null });
  await manager.recover();
  expect(mockJoin).not.toHaveBeenCalled();
});

it('finishes a pending transition before closing a disconnected slot', async () => {
  const manager = make();
  await manager.handle(play);
  await manager.handle({ ...play, channelId: '2' });
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<string>();
  mockSessions[0].handle.mockImplementationOnce(() => { started.resolve(); return finish.promise; });
  const pending = manager.handle({ ...play, type: 'pause' });
  await started.promise;
  mockConnections[0].emit('disconnected');
  const closedEarly = mockSessions[0].close.mock.calls.length;
  finish.resolve('Paused');
  expect(await pending).toBe('Paused');
  await manager.handle({ ...play, channelId: '2', type: 'pause' });
  expect(closedEarly).toBe(0);
  expect(mockSessions[0].close).toHaveBeenCalledTimes(1);
  expect(mockSessions[1].close).not.toHaveBeenCalled();
  manager.close();
});

it('checks the deadline again after an offline read and skips closed connections', async () => {
  const manager = make();
  const cmd = { ...play, type: 'stop', expiresAt: Date.now() + 10000 } as const;
  mockRead.mockReset().mockImplementationOnce(async () => {
    Object.assign(cmd, { expiresAt: 1 });
    return { revision: 'r', queued: 0, current: null };
  });
  expect(await manager.handle(cmd)).toMatch(/expired/);
  expect(mockApply).not.toHaveBeenCalled();
  const ready = Promise.withResolvers<void>();
  mockReady.mockReturnValueOnce(ready.promise);
  await manager.handle(play);
  manager.close();
  ready.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(mockConnections[0].subscribe).not.toHaveBeenCalled();
});

it('releases a moved bot without following it or disrupting another account', async () => {
  const manager = make();
  await manager.handle(play);
  const client = clients[0] as unknown as EventEmitter;
  const move = (id: string, guild: string, channelId: string) =>
    client.emit('voiceStateUpdate', { channelId: '1' }, { id, guild: { id: guild }, channelId });
  move('1','b','2');
  move('2','a','2');
  move('1','a','1');
  await new Promise(resolve => setImmediate(resolve));
  expect(mockSessions[0].close).not.toHaveBeenCalled();
  move('1','a','2');
  expect(mockConnections[0].unsubscribe).toHaveBeenCalledTimes(1);
  await new Promise(resolve => setImmediate(resolve));
  expect(mockSessions[0].close).toHaveBeenCalled();
  manager.close();
});

it('ignores the previous channel leave after reallocating the same bot', async () => {
  const manager = make();
  await manager.handle(play);
  mockSessions[0].stopped = true;
  await manager.handle({ ...play, type: 'stop' });
  await manager.handle({ ...play, channelId: '2' });
  const bot = clients[0] as unknown as EventEmitter;
  bot.emit('voiceStateUpdate', { channelId: '1' }, { id: '1', guild: { id: 'a' }, channelId: null });
  await new Promise(resolve => setImmediate(resolve));
  expect(mockSessions[1].close).not.toHaveBeenCalled();
  manager.close();
});

it('never subscribes after a move races a pending Ready handshake', async () => {
  const manager = make();
  const ready = Promise.withResolvers<void>();
  mockReady.mockReturnValueOnce(ready.promise);
  await manager.handle(play);
  (clients[0] as unknown as EventEmitter).emit('voiceStateUpdate', { channelId: '1' },
    { id: '1', guild: { id: 'a' }, channelId: '2' });
  ready.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(mockConnections[0].subscribe).not.toHaveBeenCalled();
  manager.close();
});

it('ignores a stale leave before a new same-channel join but honors a subsequent kick', async () => {
  const manager = make();
  await manager.handle(play);
  mockSessions[0].stopped = true;
  await manager.handle({ ...play, type: 'stop' });
  const ready = Promise.withResolvers<void>();
  mockReady.mockReturnValueOnce(ready.promise);
  await manager.handle(play);
  const bot = clients[0] as unknown as EventEmitter;
  const update = (from: string | null, to: string | null) => bot.emit('voiceStateUpdate',
    { channelId: from }, { id: '1', guild: { id: 'a' }, channelId: to });
  update('1', null);
  update(null, '1');
  ready.resolve();
  await new Promise(resolve => setImmediate(resolve));
  expect(mockConnections[1].subscribe).toHaveBeenCalledTimes(1);
  update('1', null);
  await new Promise(resolve => setImmediate(resolve));
  expect(mockSessions[1].close).toHaveBeenCalledTimes(1);
  manager.close();
});
