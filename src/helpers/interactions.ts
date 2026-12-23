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

export async function deliverResponse({ content, files = [], interactionId }: DiscordResponse) {
  if (!interactionId || !content || !Array.isArray(files) || !files.every(file => typeof file === 'string')) {
    throw new Error('Invalid interaction response');
  }
  const interaction = interactions[interactionId];
  if (!interaction || !(interaction.isChatInputCommand() || interaction.isModalSubmit())) return;

  await interaction.editReply({ content, files });
  for (const file of files) {
    rmSync(file, { force: true });
  }
}
