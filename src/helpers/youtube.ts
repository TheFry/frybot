import { limits } from '../playlist-limits';
import { ChildProcess, spawn } from 'child_process';
import { mkdtemp, open, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { LogType, logConsole } from './logger';
import { PassThrough, Readable } from 'stream';

const SEARCH_ENDPOINT = 'https://www.googleapis.com/youtube/v3/search';
const VIDEO_ENDPOINT = 'https://www.googleapis.com/youtube/v3/videos';
const PLAYLIST_ENDPOINT = 'https://www.googleapis.com/youtube/v3/playlistItems';
const MAX_RESULTS = 250;
const MAX_PER_PAGE = 50;    // Upper bound on results returned in a single youtube api requ
const YT_DLP_CMD = 'yt-dlp';

export interface YTSearchResult {
  name: string;
  id: string;
  type: 'video' | 'playlist';
}

interface Thumbnails {
  [key: string]: {
    url: string;
    width: number;
    height: number;
  };
}

interface PageInfo {
  totalResults: number;
  resultsPerPage: number;
}

interface SearchResource {
  kind: 'youtube#searchResult';
  etag: string;
  id: {
    kind: string;
    videoId?: string;
    channelId?: string;
    playlistId?: string;
  };
  snippet: {
    publishedAt: Date;
    channelId: string;
    title: string;
    description: string;
    thumbnails: Thumbnails;
    channelTitle: string;
    liveBroadcastContent: string;
  };
}

interface VideoResource {
  kind: 'youtube#video';
  etag: string;
  id: string;
  snippet: {
    publishedAt: Date;
    channelId: string;
    title: string;
    description: string;
    thumbnails: Thumbnails;
    channelTitle: string;
    tags: string[];
    categoryId: string;
    liveBroadcastContent: string;
    defaultLanguage: string;
    localized: {
      title: string;
      description: string;
    }
    defaultAudioLanguage: string;
  };
}

interface PlaylistItemResource {
  kind: 'youtube#playlistItem';
  etag: string;
  id: string;
  snippet: {
    publishedAt: Date;
    channelId: string;
    title: string;
    description: string;
    thumbnails: Thumbnails;
    channelTitle: string;
    videoOwnerChannelTitle: string;
    videoOwnerChannelId: string;
    playlistId: string;
    position: number;
    resourceId: {
      kind: string;
      videoId: string;
    };
  };
  contentDetails: {
    videoId: string;
    startAt: string;
    endAt: string;
    note: string;
    videoPublishedAt: Date;
  };
  status: {
    privacyStatus: string;
  };
}

interface SearchListResponse {
  kind: 'youtube#searchListResponse';
  etag: string;
  nextPageToken?: string;
  prevPageToken: string;
  regionCode: string;
  pageInfo: PageInfo
  items: SearchResource[];
}

interface VideoListResponse {
  kind: 'youtube#videoListResponse';
  etag: string;
  nextPageToken: string;
  prevPageToken: string;
  pageInfo: PageInfo
  items: VideoResource[];
}

interface PlaylistItemListResponse {
  kind: 'youtube#playlistItemListResponse';
  etag: string;
  nextPageToken: string;
  prevPageToken: string;
  pageInfo: PageInfo;
  items: PlaylistItemResource[];
}

type YouTubeResponse = SearchListResponse | VideoListResponse | PlaylistItemListResponse;

async function request(endpoint: string, params: Record<string, string | number | undefined>): Promise<YouTubeResponse | void> {
  const url = new URL(endpoint);
  for(const [name, value] of Object.entries(params)) {
    if(value !== undefined) url.searchParams.set(name, String(value));
  }

  let status: number | undefined;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if(response.ok) {
      const data = await response.json() as YouTubeResponse;
      if(Array.isArray(data?.items)) return data;
    } else {
      status = response.status;
      await response.body?.cancel();
    }
  } catch {
    // Never log the request URL, exception or response body: they can contain credentials.
  }
  const hint = status === 403 ? ' (check API enablement, key restrictions and quota)' : '';
  logConsole({
    msg: `YouTube Data API ${status ? `HTTP ${status}` : 'request failed'}${hint}`,
    type: LogType.Error,
  });
}


export async function search(query: string, count: number, type: 'video' | 'playlist', key: string, strict = false): Promise<YTSearchResult[]> {
  const results: YTSearchResult[] = [];
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  const limit = Math.min(count, MAX_RESULTS);
  const maxResults = Math.min(limit, MAX_PER_PAGE);
  let pageToken: string | undefined;

  // Bound quota use even if the API keeps emitting tokens for sparse pages.
  for(let page = 0; page < Math.ceil(limit / MAX_PER_PAGE); page++) {
    const data = await request(SEARCH_ENDPOINT, {
      q: query, key, type, part: 'snippet', maxResults, pageToken,
    }) as SearchListResponse | undefined;
    if(!data) {
      if(strict) throw new Error('YouTube search unavailable');
      return [];
    }

    for(const item of data.items) {
      const id = type === 'video' ? item.id.videoId : item.id.playlistId;
      if(!id || seenIds.has(id)) continue;
      seenIds.add(id);
      results.push({ name: item.snippet.title, id, type });
      if(results.length >= limit) return results;
    }

    pageToken = data.nextPageToken;
    if(!pageToken || seenTokens.has(pageToken)) break;
    seenTokens.add(pageToken);
  }
  return results;
}


export async function list(ids: string[], type: 'video' | 'playlist', key: string): Promise<YTSearchResult[]> {
  const results: YTSearchResult[] = [];
  const maxIds = 50;
  const endpoint = type === 'video' ? VIDEO_ENDPOINT : PLAYLIST_ENDPOINT;
  
  while(ids.length > 0) {
    let data = await(request(endpoint , {
      id: ids.splice(0, maxIds).join(','),
      key,
      type: type,
      part: 'snippet',
    }));

    if(data) data = data as VideoListResponse | PlaylistItemListResponse;
    else return [];

    for(const item of data.items)  {
      results.push({
        name: item.snippet.title,
        id: item.id,
        type: type
      });
    }
  }
  return results;
}


// Reject the whole import on a failed page. Bound quota use even for
// long or cyclic lists of page tokens.
export async function playlistToVideos(playlistId: string, key: string): Promise<YTSearchResult[]> {
  const results: YTSearchResult[] = [];
  const limit = limits.batch;
  const seen = new Set<string>();
  let entries = 0;
  let pageToken: string | undefined;

  for(let page = 0; page < Math.ceil(limit / MAX_PER_PAGE); page++) {
    const data = await request(PLAYLIST_ENDPOINT, {
      playlistId, key, part: 'snippet,status', maxResults: MAX_PER_PAGE, pageToken,
    }) as PlaylistItemListResponse | undefined;
    if(!data || data.pageInfo?.totalResults > limit || data.items.length > MAX_PER_PAGE) return [];

    entries += data.items.length;
    if(entries > limit) return [];
    for(const item of data.items) {
      const title = item?.snippet?.title;
      const id = item?.snippet?.resourceId?.videoId;
      if(item?.status?.privacyStatus === 'private' || typeof title !== 'string' || !title.trim()
        || (!item.snippet.videoOwnerChannelId && /^(private|deleted) video$/i.test(title))
        || typeof id !== 'string' || !/^[\w-]{11}$/.test(id)) continue;
      results.push({ name: title, id, type: 'video' });
    }
    pageToken = data.nextPageToken;
    if(pageToken === undefined) return results;
    if(entries >= limit || typeof pageToken !== 'string' || !pageToken || seen.has(pageToken)) return [];
    seen.add(pageToken);
  }
  return [];
}


// Voice playback still uses Discord's FFmpeg/volume pipeline. Avoid an extra
// lossy MP3 encode first. Use a private directory so retries cannot resume
// another track's partial file or overwrite a stream that's still playing.
export async function downloadPlayback(songId: string, guildId: string, signal?: AbortSignal): Promise<Readable> {
  const dir = await mkdtemp(join(tmpdir(), 'frybot-audio-'));
  try {
    return await runDownloader(songId, join(dir, basename(guildId) + '.audio'), true, signal);
  } finally {
    // The Linux worker can unlink an open file; its descriptor stays readable.
    await rm(dir, { recursive: true, force: true });
  }
}

export function download(songId: string, path?: string, signal?: AbortSignal): Promise<Readable> {
  return runDownloader(songId, path ? path + '.mp3' : '-', false, signal);
}

async function runDownloader(songId: string, outputPath: string, playback: boolean, signal?: AbortSignal): Promise<Readable> {
  signal?.throwIfAborted();
  const group = !!signal && process.platform !== 'win32';
  let downloadProcess: ChildProcess;
  let stderr = '';
  const args = [
    '--ignore-config', '--no-remote-components', '--js-runtimes', 'node',
    // The playback loop owns retries; don't multiply them inside yt-dlp.
    '--retries', '0', '--fragment-retries', '0', '--extractor-retries', '0',
    '--abort-on-unavailable-fragments',
    ...(playback ? ['-f', 'bestaudio[acodec=opus][ext=webm]/bestaudio/best']
      : ['-x', '--audio-format', 'mp3']),
    '--force-overwrites',
    '--no-playlist',
    '--output', outputPath,
    `https://www.youtube.com/watch?v=${songId}`
  ];

  try {
    downloadProcess = spawn(YT_DLP_CMD, args, { stdio: ['ignore', outputPath === '-' ? 'pipe' : 'ignore', 'pipe'], timeout: 60000, detached: group });
  } catch(err) {
    logConsole({ msg: `ytdl error while downloading: ${err}` });
    throw(err);
  }

  // yt-dlp may be running FFmpeg or a JS solver. Stop the entire isolated
  // process group on Linux and wait for close before reusing the output path.
  if(signal) {
    const cancel = () => {
      if(group && downloadProcess.pid) {
        try {
          process.kill(-downloadProcess.pid, 'SIGKILL');
        } catch(err) {
          if((err as NodeJS.ErrnoException).code !== 'ESRCH') downloadProcess.kill('SIGKILL');
        }
      } else {
        downloadProcess.kill('SIGKILL');
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    downloadProcess.once('close', () => signal.removeEventListener('abort', cancel));
  }

  downloadProcess.stderr?.on('data', (data) => {
    stderr = (stderr + data.toString()).slice(-8192);
  });

  // Never forward raw stderr: it can contain signed media URLs.
  const failure = (code: number | null) => {
    const reasons: string[] = [];
    if (/HTTP (?:Error )?403/i.test(stderr)) reasons.push('YouTube media HTTP 403');
    const rateLimited = /HTTP (?:Error )?429|too many requests/i.test(stderr);
    if (rateLimited) reasons.push('HTTP 429 rate limited');
    if (/PO[ +_-]?Token|proof of origin/i.test(stderr)) reasons.push('PO token warning');
    if (/challenge|javascript runtime|signature solving/i.test(stderr)) reasons.push('YouTube challenge failed (check Node and yt-dlp-ejs)');
    if (/private video|video unavailable|sign in|confirm your age/i.test(stderr)) reasons.push('video unavailable or sign-in required');
    if (/postprocessing:|ERROR: ffmpeg/i.test(stderr)) reasons.push('FFmpeg processing failed');
    const transient = /timed? out|timeout|connection reset|temporary failure|HTTP (?:Error )?5\d\d/i.test(stderr) || downloadProcess.killed;
    const retryable = reasons.length === 0 && !!transient;
    if (retryable) reasons.push('timeout or temporary network failure');
    return Object.assign(new Error(['yt-dlp exited with code ' + code, ...reasons].join(': ')), {
      retryable, rateLimited,
    });
  };

  if(outputPath === '-') {
    if (!downloadProcess.stdout) {
       throw new Error('No stdout from yt-dlp process');
    }
    
    // stdout can end before the process reports a failed download. Keep the
    // consumer pending until close, even if some audio was already delivered.
    const output = new PassThrough();
    downloadProcess.stdout.pipe(output, { end: false });
    downloadProcess.stdout.once('error', err => output.destroy(err));
    downloadProcess.once('error', err => output.destroy(err));
    downloadProcess.once('close', code => {
      if (signal?.aborted) output.destroy(signal.reason);
      else if (code !== 0) output.destroy(failure(code));
      else output.end();
    });
    return output;
  }

  return new Promise((resolve, reject) => {
    downloadProcess.on('error', (err) => {
      reject(err);
    });

    downloadProcess.on('close', async (code) => {
      if(signal?.aborted) {
        reject(signal.reason);
      } else if(code !== 0) {
        const error = failure(code);
        logConsole({ msg: error.message, type: LogType.Error });
        reject(error);
      } else {
        try {
          const f = await open(outputPath, 'r');
          const stream = f.createReadStream();
          resolve(stream);
        } catch(err) {
          logConsole({ msg: `Error creating read stream for ${outputPath} - ${err}`, type: LogType.Error });
          reject(err);
        }
      }
    });
  });
}
