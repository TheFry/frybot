import { ChatInputCommandInteraction, SlashCommandBuilder } from 'discord.js';
import { control } from '../queue-songs';

const DEBUG = process.env['DEBUG'] === '1';

function execute(interaction: ChatInputCommandInteraction) {
  return control(interaction, 'unpause', 'Unpausing queue');
}

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-unpause' : 'unpause'}`)
  .setDescription('Unpause the queue');

module.exports = { data: command, execute };
