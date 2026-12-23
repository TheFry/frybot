import { afterAll, beforeAll, afterEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import { ChatInputCommandInteraction } from 'discord.js';
import { Redis } from 'ioredis';
import { newClient } from '../../src/helpers/redis';
import { FREE_CHANNELS_KEY, WATCHED_CHANNELS_KEY } from '../../src/helpers/common';
import { acknowledgeControl, readControls } from '../../src/helpers/controls';
import { createMockInteraction } from '../__mocks__/discord-interaction';

const channelId = `e2e-control-${randomUUID()}`;
const queue = `discord:channel:${channelId}:queue`;
const inbox = `discord:channel:${channelId}:controls`;
const entry = `${queue}-entry:test-song`;
let client: Redis;

function command(name: string) {
  return require(`../../src/cmd_processor/commands/${name}`) as {
    execute: (interaction: ChatInputCommandInteraction) => Promise<void>;
  };
}

describe('E2E: Redis playback controls', () => {
  beforeAll(async () => {
    client = await newClient(process.env['REDIS_URL'] || 'redis://localhost:6379');
  });

  afterEach(async () => {
    await client.del(queue, inbox, entry);
    await client.srem(WATCHED_CHANNELS_KEY, channelId);
    await client.lrem(FREE_CHANNELS_KEY, 0, channelId);
  });

  afterAll(() => client.disconnect());

  it.each(['skip', 'pause', 'stop', 'unpause', 'replay'])('delivers /%s across startup and awaits acknowledgement', async type => {
    await client.sadd(WATCHED_CHANNELS_KEY, channelId);
    const interaction = createMockInteraction({ channelId, id: randomUUID() });
    const execution = command(type).execute(interaction);
    // Wait for the inbox to exist before starting any reader. No subscription
    // (or timing-dependent sleep) is needed to keep this command alive.
    const observer = client.duplicate();
    try {
      const received = await observer.blmove(inbox, inbox, 'RIGHT', 'RIGHT', 2);
      expect(received).not.toBeNull();
      expect(interaction.editReply).not.toHaveBeenCalled();
      const controller = new AbortController();
      const events: unknown[] = [];
      await readControls(channelId, controller.signal, async (event, claim) => {
        expect(await claim!()).toBe(true);
        events.push(event);
        controller.abort();
      });
      expect(events).toEqual([expect.objectContaining({ channelId, type, interactionId: interaction.id })]);
      await acknowledgeControl(interaction.id, true);
      await execution;
      expect(interaction.editReply).toHaveBeenCalledWith(`Player accepted /${type}.`);
    } finally {
      observer.disconnect();
    }
  });

  it('stop before claim removes pending songs, entry payloads, stale commands and duplicate wakeups', async () => {
    await client.lpush(queue, 'test-song');
    await client.set(entry, 'payload');
    await client.lpush(inbox, 'stale pause');
    await client.lpush(FREE_CHANNELS_KEY, channelId, channelId);
    const interaction = createMockInteraction({ channelId, id: randomUUID() });
    await command('stop').execute(interaction);
    expect(await client.exists(queue, entry, inbox)).toBe(0);
    expect(await client.lpos(FREE_CHANNELS_KEY, channelId)).toBeNull();
    expect(interaction.editReply).toHaveBeenCalledWith('Cleared the queue before playback started.');
  });

  it('does not leave a command for a future player on an empty channel', async () => {
    const interaction = createMockInteraction({ channelId, id: randomUUID() });
    await command('pause').execute(interaction);
    expect(await client.exists(inbox)).toBe(0);
    expect(interaction.editReply).toHaveBeenCalledWith('Nothing is playing or queued in this channel.');
  });
});
