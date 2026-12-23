import { SlashCommandBuilder } from 'discord.js';
import { playbackControl } from '../playback-control';

const DEBUG = process.env['DEBUG'] === '1';
const execute = playbackControl('replay');

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-replay' : 'replay'}`)
  .setDescription('Replay the current song after it ends, or if no song is playing, play the last played song.');

module.exports = { data: command, execute };
