import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it } from '@jest/globals';
import type Redis from 'ioredis';
import { newClient } from '../../../src/helpers/redis';
import { PlaylistRepository, Track } from '../../../src/storage/PlaylistRepository';

let client: Redis;
const channels: string[] = [];
function session() {
  const id = randomUUID();
  channels.push(id);
  return { id, repo: new PlaylistRepository(client, id) };
}
const tracks: Track[] = ['A', 'B', 'C'].map(id => ({ id, title: id, audio: { type: 'youtube', videoId: id } }));
beforeAll(async () => { client = await newClient(); });
afterAll(async () => {
  for(const id of channels) {
    const base = 'playback:{' + id + '}';
    await client.del(base + ':queue', base + ':state');
  }
  client.disconnect();
});

it('applies a batch once, preserves next ordering and rejects oversized batches atomically', async () => {
  const { repo } = session();
  const batch = { action: 'append', tracks: [tracks[2]] } as const;
  await repo.apply('a', 'initial', batch);
  expect(await repo.apply('a', 'initial', batch)).toMatchObject({ status: 'duplicate', queued: 1 });
  await expect(repo.apply('big', 'a', { action: 'append', tracks: Array(101).fill(tracks[0]) }))
    .rejects.toThrow('Invalid playlist batch');
  expect(await repo.apply('b', 'a', { action: 'next', tracks: tracks.slice(0, 2) })).toMatchObject({ queued: 3 });
  let revision = 'b';
  for(const track of tracks) {
    const next = await repo.apply(track.id, revision, { action: 'advance' });
    expect(next.current).toEqual(track);
    revision = next.revision;
  }
  expect(await repo.apply('end', revision, { action: 'advance' })).toMatchObject({ current: null, queued: 0 });
});

it('fences an old callback and duplicate stop after new work arrives', async () => {
  const { repo } = session();
  await repo.apply('a', 'initial', { action: 'append', tracks });
  await repo.apply('b', 'a', { action: 'advance' });
  await repo.apply('stop', 'b', { action: 'stop' });
  await repo.apply('new', 'stop', { action: 'append', tracks: [tracks[2]] });
  expect((await repo.apply('idle', 'b', { action: 'advance' })).status).toBe('conflict');
  expect(await repo.apply('stop', 'b', { action: 'stop' })).toEqual({
    status: 'duplicate', revision: 'new', queued: 1, current: null
  });
});

it('recovers a committed advance after a dropped reply without removing B', async () => {
  const { id, repo } = session();
  const observer = client.duplicate();
  const replacement = new PlaylistRepository(observer, id);
  try {
    await repo.apply('enqueue', 'initial', { action: 'append', tracks });
    await observer.ping();
    const socket = client['connector'].stream!;
    socket.pause();
    const pending = repo.apply('take', 'enqueue', { action: 'advance' });
    try {
      for(let i = 0; i < 100 && (await replacement.read()).revision !== 'take'; i++) await delay(5);
      expect(await replacement.read()).toMatchObject({ revision: 'take', current: tracks[0], queued: 2 });
    } finally {
      socket.destroy();
    }
    expect(await pending).toMatchObject({ status: 'duplicate', current: tracks[0], queued: 2 });
    expect(await replacement.apply('take2', 'take', { action: 'advance' }))
      .toMatchObject({ current: tracks[1], queued: 1 });
  } finally {
    observer.disconnect();
  }
});
