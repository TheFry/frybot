import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { FREE_CHANNELS_KEY, WATCHED_CHANNELS_KEY } from '../helpers/common';

export function reservation(redis: Redis, channelId: string, botId: string,
  action: 'claim' | 'defer' | 'recover' | 'retry' | 'release' | 'error') {
  const prefix = `discord:channel:${channelId}`;
  return redis.channelReservation(WATCHED_CHANNELS_KEY, FREE_CHANNELS_KEY,
    `${prefix}:bot-id`, `${prefix}:queue`, `${prefix}:controls`, channelId, botId, action,
    ...action === 'claim' ? [randomUUID()] : []);
}
