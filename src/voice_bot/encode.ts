import { spawn } from 'child_process';
import { pipeline, Readable, PassThrough } from 'stream';

// Discord expects 20 ms stereo Opus packets. Apply the existing playback
// volume before encoding, so the player only has to demux the Ogg stream.
export function encodePlayback(input: Readable): Readable {
  const child = spawn('ffmpeg', [
    '-nostdin', '-v', 'error', '-i', 'pipe:0', '-map', '0:a:0',
    '-af', 'volume=0.15', '-ar', '48000', '-ac', '2',
    '-c:a', 'libopus', '-frame_duration', '20', '-f', 'ogg', 'pipe:1',
  ], { stdio: ['pipe', 'pipe', 'ignore'] });
  const output = new PassThrough();
  child.stdout.pipe(output, { end: false });
  child.stdout.once('error', err => output.destroy(err));
  child.once('error', err => output.destroy(err));
  child.once('close', code => {
    if(code === 0) output.end();
    else output.destroy(new Error('Playback encoder failed'));
  });
  output.once('close', () => {
    if(child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    input.destroy();
  });
  pipeline(input, child.stdin, err => {
    if(err) output.destroy(err);
  });
  return output;
}
