import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, IncomingMessage, ServerResponse } from 'node:http';
import type { Client } from 'discord.js';
import { isSnowflake, parseCommand, runMusicCommand } from './music-command';

const MAX_BODY = 4096;

function digest(value: string) {
  return createHash('sha256').update(value).digest();
}

function reply(res: ServerResponse, status: number, message: string) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close',
  });
  res.end(JSON.stringify({ message }));
}

async function readCommand(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if(size > MAX_BODY) return 'oversize';
    chunks.push(chunk);
  }
  try {
    const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return parseCommand(JSON.parse(json));
  } catch {
    return null;
  }
}

export async function startMusicApi(client: Client, env: NodeJS.ProcessEnv = process.env) {
  const { FRYBOT_API_PORT: port, FRYBOT_API_TOKEN: token, G_ID: guild } = env;
  if(port === undefined) return;
  const speakers = (env.FRYBOT_API_SPEAKER_IDS ?? '').split(',').map(id => id.trim());
  if(!/^\d{1,5}$/.test(port) || Number(port) > 65535 || !isSnowflake(guild)
    || !token || !/^[A-Za-z0-9._~+/-]{32,512}={0,2}$/.test(token) || !speakers.every(isSnowflake)) {
    throw new Error('Invalid FryBot music API configuration');
  }
  const expected = digest('Bearer ' + token);
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if(req.method !== 'POST' || req.url !== '/v1/commands') return reply(res, 404, 'Not found.');
    if(req.headersDistinct.authorization?.length !== 1
      || !timingSafeEqual(expected, digest(req.headers.authorization!))) return reply(res, 401, 'Unauthorized.');
    if(!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
      return reply(res, 415, 'Expected JSON.');
    }
    const command = await readCommand(req);
    if(command === 'oversize') return reply(res, 413, 'Request too large.');
    if(!command) return reply(res, 400, 'Invalid music request.');
    if(command.guildId !== guild || !speakers.includes(command.speakerId)) return reply(res, 403, 'Not allowed.');

    const controller = new AbortController();
    res.once('close', () => controller.abort());
    const { status, message } = await runMusicCommand(client, command, controller.signal);
    reply(res, status, message);
  }

  const server = createServer({
    maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 5000, connectionsCheckingInterval: 1000,
  }, (req, res) => {
    void handle(req, res).catch(() => reply(res, 503, 'Unable to confirm the request. Check playback.'));
  });
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(25_000);
  server.listen(Number(port), '127.0.0.1');
  await once(server, 'listening');
  return server;
}
