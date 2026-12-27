import { SlashCommandBuilder, 
  ActionRowBuilder, 
  ButtonBuilder, 
  ButtonStyle, 
  ComponentType, 
  ChatInputCommandInteraction, 
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  ModalSubmitInteraction,
  ButtonInteraction,
  ModalMessageModalSubmitInteraction } from 'discord.js';

import { videoId } from '../youtube-link';
import * as yt from '../../helpers/youtube';
import { enqueue } from '../../helpers/message_queue';
import { addInteraction } from '../../helpers/interactions';
import { CLIP_QUEUE_KEY, ClipJob, MAX_CLIP_SECONDS, timeConverter, TimeConverterReturn } from '../../helpers/common';
import { randomBytes } from 'crypto';
import { logConsole, LogType } from '../../helpers/logger';

const YT_TOKEN = process.env['YT_TOKEN'] as string;
const DEBUG = process.env['DEBUG'] === '1';
const MODAL_TITLE_LENGTH = 45;

interface ModalData {
  startTime: TimeConverterReturn;
  duration: number;
  interaction: ModalMessageModalSubmitInteraction;
}

async function getModalData(interaction: ButtonInteraction, videoData: yt.YTSearchResult): Promise<ModalData | null> {
  const startTimeId = 'startTime';
  const durationId = 'duration';
  const modalId = randomBytes(16).toString('hex');

  
  // Show trim modal
  const videoName = videoData.name;

  const modal = new ModalBuilder()
    .setTitle(videoName.length <= MODAL_TITLE_LENGTH ? videoName : `${videoName.slice(0, MODAL_TITLE_LENGTH - 4 )} ...`)
    .setCustomId(modalId);
  
  const startTimeInput = new TextInputBuilder()
    .setCustomId(startTimeId)
    .setLabel('Enter trim start time with format HH:MM:SS')
    .setValue('00:00:00')
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  const durationInput = new TextInputBuilder()
    .setCustomId(durationId)
    .setLabel(`Duration in seconds (max ${MAX_CLIP_SECONDS})`)
    .setValue('5')
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(startTimeInput), 
    new ActionRowBuilder<TextInputBuilder>().addComponents(durationInput)
  );
  
  const modalFilter = (event: ModalSubmitInteraction) =>
    event.customId === modalId && event.user.id === interaction.user.id;
  let submission: ModalMessageModalSubmitInteraction;
  await interaction.showModal(modal);
  try {
    submission = await interaction.awaitModalSubmit({ time: 600_000, filter: modalFilter }) as ModalMessageModalSubmitInteraction;
  } catch {
    await interaction.editReply({ content: 'Timeout waiting for input', components: [] });
    return null;
  }
  
  const startTime = timeConverter(submission.fields.getTextInputValue(startTimeId));
  const duration = Number(submission.fields.getTextInputValue(durationId));
  if(!startTime) {
    await submission.update({ content: 'Enter a valid start time (HH:MM:SS).', components: [] });
    return null;
  }
  if(!Number.isFinite(duration) || duration <= 0 || duration > MAX_CLIP_SECONDS) {
    await submission.update({ content: `Enter a positive clip duration of at most ${MAX_CLIP_SECONDS} seconds.`, components: [] });
    return null;
  }
  await submission.update({ content: 'Trimming Video...', components: [] });
  addInteraction(submission);
  return { startTime, duration, interaction: submission };
}


async function getSelection(interaction: ChatInputCommandInteraction, query: string): Promise<[yt.YTSearchResult, ButtonInteraction] | null> {
  const url = URL.parse(query);
  let videos: yt.YTSearchResult[];
  if(url) {
    const id = videoId(url);
    if(!id) {
      await interaction.reply('That is not a valid youtube video link.');
      return null;
    }
    videos = [{ id, name: `https://youtube.com/watch?v=${id}`, type: 'video' }];
  } else {
    await interaction.reply({ content: `Searching youtube for ${query}` });
    videos = await yt.search(query, 5, 'video', YT_TOKEN);
    if(!videos.length) {
      await interaction.editReply('Failed to query youtube');
      return null;
    }
  }

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId('select').setLabel('Select Video').setStyle(ButtonStyle.Success)
  );
  if(!url) {
    row.addComponents(new ButtonBuilder().setCustomId('next').setLabel('Next Video').setStyle(ButtonStyle.Secondary));
  }
  row.addComponents(new ButtonBuilder().setCustomId('cancel').setLabel('Cancel').setStyle(ButtonStyle.Danger));
  const preview = (video: yt.YTSearchResult) => ({
    content: `https://www.youtube.com/watch?v=${video.id}`, components: [row],
  });
  const first = preview(videos[0]);
  const message = url ? await interaction.reply(first) : await interaction.editReply(first);
  for(let i = 0; i < videos.length; i++) {
    let button: ButtonInteraction;
    try {
      button = await message.awaitMessageComponent({
        time: 120_000, componentType: ComponentType.Button,
        filter: event => event.user.id === interaction.user.id,
      });
    } catch {
      await interaction.editReply({ content: 'Timeout waiting for input', components: [] });
      return null;
    }
    if(button.customId === 'select') return [videos[i], button];
    if(button.customId !== 'next') {
      await button.update({ content: '#cancelled', components: [] });
      return null;
    }
    if(i + 1 < videos.length) {
      await button.update(preview(videos[i + 1]));
    } else {
      await button.update({ content: 'No video selected. Try a different search or use a direct url', components: [] });
    }
  }
  return null;
}


async function execute(interaction: ChatInputCommandInteraction): Promise<void> {
  const q = interaction.options.getString('query')?.trim();
  if(!q) {
    await interaction.reply('Enter a search query or YouTube video link.');
    return;
  }
  const result = await getSelection(interaction, q);
  if(!result) return;
  const [selection, modalInteraction] = result;
  // showModal must be the first response to the button, before any message edits.
  const modalData = await getModalData(modalInteraction, selection);
  if(!modalData) return;
  const job: ClipJob = {
    video: selection,
    startTime: modalData.startTime.str,
    duration: modalData.duration,
    interactionId: modalData.interaction.id
  };
  
  const res = (await enqueue(CLIP_QUEUE_KEY, [job]))[0];
  const pushed = res?.status?.listPush;
  if(res?.error || res?.status?.jsonSet !== 'OK' || typeof pushed !== 'number' || pushed < 1) {
    logConsole({ msg: 'Error adding clip job to the processing queue', type: LogType.Error });
    await modalData.interaction.editReply('Failed adding clip job to the processing queue.');
  }
}


const command = new SlashCommandBuilder()
  .setName(DEBUG ? 'dev-clip' : 'clip')
  .setDescription('Clip a youtube video')
  .addStringOption(option => 
    option.setName('query')
      .setDescription('Youtube search query OR video url')
      .setRequired(true)
  );

module.exports = { data: command, execute };