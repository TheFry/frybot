import { expect, it, jest } from '@jest/globals';
import type Redis from 'ioredis';
import { PlaylistRepository } from '../../../src/storage/PlaylistRepository';

const track = { id: '1', title: 'Song', audio: { type: 'youtube', videoId: 'abc' } } as const;

it('serializes a whole batch in one call and decodes the persisted current item', async () => {
  const run = jest.fn<(...args: unknown[]) => Promise<unknown>>()
    .mockResolvedValueOnce(['read', 'initial', '', 0])
    .mockResolvedValueOnce(['applied', 'a', '', 1])
    .mockResolvedValueOnce(['applied', 'b', JSON.stringify(track), 0]);
  const repo = new PlaylistRepository({ eval: run } as unknown as Redis, '42');
  expect(await repo.read()).toEqual({ status: 'read', revision: 'initial', current: null, queued: 0 });
  await repo.apply('a', 'initial', { action: 'append', tracks: [track] });
  expect(run).toHaveBeenNthCalledWith(2, expect.any(String), 3, 'playback:{42}:state',
    'playback:{42}:queue', 'playback:{42}:op:a', 'append', 'initial', 'a', JSON.stringify(track));
  expect(await repo.apply('b', 'a', { action: 'advance' })).toEqual({
    status: 'applied', revision: 'b', current: track, queued: 0
  });
  for(const id of ['', 'initial', 'b']) {
    expect(() => repo.apply(id, 'b', { action: 'stop' })).toThrow('Invalid operation ID');
  }
  expect(run).toHaveBeenCalledTimes(3);
});
