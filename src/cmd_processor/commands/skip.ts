import { SlashCommandBuilder } from 'discord.js';
import { playbackControl } from '../playback-control';

const DEBUG = process.env['DEBUG'] === '1';
const execute = playbackControl('skip');

const command = new SlashCommandBuilder()
  .setName(`${DEBUG ? 'dev-skip' : 'skip'}`)
  .setDescription('Skip to the next track');

module.exports = { data: command, execute };
