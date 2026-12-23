import fs from 'fs';
import { setTimeout as delay } from 'node:timers/promises';
import { 
  AudioPlayer,
  AudioResource,
  createAudioPlayer, 
  createAudioResource,
  NoSubscriberBehavior,
  AudioPlayerStatus,
  getVoiceConnection,
  joinVoiceChannel,
  VoiceConnectionStatus, 
  entersState } from '@discordjs/voice';

import { InternalDiscordGatewayAdapterCreator, Snowflake } from 'discord.js';

import { client } from './main';
import { reservation } from './reservation';
import { downloadPlayback as download } from '../helpers/youtube';
import { redisClient } from '../helpers/redis';
import { getSong, addSong, PlaylistEntry } from '../helpers/playlist';
import { dequeue } from '../helpers/message_queue';
import { Mutex } from 'async-mutex';
import { List } from '../helpers/list';
import { ChannelEvent } from '../helpers/common';
import { acknowledgeControl, readControls } from '../helpers/controls';
import { LogType, logConsole } from '../helpers/logger';
import { Readable } from 'stream';

const VOICE_VOLUME = 0.15;


interface AudioResources {
  player: AudioPlayer;
  readStream?: Readable;
  discordResource?: AudioResource;
}

interface InitOptions {
  channelId: Snowflake;
  guildId: Snowflake;
  voiceAdapter: InternalDiscordGatewayAdapterCreator;
  idleTimeout: number;
}

interface ConstructorOptions {
  channelId: Snowflake;
  channelName: string;
  guildId: Snowflake;
  idleTimeout?: number;
  audioResources: AudioResources;
  isConnected?: boolean
}

interface ConnectOptions {
  channelId: Snowflake;
  guildId: Snowflake;
  voiceAdapter: InternalDiscordGatewayAdapterCreator;
  channelName?: string;
}

export class VoiceBot {
  guildId: Snowflake;
  channelId: Snowflake;
  isConnected: boolean;
  idleTimeout: number;
  channelName: string;
  audioResources: AudioResources;
  redis_queueKey: string;
  resourceLock: Mutex;
  eventList: List<(ChannelEvent & { claim?: () => Promise<boolean> }) | { type: 'idle' } | { type: 'start' }>;
  readyForEvents: boolean;
  private pending?: AbortController;
  private readonly lifetime = new AbortController();
  private downloading?: PlaylistEntry;
  private pauseRequested = false;
  nowPlaying: PlaylistEntry | null;
  lastPlayed: PlaylistEntry | null;


  constructor(options: ConstructorOptions) {
    this.guildId = options.guildId;
    this.channelId = options.channelId;
    this.channelName = options.channelName;
    this.idleTimeout = options.idleTimeout || 30;  // Default idle timeout of 30 seconds
    this.audioResources = options.audioResources;
    this.isConnected = options.isConnected ?? true;
    this.redis_queueKey = `discord:channel:${this.channelId}:queue`;
    this.resourceLock = new Mutex();
    this.eventList = new List();
    this.readyForEvents = false;
    this.nowPlaying = null;
    this.lastPlayed = null;
  }

  
  static async init(options: InitOptions): Promise<VoiceBot> {
    const channel = await client.channels.fetch(options.channelId);
    if(!channel) throw Error(`VoiceBotInitError - Channel ${options.channelId}. The bot might not be connected to guild ${options.guildId}`);
    if(!channel.isVoiceBased()) throw Error(`VoiceBotInitError - Channel ${options.channelId} is not a voice channel!`);
    const audioResources = await VoiceBot.connect({
      channelId: options.channelId, 
      guildId: options.guildId, 
      voiceAdapter: options.voiceAdapter,
      channelName: channel.name
    }) as AudioResources;
    
    const bot = new VoiceBot({
      channelId: options.channelId,
      channelName: channel.name,
      guildId: options.guildId,
      idleTimeout: options.idleTimeout,
      audioResources: audioResources,
      isConnected: true
    });

    await bot.addPlayerHandlers();
    return bot;
  }


  // init voice connection
  static async connect(options: ConnectOptions): Promise<AudioResources> {
    // initChannel excludes live guilds. A leftover connection may point at
    // a different channel or never have completed its Ready handshake.
    getVoiceConnection(options.guildId)?.destroy();
    const connection = joinVoiceChannel({
      channelId: options.channelId,
      guildId: options.guildId,
      adapterCreator: options.voiceAdapter
    });
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 5000);
      const player = createAudioPlayer({
        behaviors: { noSubscriber: NoSubscriberBehavior.Pause },
      });
      await entersState(player, AudioPlayerStatus.Idle, 5000);
      connection.subscribe(player);
      logConsole({msg: `Guild ${options.guildId} - audio player initialized in idle state to channel ${options.channelId} | ${options.channelName}`});
      return { player };
    } catch(err) {
      connection.destroy();
      throw err;
    }
  }


  async releaseChannel(markFree = false) {
    if(redisClient) await reservation(redisClient, this.channelId, client.application!.id, markFree ? 'error' : 'release');
  }


  async addPlayerHandlers() {
    this.audioResources.player.on('error', err => {
      logConsole({ msg: `Audio Player error channel ${this.channelId}`, type: LogType.Error });
      logConsole({ msg: `${err}`, type: LogType.Error });
    });

    this.audioResources.player.on(AudioPlayerStatus.Playing, () => {
      if(this.pauseRequested) this.audioResources.player.pause();
    });

    this.audioResources.player.on(AudioPlayerStatus.Idle, async () => {
      await this.advance();
    });
  }


  // Startup, idle transitions and skip share one failure/cleanup path.
  async advance(skip = false) {
    try {
      await this.playNext(skip);
    } catch(err) {
      logConsole({ msg: `Failed playing song - ${err}`, type: LogType.Error });
      try {
        await this.stop('error');
      } catch(cleanupErr) {
        logConsole({ msg: `Cleanup also failed - ${cleanupErr}`, type: LogType.Error });
      }
    }
  }


  async playNext(skip = false): Promise<void> {
    if(!this.isConnected) return;
    if(!skip && (this.pending || this.audioResources.player.state.status !== AudioPlayerStatus.Idle)) return;

    // A skip supersedes an idle wait or download. Only one writer may use the
    // guild's mp3 at a time, even if yt-dlp is still finishing the old track.
    this.pending?.abort();
    const request = new AbortController();
    this.pending = request;
    try {
      await this.resourceLock.runExclusive(async () => {
        if(!this.isConnected) return;
        if(skip) this.audioResources.player.stop(true);
        this.audioResources.readStream?.destroy();
        delete this.audioResources.readStream;
        delete this.audioResources.discordResource;
        if(this.nowPlaying) this.lastPlayed = this.nowPlaying;
        this.nowPlaying = null;
        await this.playQueued(skip, request.signal);
      });
    } finally {
      if(this.pending === request) {
        this.pending = undefined;
        this.downloading = undefined;
      }
    }
  }


  private async playQueued(skip: boolean, signal: AbortSignal) {
    while(this.isConnected) {
      const entry = signal.aborted ? undefined :
        await getSong(this.channelId, skip ? -1 : this.idleTimeout, signal);
      if(signal.aborted) {
        // A newer skip superseded this advance before it claimed a song.
        // Consume its slot once, even when multiple skips queued behind a
        // download. A real stop instead owns the drain and cancels all reads.
        if(!entry && this.isConnected) await getSong(this.channelId, -1);
        return;
      }
      if(!entry) {
        logConsole({ msg: `Nothing in the queue for ${this.channelId}. Cleaning up` });
        this.eventList.lpush({ type: 'idle' });
        return;
      }

      this.downloading = entry;
      let stream: Readable | undefined;
      for(let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
        try {
          stream = await download(entry.youtubeVideoId, this.guildId, signal);
          break;
        } catch(err) {
          if(signal.aborted && err === signal.reason) break;
          logConsole({ msg: `${err}`, type: LogType.Error });
          // Classified failures come from the downloader. Preserve the retry
          // limit for legacy errors, but never replay a known rejection.
          const rateLimited = err instanceof Error && 'rateLimited' in err && err.rateLimited;
          const permanent = err instanceof Error && 'retryable' in err && err.retryable === false;
          if(rateLimited || (!permanent && attempt < 2)) {
            const waitMs = rateLimited ? 60_000 : 500 * 2 ** attempt;
            // A skip cancels the track, not the queue's rate limit. Keep the
            // playback lock until the cooldown ends or the worker stops.
            const waitSignal = rateLimited ? this.lifetime.signal : signal;
            await delay(waitMs, undefined, { signal: waitSignal }).catch(error => {
              if(!waitSignal.aborted) throw error;
            });
          }
          if(permanent || rateLimited) break;
        }
      }
      this.downloading = undefined;
      if(signal.aborted) {
        stream?.destroy();
        return;
      }
      if(!stream) {
        logConsole({ msg: `Skipping ${entry.youtubeVideoId}`, type: LogType.Warn });
        continue;
      }

      this.audioResources.readStream = stream;
      try {
        const resource = createAudioResource(stream, { inlineVolume: true });
        resource.volume?.setVolume(VOICE_VOLUME);
        this.audioResources.discordResource = resource;
        this.audioResources.player.play(resource);
      } catch(err) {
        await addSong(this.channelId, [entry], true);
        throw err;
      }
      this.nowPlaying = entry;
      logConsole({ msg: `Channel ${this.channelId} - playing ${entry.youtubeVideoTitle}`, type: LogType.Debug });
      return;
    }
  }


  async stop(reason: 'stop' | 'idle' | 'error' | 'cleared' = 'stop') {
    if(!this.isConnected) return;
    this.isConnected = false;
    this.readyForEvents = false;
    this.lifetime.abort();
    this.pending?.abort();
    this.eventList.abortBlocks();
    try {
      // Stop audio immediately even for a long queue. Drain the queue while
      // waiting for a cancelled download to finish writing the guild file.
      const drain = reason === 'stop' ? dequeue(this.redis_queueKey, -1) : undefined;
      try {
        await this.resourceLock.runExclusive(() => this.cleanupAudio());
      } finally {
        await drain;
      }
    } finally {
      delete connectedGuilds[this.guildId];
      delete voicebotList[this.channelId];
      await this.releaseChannel(reason === 'error');
    }
  }


  async pause(unpause = false) {
    const currentState = this.audioResources.player.state.status;
    this.pauseRequested = !unpause;
    // During a download or buffering, apply pause on the Playing transition.
    if(currentState === AudioPlayerStatus.Idle || currentState === AudioPlayerStatus.Buffering) return true;
    if(currentState === (unpause ? AudioPlayerStatus.Playing : AudioPlayerStatus.Paused)) return true;
    let status;
    if(unpause && currentState === AudioPlayerStatus.Paused) {
      status = this.audioResources.player.unpause();
    } else if(!unpause && currentState === AudioPlayerStatus.Playing) {
      status = this.audioResources.player.pause();
    }
    
    if(!status) { 
      const msg = `Error ${unpause ? 'unpausing' : 'pausing'} the queue`;
      logConsole({ msg: `Channel ${this.channelId} - ${msg}`, type: LogType.Error }); 
    } else {
      const msg = `Queue is ${unpause ? 'unpaused' : 'paused'}`;
      logConsole({ msg: `Channel ${this.channelId} - ${msg}`, type: LogType.Debug }); 
    }
    return !!status;
  }

  async replay(interactionId?: string) {
    const song = this.nowPlaying ?? this.downloading ?? this.lastPlayed;
    if(song) {
      return (await addSong(this.channelId, [song], true, ...interactionId ? [interactionId] : [])).length === 0;
    } else {
      logConsole({ msg: 'Error: Could not replay. No now playing or last played vars are set!', type: LogType.Error });
      return false;
    }
  }


  // Helper function to clean up guild resources.
  cleanupAudio(): void {
    logConsole({ msg: `Guild ${this.guildId} cleanup`, type: LogType.Debug });
    this.audioResources.player.removeAllListeners(AudioPlayerStatus.Idle);
    this.audioResources.player.stop();
    if(this.audioResources.readStream) this.audioResources.readStream.destroy();
    delete this.audioResources.readStream;
    delete this.audioResources.discordResource;
    
    try {
      const channel = getVoiceConnection(this.guildId);
      if(channel) channel.destroy();
      const path = `./${this.guildId}.mp3`;
      if(fs.existsSync(path)) fs.rmSync(path);
    } catch(err) {
      logConsole({ msg: `Cleanup error for guild ${this.guildId} - ${err}`, type: LogType.Error });
    }
  }


  startPlayback() {
    this.readyForEvents = true;
    const signal = this.lifetime.signal;
    const reader = readControls(this.channelId, signal, async (event, claim) => {
      if(event.type === 'start') return this.eventList.lpush(event);
      const ready = Promise.withResolvers<void>();
      const cancel = () => ready.resolve();
      signal.addEventListener('abort', cancel, { once: true });
      this.eventList.lpush({ ...event, claim: async () => {
        try {
          return await claim!();
        } finally {
          ready.resolve();
        }
      } });
      await ready.promise;
      signal.removeEventListener('abort', cancel);
    });
    void Promise.all([reader, this.processEvents()]).catch(async err => {
      logConsole({ msg: `Channel events failed - ${err}`, type: LogType.Error });
      await this.stop('error').catch(error => logConsole({ msg: `Cleanup failed - ${error}`, type: LogType.Error }));
    });
  }

  async processEvents(): Promise<void> {
    let starting = true;
    while(this.readyForEvents) {
      const event = await this.eventList.brpop();
      if(!event) continue;
      if(event.type === 'start') {
        if(starting) void this.advance();
        starting = false;
        continue;
      }
      if(event.type === 'idle') {
        await this.stop('idle');
        continue;
      }

      if(event.claim && !await event.claim()) continue;
      let accepted = false;
      try {
        switch(event.type) {
          case 'stop':
            // Submitted controls have already cleared the queue atomically.
            await this.stop(event.interactionId ? 'cleared' : 'stop');
            accepted = true;
            break;
          case 'skip':
            // Before the first advance, there is no pending request for skip
            // to supersede. Consume the first song rather than playing it.
            if(starting && event.interactionId) {
              accepted = !!(await getSong(this.channelId, -1));
            } else {
              void this.advance(true);
              accepted = true;
            }
            break;
          case 'pause':
          case 'unpause':
            accepted = await this.pause(event.type === 'unpause');
            break;
          case 'replay':
            accepted = await this.replay(event.interactionId);
            break;
        }
      } finally {
        if(event.interactionId) await acknowledgeControl(event.interactionId, accepted);
      }
    }
  }
}

export const voicebotList: { [key: string]: VoiceBot | undefined } = {};
export const connectedGuilds: { [key: string]: boolean } = {};
