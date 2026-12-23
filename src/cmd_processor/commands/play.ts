import { SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  ChatInputCommandInteraction,
  ButtonComponent} from 'discord.js';

import { decode } from 'html-entities';
import * as yt from '../../helpers/youtube';
import { PlaylistEntry } from '../../helpers/playlist';
import { queueSongs } from '../queue-songs';

const YT_TOKEN = process.env['YT_TOKEN'] as string;
const MAX_BTN_TEXT = 80;
const DEBUG = process.env['DEBUG'] === '1';

async function getSelection(interaction: ChatInputCommandInteraction, q: string): Promise<Array<string | null>> {
  const searchData: yt.YTSearchResult [] = await yt.search(q, 5, 'video', YT_TOKEN);
  if(searchData.length === 0) {
    await interaction.editReply('No YouTube results. Try another search or try again later.');
    return [null, null];
  }

  const rows: ActionRowBuilder<ButtonBuilder> [] = [];
  searchData.forEach((result: yt.YTSearchResult) => {
    let label = result.name.length > MAX_BTN_TEXT ? `${result.name.slice(0, MAX_BTN_TEXT - 4)} ...` : result.name;
    label = decode(label, { level: 'all' });
    rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
      [ new ButtonBuilder()
        .setCustomId(`${result.id}`)
        .setLabel(`${label}`)
        .setStyle(ButtonStyle.Primary)
      ]
    ));
  });

  const message = await interaction.editReply({content: 'Pick a song', components: rows });
  let choice;
  try {
    choice = await message.awaitMessageComponent({
      time: 30_000, componentType: ComponentType.Button,
      filter: button => button.user.id === interaction.user.id && searchData.some(video => video.id === button.customId),
    });
  } catch {
    await interaction.editReply({ content: 'Timeout waiting for input', components: [] });
    return [null, null];
  }
  const btn = choice.component as ButtonComponent;
  if(!btn.label) return [null, null];
  await choice.update({ content: `Adding ${btn.label} to queue...`, components: [] });
  return [choice.customId, btn.label];
}


async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
  const q = interaction.options.getString('query')?.trim();
  if(!q) {
    await interaction.reply('Enter a song to search for.');
    return;
  }
  const next = interaction.options.getBoolean('next') || false;
  const member = interaction.inCachedGuild() ? interaction.member : null;
  const channelId = member?.voice.channelId;
  await interaction.reply({ content: `Searching youtube for ${q}` });
  
  if(!channelId) {
    await interaction.editReply('You must be in a voice channel to play music!');
    return;
  }
  
  const [songId, songName] = await getSelection(interaction, q);
  if(!songId || !songName) return;
  
  // GuildMember.voice reads the current voice state, not the original snapshot.
  if(member.voice.channelId !== channelId) {
    await interaction.editReply({ content: 'Your voice channel changed. Run /play again.', components: [] });
    return;
  }
  const entry: PlaylistEntry = {
    youtubeVideoId: songId,
    youtubeVideoTitle: songName,
    interactionId: interaction.id
  };

  const { added, warning } = await queueSongs(channelId, member.guild.id, [entry], next);
  let content = added ? `Added ${songName} to queue` : `Error adding ${songName} to queue.`;
  if(warning) content += `. ${warning}`;
  await interaction.editReply({ content, components: [] });
}

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-play' : 'play'}`)
  .setDescription('Play a song')
  .addStringOption(option => 
    option.setName('query')
      .setDescription('The song to search for')
      .setRequired(true)
  )
  .addBooleanOption(option => 
    option.setName('next')
      .setDescription('Play the song next')
      .setRequired(false)
  );

module.exports = { data: command, execute };