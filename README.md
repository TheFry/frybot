# frybot

A distributed discord music bot system

## Why would you need multiple bots?

One Discord bot **account** can join one voice channel per guild at a time. It can play in several guilds at once, but playing in three channels in the same guild requires three bot accounts. Joining another channel in that guild [moves the existing connection](https://docs.discord.com/developers/topics/voice-connections).

A bot account is not the same as a worker **process**. The current deployment runs each voice bot separately. A voice manager can instead run multiple Discord clients in one process, one per account. Use a distinct [voice connection group](https://discordjs.dev/docs/packages/voice/main/JoinVoiceChannelOptions%3AInterface) per account for both joining and looking up connections. Groups keep the clients separate inside the process; they do not change Discord's per-account limit.

## Valkey development and cutover

Use stock Valkey (tested with 9.2.2); the JSON module is not required.
Set `VALKEY_URL` using a `redis://` or `rediss://` URL for ioredis.
`REDIS_URL` is a fallback for existing configuration, not a data migration.
Use a **disposable** instance for integration tests:

```sh
VALKEY_URL=redis://127.0.0.1:6379 npm test -- --runInBand --selectProjects integration e2e
```

All processes must switch together. Keys and playback notifications use a
new `frybot:v2:` namespace. Drain existing playlists and clip jobs first;
this version neither imports nor deletes old data. Do not run both versions
against the same Discord accounts.

The current workers still use the original queue protocol with plain strings.
The new `PlaylistRepository` is tested separately until the manager takes
over. Do not write to both stores. Each mutation needs a unique operation ID
and the expected revision. On a transport retry reuse both. A duplicate
returns the latest snapshot, not a command to start playback again. Receipts
expire after an hour; a stale revision still cannot mutate the queue.
A conflict requires a fresh decision, not an automatic retry. Batches are
limited to 100 items and the pending playlist to 1,000.

## Architecture

Frybot is a discord bot system primarily used to play music (stay tuned for new features). The system is composed of a group of individual discord bots working together to provide music in multiple channels at the same time. 

<p style="text-align: center">
  <img src="doc/img/architecture.png"
     alt="Markdown Monster icon"
     style="text-align: center; margin: 10px;" />
</p>

### Interaction Processor

The interaction processor handles all user interaction. It waits for ChatInputCommand interactions, processes user input, and adds any jobs to the appropriate queue in Valkey for future processing. The processor also internally stores all interactions for 15 minutes (this is a discord limit). It watches Valkey for any responses from other bots and uses the stored interactions to forward the response to discord.

#### List of commands:

- `/play` - Adds a song to the channel's queue for voicebots to process.
- `/play-many` - Adds a list of youtube links to the channel's queue for voicebots to process.
- `/stop` - Sends a signal to Valkey which triggers the voicebot to stop and delete the queue.
- `/pause` - Sends a signal to Valkey which pauses the voicebot.
- `/unpause` - Sends a signal to Valkey which unpauses the voicebot.
- `/skip` - Sends a signal to Valkey which triggers the voicebot to skip to the next song.
- `/replay` - Sends a signal to Valkey which triggers the voicebot to either replay the current song when it is complete or replay the last played song if nothing is playing.
- `/clip` - Select a YouTube video, then enter a start time (SS, MM:SS or HH:MM:SS) and a positive duration of at most 60 seconds. The bot returns an MP3 of that selection.

Only the requester can use the search buttons or submit the associated forms.
For playback, stay in the original voice channel until the songs are queued.
Direct links for `/clip` and `/play-many` must be YouTube watch or youtu.be links
with an 11-character video ID.

#### Command processor configuration

Set `DC_TOKEN`, `DC_CLIENT`, `YT_TOKEN` and `G_ID` before starting the processor.
Registration switches are opt-in: `DEPLOY=1` registers guild commands,
`GLOBAL=1` targets global registration instead, and **`DELETE=1` clears both
guild and global commands** before any deployment. Other values leave each
switch off. `LOG_LEVEL=0` silences logging; levels 1–3 enable errors, warnings
and debug messages respectively.

### Voice Bots

Voice bots watch Valkey for discord channels that have an active queue but no voice bot playing music. This type of channel will be referred to as an ***open channel***. Bots use Valkey to coordinate the reservation of open channels amongst themselves. A channel that has an active voice connection is called a ***reserved channel***. Only one bot connects to a channel at a time.

Each bot can reserve multiple channels (as long as they're in separate guilds - [See here](#why-would-you-need-multiple-bots)), and will watch those channels for queued music. If there is a song in the queue, the bot will download the required audio data and stream it to discord. This is currently done using youtube, but the aim is to make this modular enough to switch youtube out with whatever media provider a user wants. Bots will clean up audio resources if a queue has been empty for a configurable amount of time.

Voice bots are subscribed to stop and skip command events, so Valkey will trigger a function in the voice bot to handle this when the command is sent to the interaction processor.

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

With the integration Valkey service running, set `YT_DOWNLOAD_TEST_ID` to
a short, accessible test video you have permission to use and run
`npm run test:integration -- --runInBand`. This exercises yt-dlp and FFmpeg
without a Data API key. Set `YT_TOKEN` separately for live metadata tests.


Run a single audio download from the production image on the worker network
without Discord credentials, Valkey, a Data API key or a deployment. From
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
