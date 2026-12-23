import { readControls } from '../../../src/helpers/controls';
import { addSong, getSong } from '../../../src/helpers/playlist';
import { afterAll, afterEach, beforeAll, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type Redis from 'ioredis';
import { newClient } from '../../../src/helpers/redis';

const script = readFileSync('./redis_scripts/submitControl.lua', 'utf8');
const enqueue = readFileSync('./redis_scripts/enqueue.lua', 'utf8');
const channel = randomUUID();
const queue = 'discord:channel:' + channel + ':queue';
const inbox = 'discord:channel:' + channel + ':controls';
const watched = channel + ':watched', free = channel + ':free', owner = channel + ':owner';
let client: Redis;
beforeAll(async () => { client = await newClient(); });
afterEach(async () => {
  await client.del(queue, inbox, watched, free, owner, queue + '-entry:replay', queue + ':replays');
});
afterAll(() => client.disconnect());
function request(type: string, expires = Date.now() + 10000) {
  const interactionId = randomUUID();
  const raw = JSON.stringify({ channelId: channel, type, interactionId, expires });
  const submit = () => client.eval(script, 4, watched, free, queue, inbox, channel, type, raw, 10);
  return { submit, interactionId };
}

it('does not clear new music when Redis retries a stop after losing its reply', async () => {
  await client.lpush(queue, 'old');
  const stop = request('stop');
  expect(await stop.submit()).toBe('cleared');
  await client.lpush(queue, 'new');
  expect(await stop.submit()).toBe('cleared');
  expect(await client.lrange(queue, 0, -1)).toEqual(['new']);
});

it('rejects expired stop before touching songs or wakeups', async () => {
  await client.lpush(queue, 'new');
  await client.lpush(free, channel);
  await request('stop', 1).submit();
  expect(await client.llen(queue)).toBe(1);
  expect(await client.llen(free)).toBe(1);
});

it('queues one skip per interaction even on retransmission', async () => {
  await client.lpush(queue, 'old');
  const skip = request('skip');
  await skip.submit();
  await skip.submit();
  expect(await client.llen(inbox)).toBe(1);
});

it('invalidates a replay already read by the player when stop wins the write race', async () => {
  await client.sadd(watched, channel);
  const replay = request('replay');
  await replay.submit();
  await client.rpop(inbox);
  await request('stop').submit();
  await client.eval(enqueue, 2, queue, queue + '-entry:replay', 'replay', '{}', 'true', replay.interactionId);
  expect(await client.exists(queue, queue + '-entry:replay')).toBe(0);
});

it('keeps a new pause for the next worker while the previous worker releases', async () => {
  await client.sadd(watched, channel);
  await client.set(owner, 'A');
  await client.lpush(queue, 'new');
  await request('pause').submit();
  await client.channelReservation(watched, free, owner, queue, inbox, channel, 'A', 'release');
  expect(await client.llen(inbox)).toBe(1);
  expect(await client.rpop(free)).toBe(channel);
});

it('allows a current replay exactly once through the production enqueue path', async () => {
  await client.sadd(watched, channel);
  const replay = request('replay');
  await replay.submit();
  const song = { youtubeVideoId: 'sample', youtubeVideoTitle: 'title', interactionId: 'original' };
  expect(await addSong(channel, [song], true, replay.interactionId)).toEqual([]);
  expect(await addSong(channel, [song], true, replay.interactionId)).toHaveLength(1);
  expect(await getSong(channel, -1)).toEqual(song);
  expect(await client.llen(queue)).toBe(0);
});

it('remembers a claim after losing the result without consuming the next control', async () => {
  const claim = readFileSync('./redis_scripts/claimControl.lua', 'utf8');
  await client.lpush(queue, 'old');
  const skip = request('skip');
  await skip.submit();
  await request('pause').submit();
  const raw = (await client.lindex(inbox, -1))!;
  const take = (id: string) => client.eval(claim, 2, inbox, inbox + ':winner:' + skip.interactionId,
    raw, id, JSON.parse(raw).expires);
  expect(await take('A')).toBe(1);
  expect(await take('A')).toBe(1);
  expect(await take('B')).toBe(0);
  expect(JSON.parse((await client.rpop(inbox))!).type).toBe('pause');
});

it('leaves a peeked command for the next reader when shutdown wins', async () => {
  await client.lpush(queue, 'new');
  await request('pause').submit();
  const first = new AbortController();
  await readControls(channel, first.signal, () => first.abort());
  expect(await client.llen(inbox)).toBe(1);
  const next = new AbortController();
  await readControls(channel, next.signal, async (event, claim) => {
    expect(event.type).toBe('pause');
    expect(await claim!()).toBe(true);
    next.abort();
  });
  expect(await client.llen(inbox)).toBe(0);
});
