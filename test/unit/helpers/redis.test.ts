import { expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'events';
import Redis from 'ioredis';
import { newClient, redisClient } from '../../../src/helpers/redis';
import { logConsole, LogType } from '../../../src/helpers/logger';

jest.mock('ioredis', () => jest.fn());
jest.mock('../../../src/helpers/logger', () => ({ logConsole: jest.fn(), LogType: { Error: 1 } }));

it('isolates v2 keys, bounds retries and does not log credentials', async () => {
  const connection = new EventEmitter();
  (Redis as unknown as jest.Mock).mockReturnValue(connection);
  expect(await newClient('redis://localhost:7777')).toBe(redisClient);
  expect(Redis).toHaveBeenCalledWith('redis://localhost:7777', { keyPrefix: 'frybot:v2:', maxRetriesPerRequest: 2 });
  connection.emit('error', new Error('redis://private:secret@host'));
  expect(logConsole).toHaveBeenCalledWith({ type: LogType.Error, msg: 'Valkey connection error' });
  await newClient();
});
