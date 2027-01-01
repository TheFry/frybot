import { limits } from '../playlist-limits';
import type Redis from 'ioredis';
import type { Track } from './PlaylistRepository';

export interface VoiceCommand {
  type: 'play' | 'next' | 'pause' | 'unpause' | 'skip' | 'stop' | 'replay';
  guildId: string;
  channelId: string;
  interactionId: string;
  tracks?: Track[];
  expiresAt?: number;
}

const GROUP = 'voice';
const CONSUMER = 'owner';
// Cap raw pending JSON at the previous 256 x 64 KiB worst case per partition.
const STREAM_BYTES = 16 * 1024 * 1024;
const MAX_TITLE_BYTES = 400;
const START_WINDOW = 10_000;
const REPLY_TIMEOUT = START_WINDOW + 2_000;
const TTL = 3600;
const TIMEOUT = 'Voice command timed out. Check playback before retrying.';

// Hash the whole snowflake as a string: converting it to a JS number loses bits.
export function partitionFor(guildId: string, count: number): number {
  if(!Number.isSafeInteger(count) || count < 1) throw new Error('Invalid VOICE_PARTITIONS');
  let hash = 0;
  for(const char of guildId) hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  return hash % count;
}

function route(guildId: string) {
  return partitionFor(guildId, Number(process.env.VOICE_PARTITIONS ?? 1));
}

function streamKey(partition: number) {
  return 'commands:{' + partition + '}';
}

// Only delete completed entries. MAXLEN trimming would drop unread or pending work.
// A receipt holds its stream ID while pending, then the final response prefixed by !.
const submit = `
  local receipt = redis.call('GET', KEYS[2])
  if receipt then return receipt end
  local count = redis.call('XLEN', KEYS[1])
  if count >= tonumber(ARGV[3]) then return false end
  -- Only read small length records, never scan the command payloads.
  if count == 0 then redis.call('DEL', KEYS[3]) end
  local sizes = redis.call('HVALS', KEYS[3])
  local bytes = #ARGV[1] + math.max(0, count - #sizes) * 524288
  for _, size in ipairs(sizes) do bytes = bytes + tonumber(size) end
  if bytes > tonumber(ARGV[4]) then return false end
  local id = redis.call('XADD', KEYS[1], '*', 'command', ARGV[1])
  redis.call('HSET', KEYS[3], id, #ARGV[1])
  redis.call('SET', KEYS[2], id, 'EX', ARGV[2])
  return id`;

const finish = `
  if KEYS[3] and redis.call('GET', KEYS[3]) == ARGV[2] then
    redis.call('SET', KEYS[3], '!' .. ARGV[3], 'EX', ARGV[4])
  end
  redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
  redis.call('HDEL', KEYS[2], ARGV[2])
  return redis.call('XDEL', KEYS[1], ARGV[2])`;

export async function sendCommand(client: Redis, command: VoiceCommand): Promise<string> {
  const stream = streamKey(route(command.guildId));
  const key = stream + ':' + command.interactionId;
  const json = JSON.stringify({ ...command, expiresAt: Date.now() + START_WINDOW });
  if(Buffer.byteLength(json) > limits.bytes || (command.tracks?.length ?? 0) > limits.batch
    || command.tracks?.some(track => Buffer.byteLength(track.title) > MAX_TITLE_BYTES)) {
    return `Command too large. Try a smaller batch (up to ${limits.batch} songs).`;
  }

  // Bound even a stalled I/O call. A late submit cannot start playback after expiry.
  let expired = false;
  let timer: NodeJS.Timeout;
  const deadline = new Promise<string>(resolve => {
    timer = setTimeout(() => { expired = true; resolve(TIMEOUT); }, REPLY_TIMEOUT);
  });
  async function request() {
    let receipt = await client.eval(submit, 3, stream, key, stream + ':budget:bytes',
      json, TTL, limits.pending, STREAM_BYTES) as string | null;
    if(!receipt) return 'Voice command queue is full. Try again later.';
    while(!expired) {
      if(receipt?.startsWith('!')) return receipt.slice(1);
      await new Promise(resolve => setTimeout(resolve, 100));
      if(!expired) receipt = await client.get(key);
    }
    return TIMEOUT;
  }
  try {
    return await Promise.race([request(), deadline]);
  } finally {
    clearTimeout(timer!);
  }
}

function validId(value: unknown) {
  return typeof value === 'string' && /^[\w-]{1,64}$/.test(value);
}

function decode(fields: string[] | null, partition: number): VoiceCommand | null {
  if(!fields || fields[0] !== 'command' || !fields[1] || Buffer.byteLength(fields[1]) > limits.bytes) return null;
  let cmd: VoiceCommand;
  try {
    cmd = JSON.parse(fields[1]);
  } catch {
    return null;
  }
  if(!validId(cmd?.guildId) || !validId(cmd.channelId) || !validId(cmd.interactionId)
    || !Number.isSafeInteger(cmd.expiresAt) || route(cmd.guildId) !== partition) return null;
  if(cmd.type === 'play' || cmd.type === 'next') {
    if(!Array.isArray(cmd.tracks) || !cmd.tracks.length || cmd.tracks.length > limits.batch
      || !cmd.tracks.every(track => typeof track?.title === 'string' && Buffer.byteLength(track.title) <= MAX_TITLE_BYTES
        && typeof track.id === 'string'
        && track.audio?.type === 'youtube' && validId(track.audio.videoId))) return null;
  } else if(!['pause', 'unpause', 'skip', 'stop', 'replay'].includes(cmd.type) || cmd.tracks !== undefined) {
    return null;
  }
  return cmd;
}

type Entry = [string, string[] | null];

// Only the lease holder may run this loop. Reclaim the oldest pending command
// before taking new work, including after a crash between application and ACK.
// The handler must use interactionId as its durable operation ID on redelivery.
export async function consumeCommands(client: Redis, partition: number,
  handle: (cmd: VoiceCommand) => Promise<string>, signal: AbortSignal): Promise<void> {
  const stream = streamKey(partition);
  // BLOCK must never monopolize the connection used for lease renewal or writes.
  const reader = client.duplicate({ commandTimeout: 2000, maxRetriesPerRequest: 1, autoResendUnfulfilledCommands: false });
  try {
    // Pass the stream through KEYS: ioredis does not prefix all XGROUP subcommands.
    await reader.eval("return redis.call('XGROUP','CREATE',KEYS[1],ARGV[1],'0','MKSTREAM')", 1, stream, GROUP)
      .catch(error => { if(!String(error).includes('BUSYGROUP')) throw error; });
    while(!signal.aborted) {
      const [, pending] = await reader.xautoclaim(stream, GROUP, CONSUMER, 0, '0-0', 'COUNT', 1) as [string, Entry[]];
      const entry = pending[0] ?? (await reader.xreadgroup('GROUP', GROUP, CONSUMER, 'COUNT', 1,
        'BLOCK', 250, 'STREAMS', stream, '>'))?.[0][1][0];
      if(!entry || signal.aborted) continue;
      const [id, fields] = entry;
      const cmd = decode(fields, partition);
      const key = stream + ':' + cmd?.interactionId;
      if(!cmd || await reader.get(key) !== id) {
        // Malformed, superseded or already completed. Never invoke the handler.
        await reader.eval(finish, 2, stream, stream + ':budget:bytes', GROUP, id);
        continue;
      }
      if(signal.aborted) break;
      const result = cmd.expiresAt! <= Date.now() ? 'Voice command expired without confirmation. Check playback before trying again.' : await handle(cmd);
      if(!signal.aborted) await reader.eval(finish, 3, stream, stream + ':budget:bytes', key, GROUP, id, result, TTL);
    }
  } finally {
    reader.disconnect();
  }
}
