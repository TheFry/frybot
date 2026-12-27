import { ChatInputCommandInteraction, SlashCommandBuilder } from 'discord.js';
import { control } from '../queue-songs';

const DEBUG = process.env['DEBUG'] === '1';

function execute(interaction: ChatInputCommandInteraction) {
  return control(interaction, 'replay', 'Replaying...');
}

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-replay' : 'replay'}`)
  .setDescription('Replay the current song after it ends, or if no song is playing, play the last played song.');

module.exports = { data: command, execute };
