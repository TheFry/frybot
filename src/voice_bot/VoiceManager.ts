import type Redis from 'ioredis';
import type { Client, VoiceState } from 'discord.js';
import { createAudioPlayer, entersState, joinVoiceChannel,
  NoSubscriberBehavior, VoiceConnectionStatus } from '@discordjs/voice';
import { Mutex } from 'async-mutex';
import { PlaylistRepository } from '../storage/PlaylistRepository';
import { partitionFor, VoiceCommand } from '../storage/CommandStream';
import { PlaybackSession } from './PlaybackSession';

type Lease = { key: string; token: string };
type Slot = { session: PlaybackSession; client: Client; guildId: string; destroy: () => void };

// Only short state transitions run under this lock. Joining Discord, downloading
// and playing are asynchronous and must never stop a /stop from being accepted.
export class VoiceManager {
  private readonly slots = new Map<string, Slot>();
  private readonly lock = new Mutex();
  private closed = false;

  constructor(private redis: Redis, private clients: Client[], private partition: number,
    private count: number, private lease: Lease, private fatal: () => void) {}

  private release(channelId: string, slot: Slot) {
    if(this.slots.get(channelId) !== slot) return;
    this.slots.delete(channelId);
    slot.session.close();
    slot.destroy();
  }

  private allocate(guildId: string, channelId: string) {
    const occupied = new Set([...this.slots.values()].filter(s => s.guildId === guildId).map(s => s.client));
    const client = this.clients.find(c => c.isReady() && c.guilds.cache.has(guildId) && !occupied.has(c));
    if(!client) return;
    const guild = client.guilds.cache.get(guildId)!;
    const connection = joinVoiceChannel({ guildId, channelId, group: client.user!.id,
      adapterCreator: guild.voiceAdapterCreator });
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    let detached = false;
    let joined = false;
    let subscription: ReturnType<typeof connection.subscribe>;
    const lost = () => {
      if(detached) return;
      detached = true;
      subscription?.unsubscribe();
      // A disconnect can arrive during a durable write. Finish the decision
      // before disposing the session, without disrupting unrelated clients.
      void this.lock.runExclusive(() => this.release(channelId, slot));
    };
    const moved = (old: VoiceState, state: VoiceState) => {
      if(state.id !== client.user!.id || state.guild.id !== guildId) return;
      if(state.channelId === channelId) {
        joined = true;
        return;
      }
      // The previous slot may still have a leave in flight for this same
      // channel. A move to a different channel must always detach audio.
      if(old.channelId === channelId && (joined || state.channelId !== null)) lost();
    };
    client.on('voiceStateUpdate', moved);
    const slot: Slot = {
      client, guildId,
      destroy: () => {
        client.off('voiceStateUpdate', moved);
        if(connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      },
      session: new PlaybackSession({
        guildId, channelId, player,
        repository: new PlaylistRepository(this.redis, channelId, guildId, this.lease),
        onIdle: () => {
          void this.lock.runExclusive(() => {
            if(slot.session.idle) this.release(channelId, slot);
          });
        },
        onFatal: this.fatal,
      })
    };
    this.slots.set(channelId, slot);
    connection.on('error', lost);
    connection.on(VoiceConnectionStatus.Destroyed, lost);
    connection.on(VoiceConnectionStatus.Disconnected, lost);
    void entersState(connection, VoiceConnectionStatus.Ready, 10000).then(() => {
      if(detached || this.slots.get(channelId) !== slot) return;
      if(connection.joinConfig.channelId !== channelId) return lost();
      joined = true;
      subscription = connection.subscribe(player);
    }).catch(lost);
    return slot;
  }

  async recover() {
    const active = await PlaylistRepository.active(this.redis);
    for(const { guildId, channelId } of active) {
      if(partitionFor(guildId, this.count) !== this.partition) continue;
      await this.lock.runExclusive(async () => {
        if(this.closed || this.slots.has(channelId)) return;
        const latest = await new PlaylistRepository(this.redis, channelId, guildId, this.lease).read();
        if(this.closed || (!latest.current && !latest.queued)) return;
        const slot = this.allocate(guildId, channelId);
        if(slot) await slot.session.recover();
      });
    }
  }

  handle(command: VoiceCommand): Promise<string> {
    return this.lock.runExclusive(async () => {
      const { guildId, channelId, type, interactionId } = command;
      if(this.closed || partitionFor(guildId, this.count) !== this.partition) throw new Error('Wrong manager');
      if(command.expiresAt && command.expiresAt <= Date.now()) return 'Command expired.';
      let slot = this.slots.get(channelId);
      if(slot && slot.guildId !== guildId) throw new Error('Channel/guild mismatch');
      if(!slot && type === 'stop') {
        const repo = new PlaylistRepository(this.redis, channelId, guildId, this.lease);
        const { revision } = await repo.read();
        if(command.expiresAt && command.expiresAt <= Date.now()) return 'Command expired.';
        const operation = 'command:' + interactionId;
        if(revision !== operation) {
          const result = await repo.apply(operation, revision, { action: 'stop' });
          if(result.status === 'conflict') throw new Error('Playlist changed');
        }
        return 'Stopped playback and cleared the queue.';
      }
      if(!slot && type !== 'play' && type !== 'next') return 'Nothing is playing in this channel.';
      const fresh = !slot;
      slot ??= this.allocate(guildId, channelId);
      if(!slot) return 'No voice bot is available in this server.';
      try {
        if(fresh) await slot.session.recover();
        const reply = await slot.session.handle(command);
        if(slot.session.stopped) this.release(channelId, slot);
        return reply;
      } catch(err) {
        this.release(channelId, slot);
        throw err;
      }
    });
  }

  close() {
    this.closed = true;
    for(const [channel, slot] of this.slots) this.release(channel, slot);
  }
}
