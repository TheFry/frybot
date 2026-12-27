import { ChatInputCommandInteraction, SlashCommandBuilder } from 'discord.js';
import { control } from '../queue-songs';

const DEBUG = process.env['DEBUG'] === '1';

function execute(interaction: ChatInputCommandInteraction) {
  return control(interaction, 'skip', 'Skipping Song');
}

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-skip' : 'skip'}`)
  .setDescription('Skip to the next track');

module.exports = { data: command, execute };
