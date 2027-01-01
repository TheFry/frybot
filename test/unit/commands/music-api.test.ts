import { afterAll, beforeAll, beforeEach, expect, it, jest } from '@jest/globals';
import { request, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Client } from 'discord.js';
import { startMusicApi } from '../../../src/cmd_processor/music-api';
import { parseCommand, runMusicCommand } from '../../../src/cmd_processor/music-command';
import { search } from '../../../src/helpers/youtube';
import { sendCommand } from '../../../src/storage/CommandStream';

jest.mock('../../../src/helpers/redis', () => ({ redisClient: { eval: jest.fn() } }));
jest.mock('../../../src/helpers/youtube', () => ({ search: jest.fn() }));
jest.mock('../../../src/storage/CommandStream', () => ({ sendCommand: jest.fn() }));

const redis = require('../../../src/helpers/redis');
const evaluate = redis.redisClient.eval as jest.Mock<(...args: unknown[]) => Promise<unknown>>;
const guildId = '111';
const channelId = '222';
const speakerId = '333';
const requestId = '01920988-2C35-43e0-9d8a-68040adeab45';
const interactionId = 'api-' + requestId.toLowerCase();
const payload = { requestId, guildId, channelId, speakerId, type: 'skip' };
const token = 'x'.repeat(32);
const env = { G_ID: guildId, FRYBOT_API_PORT: '0', FRYBOT_API_TOKEN: token, FRYBOT_API_SPEAKER_IDS: '444, 333' };
const members = { fetch: jest.fn<(...args: unknown[]) => Promise<{ id: string; user: { bot: boolean } }>>() };
const voiceStates = { fetch: jest.fn<(...args: unknown[]) => Promise<{ id: string; channelId: string }>>() };
const guild = { available: true, members, voiceStates };
const client = { isReady: () => true, guilds: { cache: new Map([[guildId, guild]]) } } as unknown as Client;
let server: Server;
let port: number;

beforeAll(async () => {
  server = (await startMusicApi(client, env))!;
  const address = server.address() as AddressInfo;
  expect(address.address).toBe('127.0.0.1');
  port = address.port;
});
afterAll(() => { server?.close(); });
beforeEach(() => {
  jest.resetAllMocks();
  members.fetch.mockResolvedValue({ id: speakerId, user: { bot: false } });
  voiceStates.fetch.mockResolvedValue({ id: speakerId, channelId });
  jest.mocked(sendCommand).mockResolvedValue('Applied.');
  jest.mocked(search).mockResolvedValue([{ type: 'video', id: 'ABCDEFGHIJK', name: 'A &amp; B' }]);
});

function post(body: unknown, options: {
  method?: string; path?: string; auth?: string | string[]; mime?: string;
} = {}) {
  return new Promise<{ status: number; message: string }>((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, method: options.method ?? 'POST', path: options.path ?? '/v1/commands',
      headers: { Authorization: options.auth ?? 'Bearer ' + token, 'Content-Type': options.mime ?? 'application/json' },
    }, res => {
      let data = '';
      res.setEncoding('utf8').on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode!, ...JSON.parse(data) }));
    });
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

it('is off unless opted in and rejects invalid settings without disclosing them', async () => {
  expect(await startMusicApi(client, {})).toBeUndefined();
  for(const invalid of [{ FRYBOT_API_TOKEN: undefined }, { FRYBOT_API_TOKEN: 'x'.repeat(31) },
    { FRYBOT_API_PORT: '65536' }, { FRYBOT_API_PORT: '-1' }, { G_ID: 'invalid' },
    { FRYBOT_API_SPEAKER_IDS: undefined }, { FRYBOT_API_SPEAKER_IDS: '333,' }]) {
    await expect(startMusicApi(client, { ...env, ...invalid })).rejects.toThrow('Invalid FryBot music API configuration');
  }
});

it('rejects wrong routes, credentials, duplicate authorization and unbounded or malformed input', async () => {
  expect((await post(payload, { path: '/v1/commands?token=x' })).status).toBe(404);
  expect((await post(payload, { method: 'PUT' })).status).toBe(404);
  for(const auth of [[], ['Bearer ' + token, 'Bearer wrong'], 'Bearer wrong', 'Bearer ' + 'y'.repeat(32)]) {
    expect((await post(payload, { auth })).status).toBe(401);
  }
  expect((await post(payload, { mime: 'text/plain' })).status).toBe(415);
  expect((await post('🎵'.repeat(1025))).status).toBe(413);
  for(const value of ['{', null, [], { ...payload, requestId: 'bad' }, { ...payload, guildId: '0' },
    { ...payload, channelId: '18446744073709551616' }, { ...payload, speakerId: 333 },
    { ...payload, type: 'clip' }, { ...payload, query: 'extra' }, { ...payload, url: 'extra' },
    ...[undefined, 123, '  ', 'a\nb', 'a'.repeat(201)].map(query => ({ ...payload, type: 'play', query }))]) {
    expect((await post(value)).status).toBe(400);
  }
  expect(members.fetch).not.toHaveBeenCalled();
  expect(sendCommand).not.toHaveBeenCalled();
});

it('requires the configured guild, an allowed non-bot, and fresh matching Discord voice state', async () => {
  expect((await post({ ...payload, guildId: '112' })).status).toBe(403);
  expect((await post({ ...payload, speakerId: '112' })).status).toBe(403);
  expect(members.fetch).not.toHaveBeenCalled();
  guild.available = false;
  expect((await post(payload)).status).toBe(403);
  guild.available = true;
  members.fetch.mockResolvedValueOnce({ id: speakerId, user: { bot: true } });
  expect((await post(payload)).status).toBe(403);
  voiceStates.fetch.mockRejectedValueOnce(new Error('sensitive'));
  expect(await post(payload)).toEqual({ status: 403, message: 'I could not verify your voice channel.' });
  expect((await post({ ...payload, channelId: '113', type: 'play', query: 'song' })).status).toBe(403);
  expect(members.fetch).toHaveBeenCalledWith({ user: speakerId, force: true, cache: false });
  expect(voiceStates.fetch).toHaveBeenCalledWith(speakerId, { force: true, cache: false });
  expect(search).not.toHaveBeenCalled();
  expect(sendCommand).not.toHaveBeenCalled();
});

it.each(['pause', 'unpause', 'stop', 'skip', 'replay'])('routes %s retries with a stable, namespaced receipt', async type => {
  for(const id of [requestId, requestId.toLowerCase()]) {
    expect(await post({ ...payload, type, requestId: id })).toEqual({ status: 200, message: 'Applied.' });
  }
  for(const [, command] of jest.mocked(sendCommand).mock.calls) {
    expect(command).toEqual({ type, guildId, channelId, interactionId });
  }
  expect(sendCommand).toHaveBeenCalledTimes(2);
});

it.each(['play', 'next'] as const)('queues only the first video for %s after a second channel check', async type => {
  const play = { ...payload, type, query: '  a song  ' };
  voiceStates.fetch.mockResolvedValueOnce({ id: speakerId, channelId })
    .mockResolvedValueOnce({ id: speakerId, channelId: '999' });
  expect((await post(play)).status).toBe(403);
  expect(sendCommand).not.toHaveBeenCalled();
  expect((await post(play)).status).toBe(200);
  expect(search).toHaveBeenCalledWith('a song', 1, 'video', process.env.YT_TOKEN!, true);
  expect(sendCommand).toHaveBeenCalledWith(redis.redisClient, {
    type, guildId, channelId, interactionId,
    tracks: [{ id: interactionId + ':0', title: 'A & B', audio: { type: 'youtube', videoId: 'ABCDEFGHIJK' } }],
  });
});

it('does not submit a late command after the caller has disconnected', async () => {
  await expect(runMusicCommand(client, parseCommand(payload)!, AbortSignal.abort())).rejects.toThrow();
  expect(sendCommand).not.toHaveBeenCalled();
});

it('bounds and cleans search output without queueing or leaking provider errors', async () => {
  const body = { ...payload, type: 'search', query: 'music' };
  jest.mocked(search).mockResolvedValueOnce([
    { type: 'video', id: '12345678901', name: '@everyone\n🎵 https://foo.invalid/?signature=secret' },
    { type: 'video', id: '12345678902', name: '<>' },
  ]).mockResolvedValueOnce([{ type: 'video', id: 'invalid_id', name: 'no' }])
    .mockRejectedValueOnce(new Error('sensitive'));
  expect(await post(body)).toEqual({ status: 200, message: 'Top results: everyone 🎵 link; Untitled' });
  expect(search).toHaveBeenCalledWith('music', 3, 'video', process.env.YT_TOKEN!, true);
  expect((await post(body)).status).toBe(404);
  expect(await post(body)).toEqual({ status: 503, message: 'Unable to confirm the request. Check playback.' });
  expect(sendCommand).not.toHaveBeenCalled();
});

it('reads current and next titles in playback order, without exposing internal track IDs', async () => {
  const track = (title: string) => JSON.stringify({ title, id: 'private' });
  evaluate.mockResolvedValueOnce(['', 0, 0, []]).mockResolvedValueOnce(['', 0, 0, []])
    .mockResolvedValueOnce([track('A'), 1, 4, []]).mockResolvedValueOnce([track('B'), 0, 4, []])
    .mockResolvedValueOnce([track('A'), 0, 4, [track('D'), track('C'), track('B')]]);
  const current = { ...payload, type: 'current' };
  const queue = { ...payload, type: 'queue' };
  expect((await post(current)).message).toBe('Nothing is playing.');
  expect((await post(queue)).message).toBe('The queue is empty.');
  expect((await post(current)).message).toBe('Paused: A');
  expect((await post(current)).message).toBe('Playing: B');
  expect((await post(queue)).message).toBe('4 queued. Up next: B; C; D');
  expect(evaluate).toHaveBeenCalledWith(expect.stringContaining('LRANGE'), 2,
    'playback:{222}:state', 'playback:{222}:queue', guildId);
  redis.redisClient = null;
  try { expect((await post(current)).status).toBe(503); }
  finally { redis.redisClient = { eval: evaluate }; }
  expect(sendCommand).not.toHaveBeenCalled();
});

it('distinguishes actual YouTube quota errors from successful empty results', async () => {
  const youtube = jest.requireActual<typeof import('../../../src/helpers/youtube')>('../../../src/helpers/youtube');
  const mockFetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected fetch'));
  try {
    for(const type of ['search', 'play', 'next']) {
      jest.mocked(search).mockImplementationOnce(youtube.search);
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
      expect((await post({ ...payload, type, query: 'test' })).status).toBe(503);
    }
    jest.mocked(search).mockImplementationOnce(youtube.search);
    mockFetch.mockResolvedValueOnce(Response.json({ items: [] }));
    expect((await post({ ...payload, type: 'search', query: 'test' })).status).toBe(404);
    expect(sendCommand).not.toHaveBeenCalled();
  } finally {
    mockFetch.mockRestore();
    jest.mocked(search).mockReset();
  }
});
