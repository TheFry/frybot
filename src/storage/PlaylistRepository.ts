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
  | { action: 'advance' | 'stop' };

export interface Snapshot {
  status: 'read' | 'applied' | 'duplicate' | 'conflict';
  revision: string;
  current: Track | null;
  queued: number;
}

// One repository per channel. Use the same operation ID and expected revision
// on transport retry. Never blindly rebase a stale idle/skip after a conflict.
export class PlaylistRepository {
  private readonly key: string;

  constructor(private readonly client: Redis, channelId: string) {
    this.key = 'playback:{' + channelId + '}';
  }

  read() {
    return this.execute('read', '', '', []);
  }

  apply(operation: string, expected: string, change: Change) {
    if(!operation || operation === 'initial' || operation === expected) throw new Error('Invalid operation ID');
    return this.execute(change.action, expected, operation, 'tracks' in change ? change.tracks : []);
  }

  private async execute(action: string, expected: string, operation: string, tracks: readonly Track[]): Promise<Snapshot> {
    const [status, revision, current, queued] = await this.client.eval(script, 3,
      this.key + ':state', this.key + ':queue', this.key + ':op:' + operation,
      action, expected, operation, ...tracks.map(item => JSON.stringify(item))
    ) as [Snapshot['status'], string, string, number];
    return { status, revision, current: current ? JSON.parse(current) : null, queued };
  }
}
