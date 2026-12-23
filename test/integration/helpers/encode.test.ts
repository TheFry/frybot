import { expect, it } from '@jest/globals';
import { createAudioResource, StreamType } from '@discordjs/voice';
import { execFileSync } from 'child_process';
import { Readable } from 'stream';
import { encodePlayback } from '../../../src/voice_bot/encode';

it('delivers a second of audio to the Discord demuxer without native Node Opus', async () => {
  const wav = execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-f', 'wav', 'pipe:1',
  ]);
  const res = createAudioResource(encodePlayback(Readable.from([wav])), { inputType: StreamType.OggOpus });
  let count = 0;
  for await(const packet of res.playStream) if(packet.length) count++;
  expect(count).toBeGreaterThanOrEqual(50);
  expect(count).toBeLessThanOrEqual(51);
});
