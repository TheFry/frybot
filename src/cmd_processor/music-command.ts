import type { Client } from 'discord.js';
import { decode } from 'html-entities';
import { redisClient } from '../helpers/redis';
import { search } from '../helpers/youtube';
import type { VoiceCommand } from '../storage/CommandStream';
import { PlaylistRepository } from '../storage/PlaylistRepository';
import { queueSongs, requestVoice } from './queue-songs';

type Command = {
  requestId: string;
  guildId: string;
  channelId: string;
  speakerId: string;
} & (
  | { type: 'play' | 'next' | 'search'; query: string }
  | { type: Exclude<VoiceCommand['type'], 'play' | 'next'> | 'current' | 'queue' }
);

export function isSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) < 2n ** 64n;
}

export function parseCommand(value: unknown): Command | null {
  if(!value || typeof value !== 'object' || Object.keys(value).some(
    key => !['requestId', 'guildId', 'channelId', 'speakerId', 'type', 'query'].includes(key)
  )) return null;
  const { requestId, guildId, channelId, speakerId, type, query } = value as Record<string, unknown>;
  if(typeof requestId !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(requestId)
    || !isSnowflake(guildId) || !isSnowflake(channelId) || !isSnowflake(speakerId)) return null;
  const ids = { requestId: requestId.toLowerCase(), guildId, channelId, speakerId };
  switch(type) {
    case 'play': case 'next': case 'search':
      if(typeof query !== 'string' || !query.trim() || query.length > 200 || /\p{Cc}/u.test(query)) return null;
      return { ...ids, type, query: query.trim() };
    case 'pause': case 'unpause': case 'skip': case 'stop': case 'replay': case 'current': case 'queue':
      return query === undefined ? { ...ids, type } : null;
    default: return null;
  }
}

// Titles are untrusted metadata, not markup, URLs, or instructions.
function title(text: string) {
  return text.replace(/https?:\/\/\S+/gi, 'link').replace(/[\p{Cc}\p{Cf}<>@`*_~|]/gu, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 100) || 'Untitled';
}

async function inChannel(client: Client, { guildId, speakerId, channelId }: Command) {
  const guild = client.guilds.cache.get(guildId);
  if(!client.isReady() || !guild?.available) return false;
  try {
    const member = await guild.members.fetch({ user: speakerId, force: true, cache: false });
    if(member.id !== speakerId || member.user.bot) return false;
    const state = await guild.voiceStates.fetch(speakerId, { force: true, cache: false });
    return state.id === speakerId && state.channelId === channelId;
  } catch {
    // Unknown member, disconnected speaker, or Discord unavailable: fail closed.
    return false;
  }
}

export async function runMusicCommand(client: Client, command: Command, signal: AbortSignal) {
  const { type, guildId, channelId, requestId } = command;
  const forbidden = { status: 403, message: 'I could not verify your voice channel.' };
  if(!await inChannel(client, command)) return forbidden;
  signal.throwIfAborted();
  // Reuse the stream's atomic submission and one-hour durable receipts. The
  // API namespace cannot collide with Discord's numeric interaction IDs.
  const interactionId = 'api-' + requestId;
  if('query' in command) {
    const hits = await search(command.query, type === 'search' ? 3 : 1, 'video', process.env.YT_TOKEN!, true);
    const videos = hits.filter(hit => /^[\w-]{11}$/.test(hit.id))
      .map(hit => ({ id: hit.id, name: title(decode(hit.name)) }));
    if(!videos.length) return { status: 404, message: 'I could not find a matching video.' };
    if(type === 'search') return { status: 200, message: 'Top results: ' + videos.map(v => v.name).join('; ') };
    // A search can take seconds. Never enqueue for a channel the speaker left.
    if(!await inChannel(client, command)) return forbidden;
    signal.throwIfAborted();
    return { status: 200, message: await queueSongs(channelId, guildId, interactionId, [videos[0]], type === 'next') };
  }
  if(command.type === 'current' || command.type === 'queue') {
    if(!redisClient) throw new Error('Valkey unavailable');
    const { current, paused, queued, upcoming } = await new PlaylistRepository(redisClient, channelId, guildId).preview();
    if(type === 'current') {
      const message = current ? (paused ? 'Paused: ' : 'Playing: ') + title(current.title) : 'Nothing is playing.';
      return { status: 200, message };
    }
    return { status: 200, message: queued
      ? queued + ' queued. Up next: ' + upcoming.map(track => title(track.title)).join('; ')
      : 'The queue is empty.' };
  }
  return { status: 200, message: await requestVoice({ guildId, channelId, interactionId, type: command.type }) };
}
