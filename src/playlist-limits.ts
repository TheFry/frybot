// Shared by the interaction processor and voice manager. Validate before serving.
export function readPlaylistLimits(env: NodeJS.ProcessEnv) {
  function limit(name: string, ceiling: number, minimum = 1) {
    const raw = env[name];
    if(raw === undefined) return ceiling;
    if(!/^[1-9]\d*$/.test(raw) || Number(raw) < minimum || Number(raw) > ceiling)
      throw new Error(`Invalid ${name}: expected an integer from ${minimum} to ${ceiling}`);
    return Number(raw);
  }
  const batch = limit('MAX_PLAYLIST_IMPORT', 1000);
  const queue = limit('MAX_QUEUE_TRACKS', 5000);
  if(queue < batch) throw new Error('MAX_QUEUE_TRACKS must accommodate MAX_PLAYLIST_IMPORT');
  return {
    batch, queue,
    bytes: limit('MAX_COMMAND_BYTES', 512 * 1024, 1024),
    pending: limit('MAX_PENDING_COMMANDS', 256),
  };
}

export const limits = readPlaylistLimits(process.env);
