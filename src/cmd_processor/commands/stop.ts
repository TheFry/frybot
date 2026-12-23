import { SlashCommandBuilder } from 'discord.js';
import { playbackControl } from '../playback-control';

const DEBUG = process.env['DEBUG'] === '1';
const execute = playbackControl('stop');

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-stop' : 'stop'}`)
  .setDescription('Stop music player');

module.exports = { data: command, execute };
