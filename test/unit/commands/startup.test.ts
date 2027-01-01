import { expect, it, jest } from '@jest/globals';
import { createDeferredPromise } from '../../__mocks__/discord-interaction';

const mockClient = { login: jest.fn(async () => 'token'), once: jest.fn(), on: jest.fn() };
const mockLoad = jest.fn<() => Promise<void>>();
const mockStartApi = jest.fn(async (_client: unknown) => undefined);
const mockWatch = jest.fn(() => new Promise(() => {}));
jest.mock('discord.js', () => ({
  Client: jest.fn(() => mockClient), Collection: Map, GatewayIntentBits: { Guilds: 1, GuildVoiceStates: 2 },
}));
jest.mock('../../../src/helpers/common', () => ({ checkVars: jest.fn() }));
jest.mock('../../../src/helpers/interactions', () => ({}));
jest.mock('../../../src/helpers/redis', () => ({ newClient: jest.fn(async () => ({})) }));
jest.mock('../../../src/helpers/logger', () => ({ logConsole: jest.fn(), LogType: { Error: 1 } }));
jest.mock('../../../src/helpers/load-commands', () => mockLoad);
jest.mock('../../../src/cmd_processor/music-api', () => ({ startMusicApi: mockStartApi }));
jest.mock('../../../src/storage/ClipStreams', () => ({ ClipStreams: jest.fn(() => ({ watch: mockWatch })) }));

it('waits for command registration before accepting interactions or processing replies', async () => {
  const registration = createDeferredPromise<void>();
  mockLoad.mockReturnValue(registration.promise);
  require('../../../src/cmd_processor/main');
  const ready = mockClient.once.mock.calls[0][1] as () => Promise<void>;
  const startup = ready();
  await Promise.resolve();
  expect(mockLoad).toHaveBeenCalled();
  expect(mockClient.on).not.toHaveBeenCalled();
  expect(mockStartApi).not.toHaveBeenCalled();
  expect(mockWatch).not.toHaveBeenCalled();
  registration.resolve();
  await startup;
  expect(mockStartApi).toHaveBeenCalledWith(mockClient);
  expect(mockClient.on).toHaveBeenCalledWith('interactionCreate', expect.any(Function));
  expect(mockWatch).toHaveBeenCalledTimes(1);
});
