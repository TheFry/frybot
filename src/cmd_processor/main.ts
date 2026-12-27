import loadCommands from '../helpers/load-commands';
import { Client, Collection, GatewayIntentBits, Interaction } from 'discord.js';
import { checkVars, DiscordClient, INTERACTION_QUEUE_KEY } from '../helpers/common';
import { addInteraction, deliverResponse, DiscordResponse } from '../helpers/interactions';
import { newClient as newRedisClient } from '../helpers/redis';
import { dequeue } from '../helpers/message_queue';
import { LogType, logConsole } from '../helpers/logger';

checkVars();
const DC_TOKEN = process.env['DC_TOKEN'] || '';
const DC_CLIENT = process.env['DC_CLIENT'] || '';
const G_ID = process.env['G_ID'] || '';

const client: DiscordClient = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] }) as DiscordClient;


client.login(DC_TOKEN)
  .catch((err) => { 
    logConsole({ msg: `${err}`, type: LogType.Error });
    process.exit(1);
  });


client.once('clientReady', async () => {
  logConsole({ msg: 'Client logged in!' });
  try {
    await newRedisClient();
    client.commands = new Collection();
    await loadCommands(client, DC_TOKEN, DC_CLIENT, '../cmd_processor/commands', G_ID);
  } catch(err) {
    logConsole({ msg: `Command processor startup failed: ${err}`, type: LogType.Error });
    process.exit(1);
  }
  client.on('interactionCreate', handleInteraction);
  void respond();
});


async function handleInteraction(interaction: Interaction) {
  if (!interaction.isChatInputCommand()) return;
  await addInteraction(interaction);
  const interactionClient = interaction.client as DiscordClient;
  const command = interactionClient.commands.get(interaction.commandName);

  if (!command) {
    await interaction.reply('Command not registered!');
    return;
  }

  try {
    await command.execute(interaction);
  } catch (error) {
    logConsole({ msg: `${error}`, type: LogType.Error });
    const errMsg = { content: 'There was an error while executing this command!', ephemeral: true };
    try {
      if(interaction.replied) {
        await interaction.editReply(errMsg); 
      } else {
        await interaction.reply(errMsg);
      }
    } catch(err) {
      logConsole({ msg: `Error trying to send error ??? - ${err}`, type: LogType.Error });
    }
  }
}


async function respond() {
  const watch = true;

  while(watch) {
    const res = (await dequeue(INTERACTION_QUEUE_KEY, 1, 0))[0];
    if(res && res.error) {
      logConsole({ msg: `Error dequeueing from interaction queue - ${res.error}`, type: LogType.Error });
      continue;
    }

    if(!res.message) {
      logConsole({ msg: 'Error dequeueing from interaction queue - no message object', type: LogType.Error });
      continue;
    }

    try {
      await deliverResponse(res.message as DiscordResponse);
    } catch(err) {
      logConsole({ msg: `Interaction reply error - ${err}`, type: LogType.Error });
    }
  }
}
