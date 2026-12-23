import { basename, join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import { MEDIA_DIR } from './common';
import { logConsole, LogType } from './logger';
import { rmSync } from 'fs';
import { BaseInteraction, Snowflake } from 'discord.js';

export interface DiscordResponse {
  interactionId: Snowflake
  content?: string;
  files?: string [];
}

interface Interactions {
  [interaction: Snowflake]: BaseInteraction;
}

const INTERACTION_TIMEOUT = 1000 * 825; // Discord interactions expire after 900 seconds. This gives us 25s of padding
export const interactions: Interactions = {  };


// Add interaction to the list. Set a timeout for removal of the interaction from list when it is no longer available in discord
export async function addInteraction(interaction: BaseInteraction) {
  interactions[interaction.id] = interaction;
  const timeout = Math.max(0, interaction.createdTimestamp + INTERACTION_TIMEOUT - Date.now());
  setTimeout((interactionId: Snowflake) => { delete interactions[interactionId]; }, timeout, interaction.id);
}

function isClipFile(file: unknown): file is string {
  return typeof file === 'string' && /^[\w-]{11}\.mp3$/.test(basename(file))
    && file === join(MEDIA_DIR, basename(file));
}

export async function deliverResponse({ content, files = [], interactionId }: DiscordResponse) {
  if (!interactionId || !content || !Array.isArray(files) || !files.every(isClipFile)) {
    throw new Error('Invalid interaction response');
  }

  // The response has already been removed from Redis. Keep attachments until
  // delivery succeeds, the interaction expires or the final attempt fails.
  try {
    for(let attempt = 0; ; attempt++) {
      const interaction = interactions[interactionId];
      if (!interaction || !(interaction.isChatInputCommand() || interaction.isModalSubmit())) return;
      try {
        await interaction.editReply({ content, files });
        return;
      } catch(err) {
        if(attempt >= 2) throw err;
        await delay(250 * 2 ** attempt);
      }
    }
  } finally {
    for(const file of files) {
      try {
        rmSync(file, { force: true });
      } catch {
        logConsole({ msg: 'Could not remove clip attachment', type: LogType.Error });
      }
    }
  }
}
