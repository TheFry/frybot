import { randomUUID } from 'node:crypto';
import { readFileSync } from 'fs';
import { ChannelEvent, FREE_CHANNELS_KEY, WATCHED_CHANNELS_KEY } from './common';
import { redisClient } from './redis';
import { logConsole, LogType } from './logger';

const claimControl = readFileSync('./redis_scripts/claimControl.lua', 'utf8');
const submit = readFileSync('./redis_scripts/submitControl.lua', 'utf8');
const acknowledgementSeconds = 10;
const inbox = (channel: string) => `discord:channel:${channel}:controls`;
const receipt = (id: string) => `discord:control-ack:${id}`;

type Control = Required<ChannelEvent> & { expires: number };
const types = ['pause', 'unpause', 'skip', 'replay', 'stop'];

export async function submitControl(event: Required<ChannelEvent>): Promise<string> {
  if(!redisClient) throw new Error('Redis unavailable');
  const { channelId, interactionId, type } = event;
  const control: Control = { ...event, expires: Date.now() + acknowledgementSeconds * 1000 };
  const status = await redisClient.eval(submit, 4, WATCHED_CHANNELS_KEY, FREE_CHANNELS_KEY,
    `discord:channel:${channelId}:queue`, inbox(channelId), channelId, type, JSON.stringify(control), acknowledgementSeconds);
  if(status === 'expired') return 'Control expired before delivery. Please try again.';
  if(status === 'absent') return 'Nothing is playing or queued in this channel.';
  if(status === 'cleared') return 'Cleared the queue before playback started.';
  if(status !== 'queued') throw new Error('Unexpected control response');

  // A successful write alone says nothing about whether a player is alive.
  const waiter = redisClient.duplicate({ maxRetriesPerRequest: 1, commandTimeout: (acknowledgementSeconds + 2) * 1000 });
  try {
    const response = await waiter.brpop(receipt(interactionId), acknowledgementSeconds);
    if(!response) return `No confirmation from the player for /${type}.`;
    return response[1] === 'accepted' ? `Player accepted /${type}.` : `The player could not apply /${type}.`;
  } finally {
    waiter.disconnect();
  }
}

export async function acknowledgeControl(id: string, accepted: boolean) {
  const key = receipt(id);
  await redisClient!.multi().lpush(key, accepted ? 'accepted' : 'rejected').expire(key, acknowledgementSeconds).exec();
}

// Drain startup commands before starting the first download. A dedicated
// connection lets stop cancel the blocking read before releasing ownership.
export async function readControls(channel: string, signal: AbortSignal,
  dispatch: (event: ChannelEvent | { type: 'start' }, claim?: () => Promise<boolean>) => void | Promise<void>) {
  const reader = redisClient!.duplicate();
  const disconnect = () => reader.disconnect();
  signal.addEventListener('abort', disconnect, { once: true });
  let starting = true;
  try {
    while(!signal.aborted) {
      // Peek until the event loop is ready. A closing worker cannot consume
      // the next worker's pause, even if the blocked read just completed.
      const key = inbox(channel);
      const raw = starting ? await reader.lindex(key, -1) : await reader.blmove(key, key, 'RIGHT', 'RIGHT', 0);
      if(signal.aborted) return;
      if(!raw) {
        starting = false;
        dispatch({ type: 'start' });
        continue;
      }
      let event: Control | undefined;
      try {
        event = JSON.parse(raw) as Control;
      } catch {
        logConsole({ msg: 'Malformed playback control', type: LogType.Warn });
      }
      if(event?.channelId === channel && types.includes(event.type) && event.interactionId && event.expires > Date.now()) {
        const { interactionId, expires } = event;
        const attempt = randomUUID();
        const winner = key + ':winner:' + interactionId;
        await dispatch(event, async () =>
          (await redisClient!.eval(claimControl, 2, key, winner, raw, attempt, expires)) === 1);
      } else {
        await redisClient!.lrem(key, -1, raw);
      }
    }
  } catch(err) {
    if(!signal.aborted) throw err;
  } finally {
    signal.removeEventListener('abort', disconnect);
    if(!signal.aborted) disconnect();
  }
}
