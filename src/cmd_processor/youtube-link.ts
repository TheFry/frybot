// Extract only the video ID; never forward the submitted URL to the worker.
export function videoId(url: URL | null): string | null {
  if(!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  let id: string | null = null;
  if(url.hostname === 'youtu.be') {
    id = url.pathname.slice(1);
  } else if(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.hostname)
    && url.pathname === '/watch' && url.searchParams.getAll('v').length === 1) {
    id = url.searchParams.get('v');
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}
