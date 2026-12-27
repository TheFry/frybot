import type Redis from 'ioredis';
import { readFileSync } from 'node:fs';
import type { YouTubeRequest } from '../audio/AudioProvider';

const script = readFileSync('./redis_scripts/playlist.lua', 'utf8');

export interface Track {
  id: string;
  title: string;
  audio: YouTubeRequest;
}

export type Change =
  | { action: 'append' | 'next'; tracks: readonly Track[] }
  | { action: 'advance' | 'stop' | 'pause' | 'unpause' };

export interface Snapshot {
  status: 'read' | 'applied' | 'duplicate' | 'conflict';
  revision: string;
  current: Track | null;
  queued: number;
  paused: boolean;
  // Changes on advance, even for two consecutive copies of the same song.
  generation: string;
}

// One repository per channel. Use the same operation ID and expected revision
// on transport retry. Never blindly rebase a stale idle/skip after a conflict.
export class PlaylistRepository {
  private readonly key: string;

  constructor(
    private readonly client: Redis,
    channelId: string,
    private readonly guildId: string,
    private readonly lease?: { key: string; token: string },
  ) {
    this.key = 'playback:{' + channelId + '}';
  }

  // SCAN patterns/results bypass ioredis keyPrefix. Only a live playlist
  // carries a guild marker, set/removed atomically with the queue mutation.
  static async active(client: Redis) {
    const prefix = (client.options.keyPrefix ?? '') + 'playback:{';
    const channels = new Map<string, string>();
    let cursor = '0';
    do {
      const [next, keys] = await client.scan(cursor, 'MATCH', prefix + '*}:state', 'COUNT', 100);
      cursor = next;
      await Promise.all(keys.map(async key => {
        const channelId = key.slice(prefix.length, -'}:state'.length);
        const guildId = await client.hget('playback:{' + channelId + '}:state', 'guild');
        if(guildId) channels.set(channelId, guildId);
      }));
    } while(cursor !== '0');
    return Array.from(channels, ([channelId, guildId]) => ({ channelId, guildId }));
  }

  read() {
    return this.execute('read', '', '', []);
  }

  apply(operation: string, expected: string, change: Change) {
    if(!operation || operation === 'initial' || operation === expected) throw new Error('Invalid operation ID');
    return this.execute(change.action, expected, operation, 'tracks' in change ? change.tracks : []);
  }

  private async execute(action: string, expected: string, operation: string, tracks: readonly Track[]): Promise<Snapshot> {
    const keys = [this.key + ':state', this.key + ':queue', this.key + ':op:' + operation];
    if(this.lease) keys.push(this.lease.key);
    const [status, revision, current, queued, paused, generation] = await this.client.eval(script, keys.length,
      ...keys, action, expected, operation, this.guildId, this.lease?.token ?? '',
      ...tracks.map(item => JSON.stringify(item))
    ) as [Snapshot['status'], string, string, number, number, string];
    return { status, revision, current: current ? JSON.parse(current) : null, queued, paused: paused === 1, generation };
  }
}
