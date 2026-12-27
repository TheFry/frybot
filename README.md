# frybot

A Discord music and clipping service with a central command processor, grouped voice clients and Valkey.

## Why would you need multiple bots?

One Discord bot **account** can join one voice channel per guild at a time. It can play in several guilds at once, but playing in three channels in the same guild requires three bot accounts. Joining another channel in that guild [moves the existing connection](https://docs.discord.com/developers/topics/voice-connections).

A bot account is not the same as a worker **process**. The voice manager runs multiple Discord clients in one process, one per account. Use a distinct [voice connection group](https://discordjs.dev/docs/packages/voice/main/JoinVoiceChannelOptions%3AInterface) per account for both joining and looking up connections. Groups keep the clients separate inside the process; they do not change Discord's per-account limit.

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

## Architecture

```text
Discord commands → interaction processor → Valkey command stream → voice manager
                             │                                      │
                             │                               playback sessions
                             │                                      │
                             │                              AudioProvider → FFmpeg → Discord
                             ↓
                      clip job stream → clip worker → response stream
                             ↑                              │
                             └──── interaction processor ←──┘
```

The processor handles Discord interactions and sends commands with stable
interaction IDs. A manager handles one ordered stream partition. It applies
changes before acknowledging, reads pending commands first, and rejects
expired requests. A timeout is not confirmation of failure; check playback
before issuing another skip. Each playlist stores complete track descriptions
and the current item, not audio bytes. A restarted manager restarts the
current track from the beginning, not the previous playback position.

Each guild may use each available voice identity once. A channel has one
session; a short mutex serializes transitions, not downloads. A revision
check and expiring operation receipts protect retries. A separate generation
distinguishes attempts even when replaying the same track. Playback retries
transient errors but skips permanent failures. The YouTube provider supplies
source audio to FFmpeg for 15% volume Ogg Opus playback.

- `/play`, `/play-many`: append or insert next; batches commit atomically
  (up to 100 songs, 64 KiB command and 1,000 pending songs).
- `/pause`, `/unpause`, `/skip`, `/replay`, `/stop`: operate on the
  requester's voice channel. Stop clears the current item and pending list.
- `/clip`: produce a bounded MP3 attachment in a separate worker. Valkey
  Streams provide retry and reclaim, not exactly-once external delivery.
  Keep one interaction processor: live Discord interactions are in RAM,
  and outstanding replies cannot be delivered after its restart.

See [deployment and local tests](container/README.md) for configuration,
scaling, recovery and cutover requirements.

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
