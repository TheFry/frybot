import Redis from 'ioredis';

export default async function setup() {
  process.env['LOG_LEVEL'] = '0';
  process.env['DEBUG'] = '1';
  const url = process.env['VALKEY_URL'] || process.env['REDIS_URL'] || 'redis://localhost:6379';
  const client = new Redis(url);
  try {
    await client.ping();
  } catch (err) {
    await client.disconnect();
    throw new Error('E2E tests require a reachable Valkey instance. Is it running?', { cause: err });
  }
  await client.disconnect();
}
