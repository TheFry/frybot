import ffmpeg from 'fluent-ffmpeg';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'fs';
import { readdir, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClipJob, MEDIA_DIR, MAX_CLIP_SECONDS, timeConverter } from '../helpers/common';
import * as yt from '../helpers/youtube';
import { DiscordResponse, isClipFile } from '../helpers/interactions';
import { LogType, logConsole } from '../helpers/logger';

function cleanup(path: string, recursive = false) {
  try {
    rmSync(path, { force: true, recursive });
  } catch {
    logConsole({ msg: 'Could not clean up clip files', type: LogType.Error });
  }
}

// Handles a worker crash or a lost reply to the atomic publish/ack script.
// Only the worker's own filenames, older than the full interaction lifetime.
export async function sweepClips() {
  try {
    for(const name of await readdir(MEDIA_DIR)) {
      const file = join(MEDIA_DIR, name);
      if(!isClipFile(file)) continue;
      const stat = await lstat(file).catch(() => undefined);
      if(stat?.isFile() && stat.mtimeMs < Date.now() - 900_000) cleanup(file);
    }
  } catch {
    logConsole({ msg: 'Could not scan clip directory', type: LogType.Error });
  }
}

export async function processClipJob(message: unknown, finalAttempt = false): Promise<DiscordResponse | void> {
  const interactionId = (message as Partial<ClipJob> | null)?.interactionId;
  if(typeof interactionId !== 'string' || !interactionId) {
    logConsole({ msg: 'Invalid clip job without an interaction ID', type: LogType.Error });
    return;
  }
  if(!validateClipJob(message)) {
    return { interactionId, content: `Invalid clip request. Check the start time and use a duration of at most ${MAX_CLIP_SECONDS} seconds.` };
  }
  try {
    return await clip(message);
  } catch(err) {
    if(!finalAttempt && (err as {retryable?: boolean}).retryable) throw err;
    return { interactionId, content: 'Error downloading or trimming audio.' };
  }
}

export async function clip(job: ClipJob): Promise<DiscordResponse> {
  const outputPath = join(MEDIA_DIR, 'clip-v2-' + randomBytes(16).toString('base64url') + '.mp3');
  const dir = mkdtempSync(join(tmpdir(), 'frybot-clip-'));
  let complete = false;
  try {
    const input = await yt.download(job.video.id, join(dir, 'input'), AbortSignal.timeout(65_000));
    try {
      await new Promise<void>((resolve, reject) => {
        ffmpeg(input, { timeout: 60 })
          .setStartTime(job.startTime)
          .setDuration(job.duration)
          .output(outputPath)
          .on('end', () => resolve())
          .on('error', reject)
          .run();
      });
    } finally {
      input.destroy();
    }
    complete = true;
    return { interactionId: job.interactionId, content: 'Here is your file', files: [outputPath] };
  } finally {
    cleanup(dir, true);
    if(!complete) cleanup(outputPath);
  }
}

export function validateClipJob(message: unknown): message is ClipJob {
  const job = message as ClipJob;
  return !!(job && Number.isFinite(job.duration) && job.duration > 0 && job.duration <= MAX_CLIP_SECONDS
    && typeof job.interactionId === 'string' && job.interactionId
    && typeof job.startTime === 'string' && timeConverter(job.startTime)?.str === job.startTime
    && typeof job.video?.id === 'string' && /^[\w-]{11}$/.test(job.video.id));
}
