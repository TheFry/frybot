import type { Readable } from 'node:stream';
import { downloadPlayback } from '../helpers/youtube';

export interface YouTubeRequest {
  type: 'youtube';
  videoId: string;
}

// Providers return source audio; the player owns cancellation and stream cleanup.
export interface AudioProvider<Request> {
  createStream(request: Request, signal: AbortSignal): Promise<Readable>;
}

export const youtubeProvider = (guildId: string): AudioProvider<YouTubeRequest> => ({
  createStream: (request, signal) => downloadPlayback(request.videoId, guildId, signal),
});
