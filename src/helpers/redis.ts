import Redis from 'ioredis';
import { LogType, logConsole } from './logger';

export let redisClient: Redis | null = null;

export async function newClient(url = process.env.VALKEY_URL || process.env.REDIS_URL || 'redis://localhost:6379') {
  const client = new Redis(url, { keyPrefix: 'frybot:v2:', maxRetriesPerRequest: 2 });
  client.on('error', () => logConsole({ msg: 'Valkey connection error', type: LogType.Error }));
  redisClient = client;
  return client;
}
