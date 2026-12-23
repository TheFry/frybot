import { SlashCommandBuilder } from 'discord.js';
import { playbackControl } from '../playback-control';

const DEBUG = process.env['DEBUG'] === '1';
const execute = playbackControl('pause');

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-pause' : 'pause'}`)
  .setDescription('Pause the queue');

module.exports = { data: command, execute };
