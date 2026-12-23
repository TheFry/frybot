import { describe, expect, it, jest } from '@jest/globals';
import { EventEmitter, once } from 'events';
import { PassThrough, Readable } from 'stream';
import { buffer } from 'stream/consumers';
import { spawn } from 'child_process';
import { encodePlayback } from '../../../src/voice_bot/encode';
jest.mock('child_process', () => ({ spawn: jest.fn() }));

function fixture() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null as number | null,
    signalCode: null, kill: jest.fn(),
  });
  jest.mocked(spawn).mockReturnValueOnce(child as never);
  return child;
}

describe('voice encoder', () => {
  it('requests 20ms Opus and applies volume before encoding', async () => {
    const child = fixture();
    const result = buffer(encodePlayback(Readable.from(['input'])));
    expect(spawn).toHaveBeenCalledWith('ffmpeg', expect.arrayContaining(['volume=0.15','libopus','20','ogg']), expect.anything());
    child.stdout.end('encoded');
    await once(child.stdout, 'end');
    child.exitCode = 0;
    child.emit('close', 0);
    expect((await result).toString()).toBe('encoded');
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('kills the encoder when the consumer stops', async () => {
    const child = fixture();
    const input = new PassThrough();
    const output = encodePlayback(input);
    output.destroy();
    await once(output,'close');
    expect(input.destroyed).toBe(true);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it.each(['spawn','input','stdout','exit'])('propagates %s failure', async source => {
    const child = fixture();
    const input = new PassThrough();
    const result = buffer(encodePlayback(input));
    const err = new Error('failure');
    if(source === 'exit') child.emit('close', 1);
    if(source === 'spawn') child.emit('error', err);
    if(source === 'input') input.destroy(err);
    if(source === 'stdout') child.stdout.destroy(err);
    await expect(result).rejects.toThrow(/failure|failed/);
  });
});
