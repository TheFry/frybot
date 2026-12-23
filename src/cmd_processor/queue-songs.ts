import { FREE_CHANNELS_KEY, WATCHED_CHANNELS_KEY } from '../helpers/common';
import { logConsole, LogType } from '../helpers/logger';
import { addSong, PlaylistEntry } from '../helpers/playlist';
import { redisClient } from '../helpers/redis';

export async function queueSongs(channelId: string, guildId: string, entries: PlaylistEntry[], next = false) {
  let added = 0;
  try {
    if(!redisClient) throw new Error('Redis unavailable');
    await redisClient.setnx(`discord:channel:${channelId}:guild-id`, guildId);
    const errors = await addSong(channelId, entries, next);
    added = entries.length - errors.length;

    // Enqueue before checking the reservation: a stopping bot can release it
    // after an early check and miss a song that isn't visible yet.
    if(added > 0) {
      await redisClient.checkIfWatched(WATCHED_CHANNELS_KEY, FREE_CHANNELS_KEY, channelId);
    }
  } catch(err) {
    logConsole({ msg: `Queue error for channel ${channelId} - ${err}`, type: LogType.Error });
    if(added > 0) {
      return { added, warning: 'Could not notify the voice bot; playback may be delayed.' };
    }
  }
  return { added, warning: '' };
}
