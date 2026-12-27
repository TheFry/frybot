import { Client, Snowflake } from 'discord.js';
import { YTSearchResult } from './youtube';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export class DiscordClient extends Client { commands: any; }


export interface ChannelEvent {
	type: 'stop' | 'skip' | 'pause' | 'unpause' | 'replay';
	channelId: Snowflake;
  interactionId?: Snowflake;
}

export interface ClipJob {
  video: YTSearchResult;
  startTime: string;
  duration: number;
  interactionId: Snowflake;
}

export const FREE_CHANNELS_KEY = 'frybot:free-channels';
export const WATCHED_CHANNELS_KEY = 'frybot:reserved-channels';
export const CHANNEL_EVENT_KEY = 'frybot:v2:discord:channel-events';
export const CLIP_QUEUE_KEY =  'frybot:clip-jobs-queue';
export const INTERACTION_QUEUE_KEY = 'frybot:interaction-queue';
export const MEDIA_DIR = '/frybot_media';

export function checkVars(): void {
  const required = ['DC_TOKEN', 'DC_CLIENT', 'YT_TOKEN', 'G_ID'];
  const missing = required.filter(key => !process.env[key]?.trim());
  if(missing.length) throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
}

export const MAX_CLIP_SECONDS = 60;

// Accept seconds, MM:SS or HH:MM:SS, but never silently trim from zero.
export function timeConverter(time: string): TimeConverterReturn | null {
  const parts = time.split(':');
  if(parts.length > 3 || !parts.every(part => /^\d{1,2}$/.test(part))) return null;
  const [seconds, minutes = 0, hours = 0] = parts.reverse().map(Number);
  if(seconds >= 60 || minutes >= 60) return null;
  const str = [hours, minutes, seconds].map(n => String(n).padStart(2, '0')).join(':');
  return { str, num: hours * 3600 + minutes * 60 + seconds };
}


export function hasProperties(object: unknown, properties: string | string[], returnMissing = false): boolean | string[] {
  if(typeof properties === 'string') properties = [properties];
  const missingProperties: string[] = [];

  for(const property of properties) {
    const levels = property.split('.');
    let tempObj: { [key: string]: unknown } = object as { [key: string]: unknown };
    let missing = false;
    for(let i = 0; i < levels.length; i++) {
      if(typeof tempObj !== 'object' || tempObj === null) {
        missing = true;
        break;
      }
      if(levels[i] in tempObj) {
        tempObj = tempObj[levels[i]] as { [key: string]: unknown };
      } else {
        missing = true;
        break;
      }
    }
    if(missing && returnMissing) missingProperties.push(property);
    else if(missing) return false;
  }
  if(returnMissing) {
    return missingProperties;
  }
  return true;
}


export interface TimeConverterReturn {
  str: string;
  num: number;
}
