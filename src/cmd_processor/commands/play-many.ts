import { ActionRowBuilder, 
  ChatInputCommandInteraction,
  GuildMember,
  ModalBuilder,
  ModalMessageModalSubmitInteraction,
  ModalSubmitInteraction,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle } from 'discord.js';
  
import { randomBytes } from 'crypto';
import * as yt from '../../helpers/youtube';
import { queueSongs } from '../queue-songs';
import { LogType, logConsole } from '../../helpers/logger';

const DEBUG = process.env['DEBUG'] === '1';
const YT_TOKEN = process.env['YT_TOKEN'] as string;

async function getModalData(interaction: ChatInputCommandInteraction) {
  const modalId = await randomBytes(16).toString('hex');
  const linksId = await randomBytes(16).toString('hex');

  const modal = new ModalBuilder()
    .setTitle('Play Multiple Songs')
    .setCustomId(modalId);
  
  const linkInput = new TextInputBuilder()
    .setLabel('Youtube Links (One per line)')
    .setStyle(TextInputStyle.Paragraph)
    .setRequired(true)
    .setCustomId(linksId);

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(linkInput)
  );
  
  const modalFilter = (interaction: ModalSubmitInteraction) => interaction.customId === modalId; 
  let submission: ModalMessageModalSubmitInteraction;
  await interaction.showModal(modal);
  try {
    submission = await interaction.awaitModalSubmit({ time: 600_000, filter: modalFilter }) as ModalMessageModalSubmitInteraction;
  } catch(err) {
    logConsole({ msg: `${err}`, type: LogType.Error });
    return null;
  }
  
  await submission.reply('Verifying Links...');
  const badLinks: Array<string> = [];
  const links = submission.fields.getTextInputValue(linksId).split('\n').filter(link => {
    let url: URL | null = null;
    try {
      url = new URL(link);
    } catch { 
      // URL is verified below
    }

    if(url && url.hostname === 'www.youtube.com' && url.pathname === '/watch' && url.searchParams.get('v')) return true;
    badLinks.push(link);
    return false;
  });

  if(links.length === 0) {
    await submission.editReply('No valid links provided');
    return null;
  }

  const ids = links.map(link => new URL(link).searchParams.get('v') as string);
  const invalid = badLinks.length ? `Invalid Links: ${badLinks.length} skipped.\n` : '';
  return { ids, submission, invalid };
}


async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
  const member = interaction.member as GuildMember;
  const channelId = member.voice.channelId;
  
  if(!channelId) {
    await interaction.reply('You must be in a voice channel to play music!');
    return;
  }

  const data = await getModalData(interaction);
  if(!data) return;
  const { ids, submission, invalid } = data;
  const requested = ids.length; // yt.list consumes the ID array in batches.
  const videos = await yt.list(ids, 'video', YT_TOKEN);
  if(videos.length === 0) {
    await submission.editReply(`${invalid}No videos found. Check the links or try again later.`);
    return;
  }

  const entries = videos.map(vid => ({
    youtubeVideoId: vid.id,
    youtubeVideoTitle: vid.name,
    interactionId: interaction.id
  }));
  const { added, warning } = await queueSongs(channelId, member.guild.id, entries);
  let status = added ? `Queued ${added} of ${requested} songs.` : 'Error adding songs';
  if(warning) status += ` ${warning}`;
  await submission.editReply(invalid + status);
}

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-play-many' : 'play-many'}`)
  .setDescription('Play audio from a list of youtube links');

module.exports = { data: command, execute };
