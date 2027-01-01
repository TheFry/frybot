import { limits } from '../playlist-limits';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AudioPlayer, AudioPlayerError, AudioPlayerState, AudioPlayerStatus, AudioResource,
  createAudioResource, StreamType,
} from '@discordjs/voice';
import { Mutex } from 'async-mutex';
import { AudioProvider, YouTubeRequest, youtubeProvider } from '../audio/AudioProvider';
import { logConsole, LogType } from '../helpers/logger';
import { Change, PlaylistRepository, Snapshot, Track } from '../storage/PlaylistRepository';
import { encodePlayback } from './encode';

interface Options {
  guildId: string;
  channelId: string;
  player: AudioPlayer;
  repository: PlaylistRepository;
  onIdle: () => void;
  onFatal?: () => void;
  provider?: AudioProvider<YouTubeRequest>;
}

interface Command {
  type: 'play' | 'next' | 'pause' | 'unpause' | 'skip' | 'stop' | 'replay';
  interactionId: string;
  tracks?: readonly Track[];
  expiresAt?: number;
}

interface Attempt {
  generation: string;
  controller: AbortController;
  track: Track;
  encoded?: Readable;
  resource?: AudioResource;
}

// Serialize decisions and durable transitions, never I/O with the audio
// provider. Each completion must still own the exact attempt it started in.
export class PlaybackSession {
  private readonly lock = new Mutex();
  private readonly provider: AudioProvider<YouTubeRequest>;
  private snapshot?: Snapshot;
  private attempt?: Attempt;
  private last?: Track;
  private timer?: NodeJS.Timeout;
  private cooldownUntil = 0;
  private closed = false;
  private didStop = false;

  constructor(private readonly options: Options) {
    this.provider = options.provider ?? youtubeProvider(options.guildId);
    options.player.on('stateChange', this.stateChanged);
    options.player.on('error', this.playerError);
  }

  get stopped() { return this.didStop; }
  get idle() { return !this.attempt; }

  recover(): Promise<void> {
    return this.lock.runExclusive(async () => {
      this.ensureOpen();
      this.snapshot = await this.options.repository.read();
      await this.reconcile(this.snapshot);
    });
  }

  handle(command: Command): Promise<string> {
    return this.lock.runExclusive(async () => {
      this.ensureOpen();
      // A command can be the first activity after reconnect. Resolve any
      // unfinished claim before interpreting skip/replay against current.
      if(!this.snapshot) await this.reconcile(await this.options.repository.read());
      const before = this.snapshot!;
      const { type, interactionId, tracks = [], expiresAt } = command;
      if(expiresAt !== undefined && expiresAt <= Date.now()) return 'This playback request has expired.';
      const operation = 'command:' + interactionId;
      let change: Change;
      let reply: string;
      switch(type) {
        case 'play':
        case 'next':
          change = { action: type === 'play' ? 'append' : 'next', tracks };
          reply = `Queued ${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'}.`;
          break;
        case 'replay': {
          const track = before.current ?? this.last;
          if(!track) return 'There is nothing to replay.';
          change = { action: 'next', tracks: [track] };
          reply = 'Queued for replay.';
          break;
        }
        case 'skip':
          change = { action: 'advance' };
          reply = before.current ? 'Skipped the current song.' : 'Nothing is playing.';
          break;
        case 'stop':
          change = { action: 'stop' };
          reply = 'Stopped playback and cleared the queue.';
          break;
        case 'pause':
        case 'unpause':
          change = { action: type };
          reply = type === 'pause' ? 'Paused playback.' : 'Resumed playback.';
          if(!before.current && !before.queued) reply = 'Nothing is playing.';
          break;
      }

      if(operation === before.revision) {
        this.didStop = type === 'stop';
        return 'Already handled.';
      }
      let result: Snapshot;
      try {
        result = await this.write(operation, change, before);
      } catch(error) {
        if(error instanceof Error && error.message.includes('Invalid playlist batch or queue full')) {
          return `Queue full or invalid batch. Nothing added. Limit: ${limits.batch} per batch, ${limits.queue} pending.`;
        }
        throw error;
      }

      // A duplicate may be the first response we see after a dropped reply.
      // Reconcile the latest snapshot, not the originally requested effect.
      this.didStop = type === 'stop' && result.revision === operation;
      await this.reconcile(result);
      return result.status === 'duplicate' ? 'Already handled.' : reply;
    });
  }

  // Passive shutdown never clears Valkey: the next owner resumes current.
  close() {
    if(this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.options.player.off('stateChange', this.stateChanged);
    this.cancel();
    this.options.player.off('error', this.playerError);
  }

  private ensureOpen() {
    if(this.closed) throw new Error('Playback session closed');
  }

  private async write(operation: string, change: Change, before: Snapshot) {
    this.ensureOpen();
    const result = await this.options.repository.apply(operation, before.revision, change);
    this.ensureOpen();
    if(result.status === 'conflict') throw new Error('Playback revision changed');
    return result;
  }

  private async reconcile(snapshot: Snapshot) {
    this.ensureOpen();
    // A crash can occur after enqueue but before claiming the first item.
    if(!snapshot.current && snapshot.queued) {
      snapshot = await this.write(randomUUID(), { action: 'advance' }, snapshot);
    }
    this.ensureOpen();
    this.snapshot = snapshot;
    if(this.attempt && this.attempt.generation !== snapshot.generation) {
      this.last = this.didStop ? undefined : this.attempt.track;
      this.cancel();
    }
    if(!snapshot.current) {
      if(!this.timer && !this.didStop) this.timer = setTimeout(this.options.onIdle, 600_000);
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    if(!this.attempt) {
      this.attempt = { generation: snapshot.generation, controller: new AbortController(), track: snapshot.current };
      void this.start(this.attempt);
    }
    this.syncPause();
  }

  private cancel() {
    const attempt = this.attempt;
    this.attempt = undefined;
    attempt?.controller.abort();
    this.options.player.stop(true);
    attempt?.encoded?.destroy();
  }

  private syncPause() {
    const { player } = this.options;
    if(this.snapshot?.paused) {
      if(player.state.status === AudioPlayerStatus.Playing) player.pause();
    } else if(player.state.status === AudioPlayerStatus.Paused) {
      player.unpause();
    }
  }

  private stateChanged = (previous: AudioPlayerState, next: AudioPlayerState) => {
    if(next.status === AudioPlayerStatus.Playing) this.syncPause();
    if(next.status === AudioPlayerStatus.Idle && 'resource' in previous) this.finished(previous.resource);
  };

  private playerError = (error: AudioPlayerError) => this.finished(error.resource);

  private finished(resource: AudioResource) {
    const attempt = this.attempt;
    if(attempt && attempt.resource === resource) this.advance(attempt);
  }

  private advance(attempt: Attempt) {
    void this.lock.runExclusive(async () => {
      if(this.attempt !== attempt) return;
      const next = await this.write(randomUUID(), { action: 'advance' }, this.snapshot!);
      await this.reconcile(next);
    }).catch(() => {
      if(this.closed) return;
      logConsole({ msg: `Playback transition failed for channel ${this.options.channelId}`, type: LogType.Error });
      this.close();
      this.options.onFatal?.();
    });
  }

  private async start(attempt: Attempt) {
    const { signal } = attempt.controller;
    let source: Readable | undefined;
    try {
      source = await this.download(attempt.track, signal);
      // A stop/skip/pause may already be waiting on its Valkey reply. Do
      // not race it to the speakers just because the download finished.
      const input = source;
      await this.lock.runExclusive(() => {
        if(signal.aborted) {
          input.destroy();
          return;
        }
        attempt.encoded = encodePlayback(input);
        attempt.resource = createAudioResource(attempt.encoded, { inputType: StreamType.OggOpus });
        this.options.player.play(attempt.resource);
      });
    } catch {
      source?.destroy();
      if(signal.aborted) return;
      logConsole({ msg: `Skipping unavailable audio in channel ${this.options.channelId}`, type: LogType.Warn });
      this.advance(attempt);
    }
  }

  private async download(track: Track, signal: AbortSignal): Promise<Readable> {
    // A skip cancels this attempt but cannot bypass the provider cooldown.
    const remaining = this.cooldownUntil - Date.now();
    if(remaining > 0) await delay(remaining, undefined, { signal });
    for(let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await this.provider.createStream(track.audio, signal);
      } catch(error) {
        signal.throwIfAborted();
        if(error instanceof Error && 'rateLimited' in error && error.rateLimited) {
          this.cooldownUntil = Date.now() + 60_000;
          await delay(60_000, undefined, { signal });
          throw error;
        }
        if(attempt === 2 || (error instanceof Error && 'retryable' in error && error.retryable === false)) throw error;
        await delay(500 * 2 ** attempt, undefined, { signal });
      }
    }
  }
}
