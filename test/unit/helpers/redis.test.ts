import { expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'events';
import Redis from 'ioredis';
import { newClient, redisClient } from '../../../src/helpers/redis';
import { logConsole, LogType } from '../../../src/helpers/logger';

jest.mock('ioredis', () => jest.fn());
jest.mock('../../../src/helpers/logger', () => ({ logConsole: jest.fn(), LogType: { Error: 1 } }));

it('registers both queue scripts on the active connection and logs connection failures', async () => {
  const connection = Object.assign(new EventEmitter(), { defineCommand: jest.fn() });
  (Redis as unknown as jest.Mock).mockReturnValue(connection);
  const client = await newClient();
  expect(client).toBe(redisClient);
  expect(connection.defineCommand).toHaveBeenCalledWith('enqueue', {
    numberOfKeys: 2, lua: expect.stringContaining("redis.pcall('SET',"),
  });
  expect(connection.defineCommand).toHaveBeenCalledWith('checkIfWatched', {
    numberOfKeys: 2, lua: expect.stringContaining('SISMEMBER'),
  });
  connection.emit('error', new Error('disconnected'));
  expect(logConsole).toHaveBeenCalledWith({ type: LogType.Error, msg: expect.stringContaining('disconnected') });
});
