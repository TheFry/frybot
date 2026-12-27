import { describe, expect, it } from '@jest/globals';
import { videoId } from '../../../src/cmd_processor/youtube-link';

describe('YouTube link validation', () => {
  it.each([
    'https://youtube.com/watch?v=abc-_567890&t=30',
    'https://www.youtube.com/watch?v=abc-_567890',
    'https://m.youtube.com/watch?v=abc-_567890',
    'https://music.youtube.com/watch?v=abc-_567890',
    'https://youtu.be/abc-_567890?si=example',
  ])('extracts only the video ID from %s', link => {
    expect(videoId(URL.parse(link))).toBe('abc-_567890');
  });

  it.each([
    'not a link',
    'ftp://youtube.com/watch?v=abc-_567890',
    'https://example.org@youtube.com/watch?v=abc-_567890',
    'https://user:pass@youtube.com/watch?v=abc-_567890',
    'https://youtube.com:8080/watch?v=abc-_567890',
    'https://youtube.com.example.org/watch?v=abc-_567890',
    'https://youtube.com/watch?v=abc-_567890&v=def-_567890',
    'https://youtube.com/watch?v=abc-_56789%26',
    'https://youtu.be/abc-_567890/other',
  ])('rejects %s', link => {
    expect(videoId(URL.parse(link))).toBeNull();
  });
});
