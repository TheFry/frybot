import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import type { AudioPlayer } from '@discordjs/voice';
import type { AudioProvider, YouTubeRequest } from '../../../src/audio/AudioProvider';
import type { PlaylistRepository, Snapshot, Track } from '../../../src/storage/PlaylistRepository';
import { PlaybackSession } from '../../../src/voice_bot/PlaybackSession';
import { encodePlayback } from '../../../src/voice_bot/encode';

jest.mock('@discordjs/voice', () => ({
  AudioPlayerStatus: { Idle: 'idle', Playing: 'playing', Paused: 'paused' },
  StreamType: { OggOpus: 'ogg/opus' },
  createAudioResource: (stream: Readable) => ({ stream }),
}));
jest.mock('../../../src/voice_bot/encode', () => ({ encodePlayback: jest.fn((stream: Readable) => stream) }));
jest.mock('../../../src/audio/AudioProvider', () => ({ youtubeProvider: jest.fn(() => ({})) }));
jest.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, _: undefined, { signal }: { signal: AbortSignal }) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  }),
}));

const [a, b, c]: Track[] = ['A', 'B', 'C'].map(id => ({ id, title: id, audio: { type: 'youtube', videoId: id } }));
const flush = () => jest.advanceTimersByTimeAsync(0);
const sessions: PlaybackSession[] = [];

class Player extends EventEmitter {
  state: { status: string; resource?: object } = { status: 'idle' };
  transition(status: string, resource?: object) {
    const old = this.state;
    this.state = { status, resource };
    this.emit('stateChange', old, this.state);
  }
  play = jest.fn((resource: object) => this.transition('playing', resource));
  stop = jest.fn(() => this.transition('idle'));
  pause = jest.fn(() => this.transition('paused', this.state.resource));
  unpause = jest.fn(() => this.transition('playing', this.state.resource));
}

function fixture(initial: Track | null = null, queue: Track[] = [], paused = false) {
  const player = new Player();
  const onIdle = jest.fn();
  const onFatal = jest.fn();
  const createStream = jest.fn<AudioProvider<YouTubeRequest>['createStream']>().mockImplementation(async () => new PassThrough());
  const state: Snapshot = {
    status: 'read', revision: 'start', current: initial, generation: initial ? 'start' : '', paused, queued: queue.length,
  };
  const read = jest.fn(async () => ({ ...state }));
  const seen = new Set<string>();
  const apply = jest.fn<PlaylistRepository['apply']>(async (operation, revision, change) => {
    if(seen.has(operation)) return { ...state, status: 'duplicate' };
    if(revision !== state.revision) return { ...state, status: 'conflict' };
    seen.add(operation);
    state.revision = operation;
    switch(change.action) {
      case 'append': queue.push(...change.tracks); break;
      case 'next': queue.unshift(...change.tracks); break;
      case 'stop':
        queue.length = 0;
        state.current = null;
        state.generation = '';
        break;
      case 'advance':
        state.current = queue.shift() ?? null;
        state.generation = state.current ? operation : '';
        break;
      case 'pause': state.paused = true; break;
      case 'unpause': state.paused = false; break;
    }
    state.queued = queue.length;
    return { ...state, status: 'applied' };
  });
  const options = {
    guildId: 'g', channelId: 'c', player: player as unknown as AudioPlayer, onIdle, onFatal,
    repository: { read, apply } as unknown as PlaylistRepository, provider: { createStream },
  };
  const session = new PlaybackSession(options);
  sessions.push(session);
  let id = 0;
  const send = (type: Parameters<PlaybackSession['handle']>[0]['type'], tracks?: Track[], interactionId = String(++id)) =>
    session.handle({ type, tracks, interactionId });
  return { options, session, send, read, apply, player, state, onIdle, onFatal, createStream, queue };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});
afterEach(() => {
  for(const session of sessions.splice(0)) session.close();
  jest.useRealTimers();
});

it('applies FIFO commands, preserves next batches, and ignores duplicate idle and stale error callbacks', async () => {
  const { session, send, createStream, player, state, queue, onIdle } = fixture();
  await session.recover();
  expect(session.idle).toBe(true);
  expect(await send('play', [a, c])).toBe('Queued 2 songs.');
  expect(await send('next', [b])).toBe('Queued 1 song.');
  expect(queue).toEqual([b, c]);
  const first = player.state;
  player.transition('idle');
  player.emit('stateChange', first, player.state);
  await flush();
  expect(state.current).toEqual(b);
  player.emit('error', { resource: first.resource });
  player.emit('stateChange', first, { status: 'idle' });
  await flush();
  expect(createStream).toHaveBeenCalledTimes(2);
  player.emit('error', { resource: player.state.resource });
  await flush();
  expect(state.current).toEqual(c);
  await jest.advanceTimersByTimeAsync(600_000);
  expect(onIdle).not.toHaveBeenCalled();
  player.transition('idle');
  await jest.advanceTimersByTimeAsync(599_999);
  expect(session.idle).toBe(true);
  expect(onIdle).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(onIdle).toHaveBeenCalledTimes(1);
});

it('restarts the current item without taking another, restores pause and honors unpause', async () => {
  const { session, send, apply, createStream, player } = fixture(a, [b], true);
  await session.recover();
  await session.recover();
  expect(apply).not.toHaveBeenCalled();
  expect(createStream).toHaveBeenCalledTimes(1);
  expect(createStream).toHaveBeenCalledWith(a.audio, expect.any(AbortSignal));
  expect(player.state.status).toBe('paused');
  expect(await send('unpause')).toMatch(/Resumed/);
  expect(player.state.status).toBe('playing');
  expect(await send('pause')).toMatch(/Paused/);
  expect(player.state.status).toBe('paused');
});

it('claims pending work on recovery and replays the last song while idle', async () => {
  const { session, send, createStream, player, state } = fixture(null, [a]);
  await session.recover();
  expect(state.current).toEqual(a);
  player.transition('idle');
  await flush();
  expect(state.current).toBeNull();
  await send('replay');
  expect(state.current).toEqual(a);
  expect(createStream).toHaveBeenCalledTimes(2);
});

it('remembers pause while downloading and queues a distinct replay generation of the same song', async () => {
  const { session, send, createStream, player, queue, state } = fixture(a, [b]);
  const pending = Promise.withResolvers<Readable>();
  createStream.mockReturnValueOnce(pending.promise);
  await session.recover();
  await Promise.all([send('pause'), send('replay')]);
  expect(player.pause).not.toHaveBeenCalled();
  expect(queue).toEqual([a, b]);
  pending.resolve(new PassThrough());
  await flush();
  expect(player.state.status).toBe('paused');
  await send('skip');
  expect(state.current).toBe(a);
  expect(createStream).toHaveBeenCalledTimes(2);
  expect(player.state.status).toBe('paused');
});

it('serializes rapid skips behind a startup read, cancels both attempts and destroys late audio', async () => {
  const { session, send, createStream, player, state, read } = fixture(a, [b, c]);
  const pending = Promise.withResolvers<Readable>();
  const readGate = Promise.withResolvers<Snapshot>();
  read.mockReturnValueOnce(readGate.promise);
  createStream.mockReturnValueOnce(pending.promise).mockReturnValueOnce(pending.promise);
  const all = Promise.all([session.recover(), send('skip'), send('skip')]);
  readGate.resolve({ ...state });
  await all;
  expect(state.current).toEqual(c);
  const late = new PassThrough();
  pending.resolve(late);
  await flush();
  expect(late.destroyed).toBe(true);
  expect(createStream.mock.calls.map(([, signal]) => signal.aborted)).toEqual([true, true, false]);
  expect(player.play).toHaveBeenCalledTimes(1);
});

it('stops immediately during download and ignores redelivery of an old stop after a new play', async () => {
  const { session, send, createStream, player, state } = fixture(a, [b]);
  const pending = Promise.withResolvers<Readable>();
  createStream.mockReturnValueOnce(pending.promise);
  await session.recover();
  await send('stop', undefined, 'stop-id');
  expect(session.stopped).toBe(true);
  expect(createStream.mock.calls[0][1].aborted).toBe(true);
  expect(state).toMatchObject({ current: null, queued: 0 });
  pending.reject(new Error('cancelled'));
  await send('play', [c]);
  expect(await send('stop', undefined, 'stop-id')).toBe('Already handled.');
  expect(session.stopped).toBe(false);
  expect(state.current).toBe(c);
  expect(player.play).toHaveBeenCalledTimes(1);
});

it('does not repeat a skip on duplicate delivery, even after another command', async () => {
  const { session, send, state, createStream } = fixture(a, [b, c]);
  await session.recover();
  const skip = () => send('skip', undefined, 'one');
  await skip();
  expect(await skip()).toBe('Already handled.');
  await send('pause');
  expect(await skip()).toBe('Already handled.');
  expect(state.current).toEqual(b);
  expect(createStream).toHaveBeenCalledTimes(2);
});

it('denies expired requests, handles empty controls, and distinguishes capacity rejection from storage failure', async () => {
  const { session, send, apply } = fixture();
  expect(await session.handle({ type: 'play', interactionId: 'late', expiresAt: Date.now() })).toMatch(/expired/);
  expect(await send('replay')).toMatch(/nothing to replay/);
  expect(apply).not.toHaveBeenCalled();
  expect(await send('skip')).toMatch(/Nothing/);
  expect(await send('pause')).toMatch(/Nothing/);
  apply.mockRejectedValueOnce(new Error('Invalid playlist batch or queue full'));
  expect(await send('play', [a])).toMatch(/Queue full/);
  apply.mockRejectedValueOnce(new Error('lease lost'));
  await expect(send('play', [a])).rejects.toThrow('lease lost');
});

it('applies backoff twice, then skips exhausted retries and known permanent failures', async () => {
  const { session, createStream, state, player } = fixture(a, [b, c]);
  createStream.mockRejectedValueOnce(new Error('timeout'))
    .mockRejectedValueOnce(new Error('timeout'))
    .mockRejectedValueOnce(new Error('timeout'))
    .mockRejectedValueOnce(Object.assign(new Error('403'), { retryable: false }));
  await session.recover();
  await jest.advanceTimersByTimeAsync(499);
  expect(createStream).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1000);
  expect(createStream).toHaveBeenCalledTimes(2);
  await jest.advanceTimersByTimeAsync(1);
  expect(createStream.mock.calls.map(([audio]) => audio.videoId)).toEqual(['A', 'A', 'A', 'B', 'C']);
  expect(state.current).toBe(c);
  expect(player.play).toHaveBeenCalledTimes(1);
});

it.each([false, true])('keeps the full 429 cooldown before the next download (skip=%s)', async skip => {
  const { session, send, createStream } = fixture(a, [b]);
  createStream.mockRejectedValueOnce(Object.assign(new Error('429'), { rateLimited: true }));
  await session.recover();
  await jest.advanceTimersByTimeAsync(1000);
  if(skip) await send('skip');
  await jest.advanceTimersByTimeAsync(58_999);
  expect(createStream).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(1);
  expect(createStream.mock.calls.map(([audio]) => audio.videoId)).toEqual(['A', 'B']);
});

it.each([false, true])('cancels a pending delay on stop (rateLimited=%s)', async rateLimited => {
  const { session, send, createStream } = fixture(a, [b]);
  createStream.mockRejectedValueOnce(Object.assign(new Error('failure'), { rateLimited }));
  await session.recover();
  await flush();
  await send('stop');
  expect(jest.getTimerCount()).toBe(0);
  await jest.advanceTimersByTimeAsync(60_000);
  expect(createStream).toHaveBeenCalledTimes(1);
});

it('destroys failed encoder input and advances exactly once', async () => {
  const { session, createStream, state } = fixture(a, [b]);
  const source = new PassThrough();
  createStream.mockResolvedValueOnce(source);
  jest.mocked(encodePlayback).mockImplementationOnce(() => { throw new Error('encoder failed'); });
  await session.recover();
  await flush();
  expect(source.destroyed).toBe(true);
  expect(state.current).toBe(b);
});

it('closes once on an asynchronous CAS conflict without rebasing the stale advance', async () => {
  const { session, player, state, onFatal, apply } = fixture(a, [b]);
  await session.recover();
  state.revision = 'new owner';
  player.transition('idle');
  await flush();
  expect(onFatal).toHaveBeenCalledTimes(1);
  expect(apply).toHaveBeenCalledTimes(1);
  expect(player.listenerCount('stateChange')).toBe(0);
  expect(player.listenerCount('error')).toBe(0);
  await expect(session.recover()).rejects.toThrow('closed');
});

it('ignores a late async transition after close and does not clear or restart playback', async () => {
  const { session, player, state, onFatal, apply, createStream } = fixture(a, [b]);
  const pending = Promise.withResolvers<Snapshot>();
  apply.mockReturnValueOnce(pending.promise);
  await session.recover();
  player.transition('idle');
  await flush();
  session.close();
  pending.resolve({ ...state, current: b, generation: 'new' });
  await flush();
  expect(onFatal).not.toHaveBeenCalled();
  expect(apply).toHaveBeenCalledTimes(1);
  expect(createStream).toHaveBeenCalledTimes(1);
});

it('constructs the default provider and closes an idle session without writing', async () => {
  const { options, apply, onIdle } = fixture();
  const session = new PlaybackSession({ ...options, provider: undefined });
  await session.recover();
  session.close();
  await jest.advanceTimersByTimeAsync(600_000);
  expect(onIdle).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
});

it('treats an unclaimed startup queue as current before the first skip', async () => {
  const { send, state, player } = fixture(null, [a, b]);
  await send('skip');
  await flush();
  expect(state.current).toEqual(b);
  expect(player.play).toHaveBeenCalledTimes(1);
});

it('does not start audio when a download resolves while stop waits for storage', async () => {
  const { session, send, createStream, player, apply, state } = fixture(a);
  const deferredStop = Promise.withResolvers<Snapshot>();
  const download = Promise.withResolvers<Readable>();
  createStream.mockReturnValueOnce(download.promise);
  await session.recover();
  apply.mockReturnValueOnce(deferredStop.promise);
  const stopping = send('stop', undefined, 'end');
  await flush();
  const source = new PassThrough();
  download.resolve(source);
  await flush();
  expect(player.play).not.toHaveBeenCalled();
  deferredStop.resolve({ ...state, status: 'applied', current: null, generation: '', revision: 'command:end' });
  await stopping;
  await flush();
  expect(source.destroyed).toBe(true);
  expect(player.play).not.toHaveBeenCalled();
});

it('destroys both source and encoded audio when Discord rejects the resource', async () => {
  const { session, createStream, player, state } = fixture(a, [b]);
  const source = new PassThrough();
  const encoded = new PassThrough();
  createStream.mockResolvedValueOnce(source);
  jest.mocked(encodePlayback).mockReturnValueOnce(encoded);
  player.play.mockImplementationOnce(() => { throw new Error('resource rejected'); });
  await session.recover();
  await flush();
  expect(source.destroyed).toBe(true);
  expect(encoded.destroyed).toBe(true);
  expect(state.current).toEqual(b);
});
