import { ChatInputCommandInteraction, SlashCommandBuilder } from 'discord.js';
import { control } from '../queue-songs';

const DEBUG = process.env['DEBUG'] === '1';

function execute(interaction: ChatInputCommandInteraction) {
  return control(interaction, 'stop', 'Clearing the queue');
}

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-stop' : 'stop'}`)
  .setDescription('Stop music player');

module.exports = { data: command, execute };
