import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import type Redis from 'ioredis';
import { consumeCommands, sendCommand, VoiceCommand } from '../../../src/storage/CommandStream';
import { PlaylistRepository } from '../../../src/storage/PlaylistRepository';
import { cleanupCommands, commandClient } from '../../__fixtures__/command-client';

const stream = 'commands:{0}';
const cmd: VoiceCommand = { type: 'skip', guildId: 'guild', channelId: 'channel', interactionId: 'request' };
let client: Redis;
let controller: AbortController;
let worker: Promise<void> | undefined;
beforeEach(() => {
  process.env.VOICE_PARTITIONS = '1';
  client = commandClient();
  controller = new AbortController();
  worker = undefined;
});
afterEach(async () => {
  controller.abort();
  await worker;
  await cleanupCommands(client, stream + ':request', stream + ':second',
    'playback:{channel}:state', 'playback:{channel}:queue');
});

it('reclaims applied but unacknowledged work before new work, without advancing twice', async () => {
  const repo = new PlaylistRepository(client, 'channel', 'guild');
  const tracks = ['A', 'B', 'C'].map(id => ({ id, title: id, audio: { type: 'youtube' as const, videoId: id } }));
  await repo.apply('seed', 'initial', { action: 'append', tracks });
  const first = sendCommand(client, cmd);
  const duplicate = sendCommand(client, cmd);
  const second = sendCommand(client, { ...cmd, interactionId: 'second' });
  const apply = async (command: VoiceCommand) =>
    repo.apply(command.interactionId, (await repo.read()).revision, { action: 'advance' });
  await expect(consumeCommands(client, 0, async command => {
    expect((await apply(command)).current).toEqual(tracks[0]);
    throw new Error('crash');
  }, controller.signal)).rejects.toThrow('crash');
  expect((await client.xpending(stream, 'voice'))[0]).toBe(1);
  expect(await client.xlen(stream)).toBe(2);
  const order: string[] = [];
  worker = consumeCommands(client, 0, async command => {
    order.push(command.interactionId);
    const state = await repo.apply(command.interactionId,
      command.interactionId === 'request' ? 'seed' : 'request', { action: 'advance' });
    return state.status + ':' + state.current?.title;
  }, controller.signal);
  expect(await Promise.all([first, duplicate, second])).toEqual(['duplicate:A', 'duplicate:A', 'applied:B']);
  expect(await sendCommand(client, cmd)).toBe('duplicate:A');
  expect(order).toEqual(['request', 'second']);
  expect((await client.xpending(stream, 'voice'))[0]).toBe(0);
  expect(await client.xlen(stream)).toBe(0);
  expect(await client.ttl(stream + ':request')).toBeGreaterThan(0);
});

it('expires before applying and removes poison entries without wedging the partition', async () => {
  for(const json of ['{', 'null', JSON.stringify(cmd),
    JSON.stringify({ ...cmd, expiresAt: 1, type: 'unknown' }),
    JSON.stringify({ ...cmd, expiresAt: 1, type: 'play', tracks: [{}] })]) {
    await client.xadd(stream, '*', 'command', json);
  }
  await client.xadd(stream, '*', 'unexpected', 'value');
  const id = await client.xadd(stream, '*', 'command', JSON.stringify({ ...cmd, expiresAt: Date.now() - 1 }));
  await client.set(stream + ':request', id!);
  const handle = jest.fn(async () => 'ok');
  worker = consumeCommands(client, 0, handle, controller.signal);
  expect(await sendCommand(client, cmd)).toMatch(/expired/);
  expect(handle).not.toHaveBeenCalled();
  expect(await sendCommand(client, { ...cmd, interactionId: 'second' })).toBe('ok');
  expect(handle).toHaveBeenCalledTimes(1);
  expect(await client.xlen(stream)).toBe(0);
});

it('rejects overload without trimming existing commands', async () => {
  const batch = client.pipeline();
  for(let i = 0; i < 256; i++) batch.xadd(stream, '*', 'command', String(i));
  await batch.exec();
  expect(await sendCommand(client, cmd)).toMatch(/full/);
  expect(await client.xlen(stream)).toBe(256);
  expect((await client.xrange(stream, '-', '+', 'COUNT', 1))[0][1]).toEqual(['command', '0']);
});

it('isolates guilds on two partitions and does not dispatch a misrouted command', async () => {
  process.env.VOICE_PARTITIONS = '2';
  const handle = jest.fn(async (command: VoiceCommand) => 'handled:' + command.guildId);
  // Single-letter test guilds hash to different partitions (A = 65, B = 66).
  const otherStream = 'commands:{1}';
  const misplaced = { ...cmd, guildId: 'B', interactionId: 'misrouted', expiresAt: Date.now() + 5000 };
  const id = await client.xadd(otherStream, '*', 'command', JSON.stringify(misplaced));
  await client.set(otherStream + ':misrouted', id!);
  worker = consumeCommands(client, 1, handle, controller.signal);
  try {
    expect(await sendCommand(client, { ...cmd, guildId: 'A' })).toBe('handled:A');
    expect(handle).toHaveBeenCalledTimes(1);
    expect(await client.xlen(otherStream)).toBe(0);
    expect(await client.exists(stream)).toBe(0);
  } finally {
    controller.abort();
    await worker;
    await client.del(otherStream, otherStream + ':misrouted', otherStream + ':request');
  }
});

it('does not invite a second skip when an applied command expires before ACK', async () => {
  const id = await client.xadd(stream, '*', 'command', JSON.stringify({ ...cmd, expiresAt: 1 }));
  await client.set(stream + ':request', id!);
  await client.eval("return redis.call('XGROUP','CREATE',KEYS[1],'voice','0')", 1, stream);
  await client.xreadgroup('GROUP', 'voice', 'previous', 'STREAMS', stream, '>');
  const handle = jest.fn(async () => 'skipped');
  worker = consumeCommands(client, 0, handle, controller.signal);
  expect(await sendCommand(client, cmd)).toMatch(/without confirmation/);
  expect(handle).not.toHaveBeenCalled();
});

it('transports 1,000 long Unicode titles once and frees the stream byte budget', async () => {
  const tracks = Array.from({ length: 1000 }, (_, i) => ({
    id: '1234567890123456789:' + i, title: '🎵'.repeat(100),
    audio: { type: 'youtube' as const, videoId: '12345678901' },
  }));
  const handle = jest.fn(async (command: VoiceCommand) => {
    expect(command.tracks).toEqual(tracks);
    return 'accepted';
  });
  worker = consumeCommands(client, 0, handle, controller.signal);
  const play = { ...cmd, type: 'play' as const, tracks };
  expect(await Promise.all([sendCommand(client, play), sendCommand(client, play)])).toEqual(['accepted', 'accepted']);
  expect(handle).toHaveBeenCalledTimes(1);
  expect(await client.exists(stream + ':budget:bytes')).toBe(0);
});

it('enforces the partition payload budget before the entry cap without losing queued work', async () => {
  const budget = stream + ':budget:bytes';
  const batch = client.pipeline();
  for(let n = 1; n <= 32; n++) {
    batch.xadd(stream, n + '-0', 'command', 'x'.repeat(524288));
    batch.hset(budget, n + '-0', '524288');
  }
  await batch.exec();
  try {
    expect(await sendCommand(client, cmd)).toMatch(/full/);
    expect(await client.xlen(stream)).toBe(32);
    expect(await client.exists(stream + ':request')).toBe(0);
  } finally {
    await client.del(budget);
  }
});
