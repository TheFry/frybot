# frybot

A distributed discord music bot system

## Why would you need multiple bots?

Discord limits a user to one voice channel connection at a time. Bots are just users, so they're subjected to this restriction, which means they're limited to playing music in one channel at a time. However, because bots are added to each guild as a unique user, a single bot client can play music in 1 channel at a time per guild. 

We can get around this limitation by using multiple bots. For example, if we have 3 voice bots in the system, then we can play music in 3 channels at a time per guild. Voice bots coordinate via redis to reserve channels automatically, so adding more bots to the system is as simple as spinning up another docker container and connecting it up to redis. This also allows us to distribute bots across multiple servers using some sort of container orchestrator (Nomad or Kubernetes for example). 

## Architecture

Frybot is a discord bot system primarily used to play music (stay tuned for new features). The system is composed of a group of individual discord bots working together to provide music in multiple channels at the same time. 

<p style="text-align: center">
  <img src="doc/img/architecture.png"
     alt="Markdown Monster icon"
     style="text-align: center; margin: 10px;" />
</p>

### Interaction Processor

The interaction processor handles all user interaction. It waits for ChatInputCommand interactions, processes user input, and adds any jobs to the appropriate queue in redis for future processing. The processor also internally stores all interactions for 15 minutes (this is a discord limit). It watches redis for any responses from other bots and uses the stored interactions to forward the response to discord.   

#### List of commands:

- `/play` - Adds a song to the channel's queue for voicebots to process.
- `/play-many` - Adds a list of youtube links to the channel's queue for voicebots to process.
- `/stop` - Sends a signal to redis which triggers the voicebot to stop and delete the queue.
- `/pause` - Sends a signal to redis which pauses the voicebot.
- `/unpause` - Sends a signal to redis which unpauses the voicebot.
- `/skip` - Sends a signal to redis which triggers the voicebot to skip to the next song.
- `/replay` - Sends a signal to redis which triggers the voicebot to either replay the current song when it is complete or replay the last played song if nothing is playing.
- `/clip` - Clip a youtube video and return the audio. Useful for creating soundboard entries.

### Voice Bots

Voice bots watch redis for discord channels that have an active queue but no voice bot playing music. This type of channel will be referred to as an ***open channel***. Bots use redis to coordinate the reservation of open channels amongst themselves. A channel that has an active voice connection is called a ***reserved channel***. Only one bot connects to a channel at a time.

Each bot can reserve multiple channels (as long as they're in separate guilds - [See here](#why-would-you-need-multiple-bots)), and will watch those channels for queued music. If there is a song in the queue, the bot will download the required audio data and stream it to discord. This is currently done using youtube, but the aim is to make this modular enough to switch youtube out with whatever media provider a user wants. Bots will clean up audio resources if a queue has been empty for a configurable amount of time.

Playback controls use a per-channel Redis inbox and per-interaction acknowledgements.
**Upgrade the command processor and all voice workers together.** Stop the old
command processor first, stop the old workers, then start the new workers
before restarting command intake. Do not mix the previous Pub/Sub protocol
with the new inbox protocol. See [playback control delivery](doc/playback-controls.md)
for timeout, queue clearing and recovery semantics.

### FFMPEG Processor

This component is used for the `/clip` command to process video data. Having it as a separate component allows us to offload CPU intensive video processing somewhere else.


### Custom Components

This is a distributed application that uses queues, so theoretically custom components can do anything. They just need to properly interface with the queue system and register commands with the interaction processor.


## Notes

Constructive criticism is encouraged. 


### Diagnosing YouTube failures

A Data API 403 during search or metadata lookup is separate from a media
HTTP 403 during playback. Check key restrictions, API enablement and quota
for the former. For the latter, check video availability from the worker
network, then verify yt-dlp, its matching EJS package and Node. The image
pins the official Python zipapp (including the matching EJS solver). When
updating, verify the upstream release SHA-256 and bundled EJS version.
A PO token warning is a diagnostic clue, not proof of the reason for a 403.
Do not post API keys, cookies or signed media URLs in bug reports.

With the integration Redis service running, set `YT_DOWNLOAD_TEST_ID` to
a short, accessible test video you have permission to use and run
`npm run test:integration -- --runInBand`. This exercises yt-dlp and FFmpeg
without a Data API key. Set `YT_TOKEN` separately for live metadata tests.


Run a single audio download from the production image on the worker network
without Discord credentials, Redis, a Data API key or a deployment. From
the repository root (BuildKit required), using Blender's Big Buck Bunny:

```sh
docker build -f container/Dockerfile -t frybot:smoke .
docker run --rm frybot:smoke node smoke.cjs YE7VzlLtp-4
```

The check prints runtime versions and decodes up to one second of the
downloaded audio with FFmpeg. It exits nonzero on failure and removes its
temporary files. Use a short public video you have permission to download
if substituting another ID. A pass on another network doesn't verify the
worker's egress path.

### Voice worker ownership and recovery

Run only **one worker per Discord application ID**. Restart failed workers
with the same application ID. A worker recovers its own queued channels and
can adopt legacy reservations with no owner. It does not assume another
application is dead: there is no lease or automatic failover for a permanently
retired application. Recovery covers songs still in Redis, not a track already
dequeued for playback. Stop old workers before switching reservation protocols.

A worker waits with Redis 6.2+ `BLMOVE` without removing the notification;
the Lua claim then consumes it and records the owner atomically. Release
checks that owner, clears it, and requeues late arrivals. Failed connections
go to the back of the queue, with a five-second cooldown local to that
worker/channel so other workers and guilds can still make progress.
