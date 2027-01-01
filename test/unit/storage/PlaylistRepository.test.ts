import { expect, it, jest } from '@jest/globals';
import type Redis from 'ioredis';
import { PlaylistRepository } from '../../../src/storage/PlaylistRepository';

const track = { id: '1', title: 'Song', audio: { type: 'youtube', videoId: 'abc' } } as const;

it('serializes a whole batch in one call and decodes the persisted current item', async () => {
  const run = jest.fn<(...args: unknown[]) => Promise<unknown>>()
    .mockResolvedValueOnce(['read', 'initial', '', 0, 0, ''])
    .mockResolvedValueOnce(['applied', 'a', '', 1, 0, ''])
    .mockResolvedValueOnce(['applied', 'b', JSON.stringify(track), 0, 1, 'b']);
  const repo = new PlaylistRepository({ eval: run } as unknown as Redis, '42', 'guild');
  expect(await repo.read()).toEqual({
    status: 'read', revision: 'initial', current: null, queued: 0, paused: false, generation: ''
  });
  await repo.apply('a', 'initial', { action: 'append', tracks: [track] });
  expect(run).toHaveBeenNthCalledWith(2, expect.any(String), 3, 'playback:{42}:state',
    'playback:{42}:queue', 'playback:{42}:op:a', 'append', 'initial', 'a', 'guild', '', 1000, 5000, JSON.stringify(track));
  expect(await repo.apply('b', 'a', { action: 'advance' })).toEqual({
    status: 'applied', revision: 'b', current: track, queued: 0, paused: true, generation: 'b'
  });
  for(const id of ['', 'initial', 'b']) {
    expect(() => repo.apply(id, 'b', { action: 'stop' })).toThrow('Invalid operation ID');
  }
  expect(run).toHaveBeenCalledTimes(3);
});

it('scans every cursor, deduplicates repeats, and ignores empty state keys', async () => {
  const a = 'playback:{a}:state';
  const scan = jest.fn<(...args: unknown[]) => Promise<unknown>>()
    .mockResolvedValueOnce(['123', [a, 'playback:{b}:state']])
    .mockResolvedValueOnce(['0', [a]]);
  const client = { options: {}, scan, hget: (key: string) => key === a ? '42' : null };
  expect(await PlaylistRepository.active(client as unknown as Redis)).toEqual([{ guildId: '42', channelId: 'a' }]);
  expect(scan).toHaveBeenLastCalledWith('123', 'MATCH', 'playback:{*}:state', 'COUNT', 100);
});

it('passes the lease key as an actual script key, not an unprefixed argument', async () => {
  const run = jest.fn<(...args: unknown[]) => Promise<unknown>>()
    .mockResolvedValueOnce(['applied', 'a', '', 0, 0, '']);
  const repo = new PlaylistRepository({ eval: run } as unknown as Redis, '42', 'guild', { key: 'owner', token: 'abc' });
  await repo.apply('a', 'initial', { action: 'stop' });
  expect(run).toHaveBeenCalledWith(expect.any(String), 4, 'playback:{42}:state',
    'playback:{42}:queue', 'playback:{42}:op:a', 'owner', 'stop', 'initial', 'a', 'guild', 'abc', 1000, 5000);
});
