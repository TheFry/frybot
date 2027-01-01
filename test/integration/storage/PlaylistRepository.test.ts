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
  return { id, repo: new PlaylistRepository(client, id, 'guild') };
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

it('previews three upcoming songs in playback order without modifying state or crossing guilds', async () => {
  const { id, repo } = session();
  expect(await repo.preview()).toEqual({ current: null, paused: false, queued: 0, upcoming: [] });
  await repo.apply('seed', 'initial', { action: 'append', tracks: [...tracks, ...tracks] });
  await repo.apply('start', 'seed', { action: 'advance' });
  await repo.apply('next', 'start', { action: 'next', tracks: [tracks[0]] });
  const paused = await repo.apply('pause', 'next', { action: 'pause' });
  expect(await repo.preview()).toEqual({ current: tracks[0], paused: true, queued: 6, upcoming: tracks });
  await expect(new PlaylistRepository(client, id, 'other').preview()).rejects.toThrow('Playlist guild mismatch');
  expect(await repo.read()).toEqual({ ...paused, status: 'read' });
});

it('applies a batch once, preserves next ordering and rejects oversized batches atomically', async () => {
  const { repo } = session();
  const batch = { action: 'append', tracks: [tracks[2]] } as const;
  await repo.apply('a', 'initial', batch);
  expect(await repo.apply('a', 'initial', batch)).toMatchObject({ status: 'duplicate', queued: 1 });
  await expect(repo.apply('big', 'a', { action: 'append', tracks: Array(1001).fill(tracks[0]) }))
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
    status: 'duplicate', revision: 'new', queued: 1, current: null, paused: false, generation: ''
  });
});

it('recovers a committed advance after a dropped reply without removing B', async () => {
  const { id, repo } = session();
  const observer = client.duplicate();
  const replacement = new PlaylistRepository(observer, id, 'guild');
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

it('discovers queued and current tracks but not drained or stopped sessions, and persists pause', async () => {
  const { repo, id } = session();
  const active = async () => (await PlaylistRepository.active(client)).filter(item => item.channelId === id);
  const expected = [{ channelId: id, guildId: 'guild' }];
  await repo.apply('add', 'initial', { action: 'append', tracks: [tracks[0], tracks[0]] });
  expect(await active()).toEqual(expected);
  await repo.apply('start', 'add', { action: 'advance' });
  await repo.apply('pause', 'start', { action: 'pause' });
  expect(await repo.read()).toMatchObject({ paused: true, generation: 'start', current: tracks[0] });
  await repo.apply('resume', 'pause', { action: 'unpause' });
  expect(await repo.apply('another', 'resume', { action: 'advance' }))
    .toMatchObject({ paused: false, generation: 'another', current: tracks[0], queued: 0 });
  expect(await active()).toEqual(expected);
  await repo.apply('end', 'another', { action: 'advance' });
  expect(await active()).toEqual([]);
  await repo.apply('again', 'end', { action: 'append', tracks: [tracks[0]] });
  await repo.apply('stop', 'again', { action: 'stop' });
  expect(await active()).toEqual([]);
});

it('checks the lease atomically before mutation, including redelivery after ownership changes', async () => {
  const { id } = session();
  const key = 'lease:' + id;
  const repo = new PlaylistRepository(client, id, 'guild', { key, token: 'owner' });
  const change = { action: 'append', tracks } as const;
  try {
    await expect(repo.apply('append', 'initial', change)).rejects.toThrow('Playback lease lost');
    await client.set(key, 'owner');
    expect(await repo.apply('append', 'initial', change)).toMatchObject({ status: 'applied', queued: 3 });
    await client.set(key, 'other');
    await expect(repo.apply('append', 'initial', change)).rejects.toThrow('Playback lease lost');
    await expect(repo.apply('stop', 'append', { action: 'stop' })).rejects.toThrow('Playback lease lost');
    expect(await repo.read()).toMatchObject({ revision: 'append', queued: 3 });
  } finally {
    await client.del(key);
  }
});

it('atomically inserts 1,000 next, preserves order and rejects overflow at 5,000 pending', async () => {
  const { repo, id } = session();
  const batch = Array.from({ length: 1000 }, (_, index) => ({ ...tracks[0], id: String(index), title: '🎵'.repeat(100) }));
  let revision = 'initial';
  for(let i = 1; i <= 5; i++) {
    const change = { action: i === 5 ? 'next' : 'append', tracks: i === 5 ? batch : Array(1000).fill(tracks[0]) } as const;
    const result = await repo.apply(String(i), revision, change);
    expect(result.queued).toBe(i * 1000);
    revision = result.revision;
  }
  await expect(repo.apply('overflow', revision, { action: 'append', tracks })).rejects.toThrow('queue full');
  expect(await repo.read()).toMatchObject({ revision, queued: 5000 });
  const top = await client.lrange('playback:{' + id + '}:queue', -1000, -1);
  expect(top.reverse().map(value => JSON.parse(value))).toEqual(batch);
});
