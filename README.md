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
  (up to 1,000 songs, 512 KiB command and 5,000 pending songs).
  For a playlist, paste a full YouTube URL into `/play query:`, for example
  `https://www.youtube.com/playlist?list=PLAYLIST_ID`. A YouTube watch or
  youtu.be link with `list=` also queues the entire playlist from the start;
  remove `list=` to use the normal single-song picker. Set `next:true` to
  insert the batch next, preserving order and repeats. Private/deleted
  entries are skipped. Inaccessible playlists, failed page requests and
  playlists over 1,000 entries add nothing.
- `/pause`, `/unpause`, `/skip`, `/replay`, `/stop`: operate on the
  requester's voice channel. Stop clears the current item and pending list.
- `/clip`: produce a bounded MP3 attachment in a separate worker. Valkey
  Streams provide retry and reclaim, not exactly-once external delivery.
  Keep one interaction processor: live Discord interactions are in RAM,
  and outstanding replies cannot be delivered after its restart.

See [deployment and local tests](container/README.md) for configuration,
scaling, recovery and cutover requirements.

### Optional private music API

The command processor opens **no HTTP listener by default**. To allow a
trusted voice adapter in the same network namespace, set these variables
on the processor and restart it:

- `FRYBOT_API_PORT`: a local TCP port such as `8787`. Unset it to disable.
- `FRYBOT_API_TOKEN`: an independent random shared secret. Generate at
  least 32 random bytes and encode as hex or base64url; inject it privately
  into both processes. Never reuse a Discord or YouTube credential.
- `FRYBOT_API_SPEAKER_IDS`: comma-separated Discord user IDs permitted
  to control playback. The existing `G_ID` restricts the API to one guild.

Invalid settings or a failed bind stop startup. The listener binds only to
`127.0.0.1`. Do not publish or proxy the port: the bearer token authenticates
the adapter, **not** the human speaker. Only the trusted adapter may supply
speaker, guild and channel IDs, from Discord rather than transcribed text.
The processor fetches the non-bot member and voice state from Discord for
each call, and checks again after song lookup before enqueueing.

Send `POST /v1/commands` with `Authorization: Bearer <token>`,
`Content-Type: application/json` and at most 4 KiB of UTF-8 JSON. Example
using synthetic IDs:

```json
{
  "requestId": "d90ba3ad-923e-4b56-893d-83f91361ca43",
  "guildId": "111",
  "channelId": "222",
  "speakerId": "333",
  "type": "play",
  "query": "instrumental jazz"
}
```

- `play` and `next` enqueue the first YouTube search result; `search`
  returns up to three titles without playing. These three require a
  nonblank query of at most 200 characters, with no control characters.
  Search terms go to YouTube; do not include secrets or full transcripts.
- `pause`, `unpause`, `skip`, `stop`, `replay`, `current` and `queue` take
  no query. Read-only status uses the stored playlist, not live audio:
  `current` reports the track and pause state, and `queue` the pending
  count and up to three upcoming titles in playback order.
- Responses contain `{"message":"..."}` for display or speech. Treat
  titles as untrusted text, not instructions. A 2xx acknowledges processing,
  not audible playback; the message can report a busy worker or timeout.
  Other responses indicate rejection, no result or service failure.
- Generate a new UUID for each intent. For transport retries, repeat the
  identical payload, including its UUID. The shared Valkey stream and
  playlist receipts deduplicate mutations for one hour, including across
  processor restarts. A retry can repeat the YouTube lookup. Never reuse
  an ID for different commands: the first submission wins. On an ambiguous
  timeout, check playback before issuing a new command.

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

### Playlist and command limits

Use the same environment on the interaction processor and voice manager.
These defaults are also hard ceilings; invalid settings fail startup.

- `MAX_PLAYLIST_IMPORT=1000`: maximum playlist entries (including unavailable
  videos) and tracks per command. Page budget is this limit divided by 50,
  rounded up. Unavailable items are skipped; a failed page aborts the import.
- `MAX_QUEUE_TRACKS=5000`: waiting tracks per channel, excluding the current
  track. Must be at least the batch limit. A batch that cannot fit adds nothing.
- `MAX_COMMAND_BYTES=524288`: serialized UTF-8 JSON bytes, minimum 1024.
  Titles are limited to 400 UTF-8 bytes each. Smaller byte budgets can reject
  a batch even if the track count fits.
- `MAX_PENDING_COMMANDS=256`: outstanding commands per partition. A separate
  16 MiB pending JSON budget excludes Valkey overhead. ACK and deletion release
  the payload reservation atomically. Retries use the original receipt.

Drain outstanding commands and upgrade consumers before producers. Do not mix
old and new workers or change limits with pending commands: older consumers
cannot decode the larger batches. Re-register slash commands if changing the
limit shown in Discord.
