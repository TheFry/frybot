import { ActionRowBuilder, 
  ChatInputCommandInteraction,
  ModalBuilder,
  ModalSubmitInteraction,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle } from 'discord.js';
  
import { randomBytes } from 'crypto';
import { videoId } from '../youtube-link';
import * as yt from '../../helpers/youtube';
import { queueSongs } from '../queue-songs';
import { LogType, logConsole } from '../../helpers/logger';

const DEBUG = process.env['DEBUG'] === '1';
const YT_TOKEN = process.env['YT_TOKEN'] as string;

async function getModalData(interaction: ChatInputCommandInteraction) {
  const modalId = randomBytes(16).toString('hex');
  const linksId = randomBytes(16).toString('hex');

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
  
  const modalFilter = (event: ModalSubmitInteraction) =>
    event.customId === modalId && event.user.id === interaction.user.id;
  let submission: ModalSubmitInteraction;
  await interaction.showModal(modal);
  try {
    submission = await interaction.awaitModalSubmit({ time: 600_000, filter: modalFilter });
  } catch(err) {
    logConsole({ msg: `${err}`, type: LogType.Error });
    return null;
  }
  
  await submission.reply('Verifying Links...');
  const ids: string[] = [];
  let badLinks = 0;
  for(const link of submission.fields.getTextInputValue(linksId).split('\n')) {
    if(!link.trim()) continue;
    const id = videoId(URL.parse(link.trim()));
    if(id) ids.push(id);
    else badLinks++;
  }

  if(ids.length === 0) {
    await submission.editReply('No valid links provided');
    return null;
  }

  const invalid = badLinks ? `Invalid Links: ${badLinks} skipped.\n` : '';
  return { ids, submission, invalid };
}


async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
  const member = interaction.inCachedGuild() ? interaction.member : null;
  const channelId = member?.voice.channelId;
  
  if(!channelId) {
    await interaction.reply('You must be in a voice channel to play music!');
    return;
  }

  const data = await getModalData(interaction);
  if(!data) return;
  const { ids, submission, invalid } = data;
  const changed = 'Your voice channel changed. Run /play-many again.';
  if(member.voice.channelId !== channelId) {
    await submission.editReply(changed);
    return;
  }
  const requested = ids.length; // yt.list consumes the ID array in batches.
  const videos = await yt.list(ids, 'video', YT_TOKEN);
  if(videos.length === 0) {
    await submission.editReply(`${invalid}No videos found. Check the links or try again later.`);
    return;
  }

  if(member.voice.channelId !== channelId) {
    await submission.editReply(changed);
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
