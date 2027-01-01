import type { ChatInputCommandInteraction } from 'discord.js';
import { logConsole, LogType } from '../helpers/logger';
import { redisClient } from '../helpers/redis';
import { sendCommand, VoiceCommand } from '../storage/CommandStream';

export async function requestVoice(command: VoiceCommand): Promise<string> {
  try {
    if(!redisClient) throw new Error('Valkey unavailable');
    return await sendCommand(redisClient, command);
  } catch {
    logConsole({ msg: 'Voice command transport failed', type: LogType.Error });
    return 'Could not confirm voice command. Check playback before retrying.';
  }
}

export function queueSongs(channelId: string, guildId: string, interactionId: string,
  videos: { id: string; name: string }[], next = false) {
  return requestVoice({
    type: next ? 'next' : 'play', channelId, guildId, interactionId,
    tracks: videos.map((video, index) => ({
      id: interactionId + ':' + index,
      title: video.name,
      audio: { type: 'youtube', videoId: video.id },
    })),
  });
}

export async function control(interaction: ChatInputCommandInteraction,
  type: Exclude<VoiceCommand['type'], 'play' | 'next'>, progress: string) {
  await interaction.reply(progress);
  const member = interaction.inCachedGuild() ? interaction.member : null;
  const channelId = member?.voice.channelId;
  if(!channelId) {
    await interaction.editReply('You need to be in a voice channel to run this command');
    return;
  }
  const result = await requestVoice({ type, channelId, guildId: member.guild.id, interactionId: interaction.id });
  await interaction.editReply(result);
}
