import { describe, expect, it, jest, beforeEach } from '@jest/globals';
import { ChatInputCommandInteraction } from 'discord.js';
import { createMockInteraction } from '../../__mocks__/discord-interaction';

const mockEval = jest.fn();
const mockBrpop = jest.fn();
const mockRpop = jest.fn();
const mockDisconnect = jest.fn();
jest.mock('../../../src/helpers/redis', () => ({
  redisClient: {
    eval: mockEval,
    lrem: jest.fn(),
    duplicate: () => ({ brpop: mockBrpop, blmove: mockBrpop, lindex: mockRpop, disconnect: mockDisconnect }),
  },
}));
const { readControls } = require('../../../src/helpers/controls') as typeof import('../../../src/helpers/controls');

type Command = {
  execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
  data: { name: string };
};

function command(name: string) {
  return require(`../../../src/cmd_processor/commands/${name}`) as Command;
}

beforeEach(() => {
  jest.resetAllMocks();
  mockEval.mockResolvedValue('queued' as never);
  mockBrpop.mockResolvedValue(['ack', 'accepted'] as never);
});

describe.each(['pause', 'unpause', 'skip', 'stop', 'replay'])('/%s', type => {
  it('sends a channel-scoped request, reporting success only after a matching receipt', async () => {
    const interaction = createMockInteraction({ channelId: '12345' });
    const ack = Promise.withResolvers<string[]>();
    mockBrpop.mockReturnValueOnce(ack.promise);
    const execution = command(type).execute(interaction);
    await new Promise(resolve => setImmediate(resolve));
    expect(interaction.reply).toHaveBeenCalledWith(`Requesting /${type}…`);
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(mockEval).toHaveBeenCalledWith(expect.stringContaining('SISMEMBER'), 4,
      'frybot:reserved-channels', 'frybot:free-channels', 'discord:channel:12345:queue',
      'discord:channel:12345:controls', '12345', type, expect.any(String), 10);
    expect(JSON.parse(mockEval.mock.calls[0][8] as string)).toEqual({
      type, channelId: '12345', interactionId: interaction.id, expires: expect.any(Number),
    });
    expect(mockBrpop).toHaveBeenCalledWith(`discord:control-ack:${interaction.id}`, 10);
    ack.resolve(['ack', 'accepted']);
    await execution;
    expect(interaction.editReply).toHaveBeenCalledWith(`Player accepted /${type}.`);
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
  });

  it('rejects users outside a voice channel before dispatch', async () => {
    const interaction = createMockInteraction({ channelId: null });
    await command(type).execute(interaction);
    expect(interaction.reply).toHaveBeenCalledWith('You need to be in a voice channel to run this command');
    expect(mockEval).not.toHaveBeenCalled();
  });

  it('registers the production command name outside DEBUG', () => {
    const debug = process.env['DEBUG'];
    delete process.env['DEBUG'];
    try {
      jest.isolateModules(() => expect(command(type).data.name).toBe(type));
    } finally {
      if(debug !== undefined) process.env['DEBUG'] = debug;
    }
  });
});

it.each([
  ['expired', 'Control expired before delivery. Please try again.'],
  ['absent', 'Nothing is playing or queued in this channel.'],
  ['cleared', 'Cleared the queue before playback started.'],
  ['unexpected', 'Could not confirm /stop. Please check playback.'],
])('handles Redis response %s without waiting for a player', async (status, result) => {
  mockEval.mockResolvedValueOnce(status as never);
  const interaction = createMockInteraction();
  await command('stop').execute(interaction);
  expect(interaction.editReply).toHaveBeenCalledWith(result);
  expect(mockBrpop).not.toHaveBeenCalled();
});

it.each([
  [null, 'No confirmation from the player for /pause.'],
  [['ack', 'rejected'], 'The player could not apply /pause.'],
  [new Error('lost connection'), 'Could not confirm /pause. Please check playback.'],
])('does not claim success after %s', async (response, result) => {
  if(response instanceof Error) mockBrpop.mockRejectedValueOnce(response as never);
  else mockBrpop.mockResolvedValueOnce(response as never);
  const interaction = createMockInteraction();
  await command('pause').execute(interaction);
  expect(interaction.editReply).toHaveBeenCalledWith(result);
  expect(mockDisconnect).toHaveBeenCalledTimes(1);
});

it('discards malformed, stale and misrouted controls, drains startup, then delivers live events', async () => {
  const ac = new AbortController();
  const pause = { type: 'pause', channelId: 'ch', interactionId: 'id', expires: Date.now() + 10000 };
  const stop = { ...pause, type: 'stop' };
  for(const raw of ['%', JSON.stringify({ ...pause, expires: 1 }), JSON.stringify({ ...pause, channelId: 'other' }),
    JSON.stringify({ ...pause, type: 'bogus' }), JSON.stringify(pause), null]) mockRpop.mockResolvedValueOnce(raw as never);
  mockBrpop.mockResolvedValueOnce(JSON.stringify(stop) as never);
  const events: unknown[] = [];
  await readControls('ch', ac.signal, event => {
    events.push(event);
    if(event.type === 'stop') ac.abort();
  });
  expect(events).toEqual([pause, { type: 'start' }, stop]);
  expect(mockDisconnect).toHaveBeenCalledTimes(1);
});

it('disconnects and propagates reader failures', async () => {
  mockRpop.mockRejectedValueOnce(new Error('redis offline') as never);
  await expect(readControls('ch', new AbortController().signal, jest.fn<() => void>())).rejects.toThrow('redis offline');
  expect(mockDisconnect).toHaveBeenCalledTimes(1);
});

it('treats disconnect during a blocking read as cancellation, not a worker failure', async () => {
  const ac = new AbortController();
  mockRpop.mockResolvedValueOnce(null as never);
  mockBrpop.mockImplementationOnce(() => {
    ac.abort();
    return Promise.reject(new Error('disconnected'));
  });
  const dispatch = jest.fn<(event: unknown) => void>();
  await readControls('ch', ac.signal, dispatch);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledWith({ type: 'start' });
  expect(mockDisconnect).toHaveBeenCalledTimes(1);
});

it('does not claim success when Redis was never initialized', async () => {
  const redis = require('../../../src/helpers/redis');
  const saved = redis.redisClient;
  try {
    redis.redisClient = null;
    const interaction = createMockInteraction();
    await command('skip').execute(interaction);
    expect(interaction.editReply).toHaveBeenCalledWith('Could not confirm /skip. Please check playback.');
    expect(mockEval).not.toHaveBeenCalled();
  } finally {
    redis.redisClient = saved;
  }
});
