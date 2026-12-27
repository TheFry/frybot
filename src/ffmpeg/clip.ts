import ffmpeg from 'fluent-ffmpeg';
import { randomBytes } from 'crypto';
import { INTERACTION_QUEUE_KEY, ClipJob, MEDIA_DIR, MAX_CLIP_SECONDS, timeConverter } from '../helpers/common';
import { enqueue } from '../helpers/message_queue';
import * as yt from '../helpers/youtube';
import type { DiscordResponse } from '../helpers/interactions';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { LogType, logConsole } from '../helpers/logger';

async function respond(message: DiscordResponse) {
  const [result] = await enqueue(INTERACTION_QUEUE_KEY, [message]);
  const pushed = result?.status?.listPush;
  if(result?.error || result?.status?.jsonSet !== 'OK' || typeof pushed !== 'number' || pushed < 1) {
    throw new Error('Could not queue clip response');
  }
}

function cleanup(path: string, recursive = false) {
  try {
    rmSync(path, { force: true, recursive });
  } catch {
    logConsole({ msg: 'Could not clean up clip files', type: LogType.Error });
  }
}

export async function processClipJob(message: unknown) {
  if(validateClipJob(message)) return clip(message);

  // Jobs queued before a rollout may exceed the new duration limit.
  const id = (message as Partial<ClipJob> | null)?.interactionId;
  if(typeof id === 'string' && id) {
    await respond({ interactionId: id, content: `Invalid clip request. Check the start time and use a duration of at most ${MAX_CLIP_SECONDS} seconds.` });
  } else {
    logConsole({ msg: 'Invalid clip job without an interaction ID', type: LogType.Error });
  }
}

export async function clip(job: ClipJob) {
  const { interactionId } = job;
  const outputPath = join(MEDIA_DIR, randomBytes(8).toString('base64url') + '.mp3');
  let dir: string | undefined;
  let handedOff = false;
  try {
    let input;
    try {
      dir = mkdtempSync(join(tmpdir(), 'frybot-clip-'));
      input = await yt.download(job.video.id, join(dir, 'input'));
    } catch(err) {
      await respond({ interactionId, content: 'Error downloading audio.' });
      throw err;
    }

    try {
      await new Promise<void>((resolve, reject) => {
        ffmpeg(input)
          .setStartTime(job.startTime)
          .setDuration(job.duration)
          .output(outputPath)
          .on('end', () => resolve())
          .on('error', reject)
          .run();
      });
    } catch(err) {
      await respond({ interactionId, content: 'Error trimming file.' });
      throw err;
    } finally {
      input.destroy();
    }

    await respond({ interactionId, content: 'Here is your file', files: [outputPath] });
    handedOff = true;
  } finally {
    if(dir) cleanup(dir, true);
    if(!handedOff) cleanup(outputPath);
  }
}

export function validateClipJob(message: unknown): message is ClipJob {
  const job = message as ClipJob;
  return !!(job && Number.isFinite(job.duration) && job.duration > 0 && job.duration <= MAX_CLIP_SECONDS
    && job.interactionId && typeof job.startTime === 'string' && timeConverter(job.startTime)?.str === job.startTime
    && job.video?.id);
}
