import { newClient } from '../helpers/redis';
import { LogType, logConsole } from '../helpers/logger';
import { ClipStreams } from '../storage/ClipStreams';
import { processClipJob, sweepClips } from './clip';

async function main() {
  const client = await newClient();
  await sweepClips();
  setInterval(sweepClips, 300_000).unref();
  await new ClipStreams(client, 'jobs').watch(processClipJob);
}

void main().catch(() => {
  logConsole({ msg: 'Clip worker startup failed', type: LogType.Error });
  process.exit(1);
});
