import { expect, it } from '@jest/globals';
import { readPlaylistLimits } from '../../src/playlist-limits';

it('validates all limits at startup', () => {
  expect(readPlaylistLimits({})).toEqual({ batch: 1000, queue: 5000, bytes: 524288, pending: 256 });
  expect(readPlaylistLimits({
    MAX_PLAYLIST_IMPORT: '123', MAX_QUEUE_TRACKS: '456', MAX_COMMAND_BYTES: '65536', MAX_PENDING_COMMANDS: '42',
  })).toEqual({ batch: 123, queue: 456, bytes: 65536, pending: 42 });
  for(const env of [
    { MAX_PLAYLIST_IMPORT: '1001' }, { MAX_PLAYLIST_IMPORT: '1.5' }, { MAX_QUEUE_TRACKS: '5001' },
    { MAX_QUEUE_TRACKS: '999' }, { MAX_COMMAND_BYTES: '524289' }, { MAX_COMMAND_BYTES: '0' },
    { MAX_PENDING_COMMANDS: '257' }, { MAX_PENDING_COMMANDS: '' },
  ]) expect(() => readPlaylistLimits(env)).toThrow(/MAX_/);
});
