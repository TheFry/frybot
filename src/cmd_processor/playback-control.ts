import { ChatInputCommandInteraction, GuildMember } from 'discord.js';
import { ChannelEvent } from '../helpers/common';
import { submitControl } from '../helpers/controls';
import { logConsole, LogType } from '../helpers/logger';

export function playbackControl(type: ChannelEvent['type']) {
  return async (interaction: ChatInputCommandInteraction): Promise<void> => {
    const channelId = (interaction.member as GuildMember | null)?.voice?.channelId;
    if(!channelId) {
      await interaction.reply('You need to be in a voice channel to run this command');
      return;
    }

    await interaction.reply(`Requesting /${type}…`);
    let result;
    try {
      result = await submitControl({ type, channelId, interactionId: interaction.id });
    } catch(err) {
      logConsole({ msg: `Playback control failed - ${err}`, type: LogType.Error });
      result = `Could not confirm /${type}. Please check playback.`;
    }
    await interaction.editReply(result);
  };
}
