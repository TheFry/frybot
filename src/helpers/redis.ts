import Redis, { Result, Callback } from 'ioredis';
import { readFileSync } from 'fs';
import { Snowflake } from 'discord.js';
import {  LogType, logConsole } from './logger';

const REDIS_URL = process.env['REDIS_URL'] || 'redis://localhost:6379';
const REDIS_SCRIPT_DIR = './redis_scripts';

declare module 'ioredis' {
  interface RedisCommander<Context> {
    enqueue(
      queueKey: string,
      entryKey: string,
      uuid: string,
      message: string,
      inFront?: string,
      replayId?: string,
      callback?: Callback<string>
    ): Result<[string | object, number | object], Context>;

    channelReservation(
      watched: string, free: string, owner: string, queue: string, controls: string,
      channelId: Snowflake, botId: Snowflake, action: string, attempt?: string
    ): Result<number, Context>;

    checkIfWatched(
      redis_watchedKey: string,
      redis_freeKey: string,
      channelId: Snowflake,
      callback?: Callback<string>
    ): Result<string, Context>;
  }
}

export let redisClient: Redis | null = null;

export async function newClient(url: string = REDIS_URL) {
  const newClient = new Redis(url);

  newClient.defineCommand('enqueue', {
    numberOfKeys: 2,
    lua: readFileSync(`${REDIS_SCRIPT_DIR}/enqueue.lua`).toString()
  });

  newClient.defineCommand('channelReservation', {
    numberOfKeys: 5,
    lua: readFileSync(`${REDIS_SCRIPT_DIR}/channelReservation.lua`).toString(),
  });

  newClient.defineCommand('checkIfWatched', {
    numberOfKeys: 2,
    lua: readFileSync(`${REDIS_SCRIPT_DIR}/checkIfWatched.lua`).toString(),
  });

  newClient.on('error', err => logConsole({msg: `Redis Client Error - ${err}`, type: LogType.Error}));
  redisClient = newClient;
  return newClient;
}
