import { ChatInputCommandInteraction, SlashCommandBuilder } from 'discord.js';
import { control } from '../queue-songs';

const DEBUG = process.env['DEBUG'] === '1';

function execute(interaction: ChatInputCommandInteraction) {
  return control(interaction, 'pause', 'Pausing queue');
}

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-pause' : 'pause'}`)
  .setDescription('Pause the queue');

module.exports = { data: command, execute };
