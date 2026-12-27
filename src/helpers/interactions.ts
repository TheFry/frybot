import { basename, join } from 'node:path';
import { constants, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { BaseInteraction, Snowflake } from 'discord.js';
import { MEDIA_DIR } from './common';
import { logConsole, LogType } from './logger';

export interface DiscordResponse {
  interactionId: Snowflake;
  content?: string;
  files?: string[];
}

export const INTERACTION_TIMEOUT = 825_000; // 75 seconds before Discord expiry.
export const interactions: Record<Snowflake, BaseInteraction> = Object.create(null);

export async function addInteraction(interaction: BaseInteraction) {
  interactions[interaction.id] = interaction;
  const timeout = Math.max(0, interaction.createdTimestamp + INTERACTION_TIMEOUT - Date.now());
  setTimeout(() => { delete interactions[interaction.id]; }, timeout);
}

export function isClipFile(file: unknown): file is string {
  return typeof file === 'string' && /^clip-v2-[\w-]{22}\.mp3$/.test(basename(file))
    && file === join(MEDIA_DIR, basename(file));
}

export function cleanupResponse(response: unknown) {
  const files = (response as DiscordResponse | null)?.files;
  if(!Array.isArray(files)) return;
  for(const file of files) {
    if(!isClipFile(file)) continue;
    try {
      rmSync(file, { force: true });
    } catch {
      logConsole({ msg: 'Could not remove clip attachment', type: LogType.Error });
    }
  }
}

async function attachment(file: string) {
  // Never let a symlink on the shared volume redirect Discord to another file.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if(!stat.isFile() || stat.size > 10 * 1024 * 1024) throw new Error('Invalid clip attachment');
    return { attachment: await handle.readFile(), name: basename(file) };
  } finally {
    await handle.close();
  }
}

export async function deliverResponse(response: unknown) {
  const { interactionId, content, files = [] } = response as DiscordResponse;
  if(typeof interactionId !== 'string' || !interactionId || typeof content !== 'string' || !content
    || !Array.isArray(files) || files.length > 1 || !files.every(isClipFile)) {
    throw new Error('Invalid interaction response');
  }
  const interaction = interactions[interactionId];
  if(!interaction || !(interaction.isChatInputCommand() || interaction.isModalSubmit())) return;

  // Replace, don't append, attachments on a replay after an ambiguous HTTP result.
  await interaction.editReply({ content, attachments: [], files: await Promise.all(files.map(attachment)) });
  delete interactions[interactionId];
}
