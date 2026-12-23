import { SlashCommandBuilder } from 'discord.js';
import { playbackControl } from '../playback-control';

const DEBUG = process.env['DEBUG'] === '1';
const execute = playbackControl('unpause');

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-unpause' : 'unpause'}`)
  .setDescription('Unpause the queue');

module.exports = { data: command, execute };
