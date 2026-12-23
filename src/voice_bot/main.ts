import { setTimeout } from 'timers/promises';
import { Redis } from 'ioredis';
import { Client, GatewayIntentBits, Snowflake } from 'discord.js';
import { DiscordClient, CHANNEL_EVENT_KEY, ChannelEvent, WATCHED_CHANNELS_KEY, FREE_CHANNELS_KEY } from '../helpers/common';
import { newClient as newRedisClient } from '../helpers/redis';
import { VoiceBot, voicebotList, connectedGuilds } from './VoiceBot';
import { reservation } from './reservation';
import { LogType, logConsole } from '../helpers/logger';

const DC_TOKEN = process.env['DC_TOKEN'] || '';
export const client: DiscordClient = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] }) as DiscordClient;
const watchQueues = true;
// Buffer only for channels this worker is claiming, not every Pub/Sub message.
const starting = new Map<Snowflake, ChannelEvent[]>();


client.login(DC_TOKEN)
  .catch((err) => {
    logConsole({ msg: `${err}`, type: LogType.Error });
    process.exit(1);
  });


client.once('clientReady', async () => {
  logConsole({ msg: 'Client logged in!' });
  const redisClient = await newRedisClient();
  await watchChannelEvents(redisClient);
  void reserveChannels(redisClient);
});


// Watch redis for open queues. Try to reserve one
async function reserveChannels(redisClient: Redis) {
  logConsole({ msg: 'Looking for open channels...' });
  const botId = client.application!.id;
  const cooling = new Set<Snowflake>();

  const initChannel = async(channelId: Snowflake) => {
    let guildId;
    try {
      guildId = await redisClient.get(`discord:channel:${channelId}:guild-id`);
      if(!guildId) throw new Error('Missing guild ID');
      if(connectedGuilds[guildId]) throw new Error(`Already connected to guild ${guildId}`);
      voicebotList[channelId] = await VoiceBot.init({
        channelId,
        guildId,
        idleTimeout: 600,
        voiceAdapter: (await client.guilds.fetch(guildId)).voiceAdapterCreator
      });
    } catch(err) {
      logConsole({ msg: `Error creating VoiceBot for ${channelId} - ${err}`, type: LogType.Error });
      // Back off only this application/channel pair. Another worker may be
      // able to join this guild immediately; other guilds must not wait.
      cooling.add(channelId);
      globalThis.setTimeout(() => cooling.delete(channelId), 5000).unref();
      await reservation(redisClient, channelId, botId, 'retry');
      return;
    }

    connectedGuilds[guildId] = true;
    const bot = voicebotList[channelId] as VoiceBot;
    for(const event of starting.get(channelId) ?? []) bot.eventList.lpush(event);
    bot.readyForEvents = true;
    void bot.processEvents().catch(err => logConsole({ msg: `Channel events failed - ${err}`, type: LogType.Error }));
    // Do not block commands or other channel reservations behind yt-dlp.
    void bot.advance();
    logConsole({ msg: `Success! Watching channel ${channelId}` });
  };

  const tryChannel = async(channelId: Snowflake, action: 'recover' | 'claim') => {
    starting.set(channelId, []);
    try {
      if(await reservation(redisClient, channelId, botId, action)) await initChannel(channelId);
    } finally {
      starting.delete(channelId);
    }
  };

  const freeChannelsClient = redisClient.duplicate();
  freeChannelsClient.on('error', err => logConsole({ msg: `Redis freeChannelsClient error - ${err}`, type: LogType.Error }));
  let recover = true;
  while(watchQueues) {
    try {
      if(recover) {
        for(const channel of await redisClient.smembers(WATCHED_CHANNELS_KEY)) {
          if(!voicebotList[channel]) await tryChannel(channel, 'recover');
        }
        recover = false;
      }

      // Wait without removing the notification. A crash before the atomic
      // claim must not leave a nonempty queue with no owner or wakeup.
      const channelId = await freeChannelsClient.blmove(FREE_CHANNELS_KEY, FREE_CHANNELS_KEY, 'RIGHT', 'RIGHT', 0);
      if(!channelId) continue;
      if(cooling.has(channelId)) {
        await reservation(redisClient, channelId, botId, 'defer');
        await setTimeout(200); // avoid spinning if only unavailable channels remain
        continue;
      }
      await tryChannel(channelId, 'claim');
    } catch(err) {
      // The claim may have succeeded even if Redis lost its response. Never
      // blindly release another worker's reservation after a transport error.
      recover = true;
      logConsole({ msg: `Channel reservation error - ${err}`, type: LogType.Error });
      await setTimeout(1000);
    }
  }
}


async function watchChannelEvents(redisClient: Redis) {
  const subscriber = redisClient.duplicate();

  subscriber.on('message', async (channel, message) => {
    let event: ChannelEvent;
    try {
      event = JSON.parse(message) as ChannelEvent;
    } catch {
      logConsole({ msg: 'Channel event subscriber error - failed to parse message', type: LogType.Warn });
      return;
    }

    if(!event?.type || !event.channelId) {
      logConsole({ msg: `Channel event subscriber error - Invalid event\n${JSON.stringify(event, null, 2)}`, type: LogType.Warn });
      return;
    }

    const bot = voicebotList[event.channelId];

    if(bot?.readyForEvents) bot.eventList.lpush(event);
    else starting.get(event.channelId)?.push(event);
  });

  subscriber.on('error', (err) => {
    logConsole({ msg: `Channel event subscriber error - ${err}`, type: LogType.Error });
  });
  await subscriber.subscribe(CHANNEL_EVENT_KEY);
}
