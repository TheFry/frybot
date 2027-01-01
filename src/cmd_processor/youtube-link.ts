const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);

function isWebLink(url: URL | null): url is URL {
  return !!url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.port;
}

// Extract only IDs; never forward the submitted URL to the worker.
export function videoId(url: URL | null): string | null {
  if(!isWebLink(url)) return null;
  let id: string | null = null;
  if(url.hostname === 'youtu.be') {
    id = url.pathname.slice(1);
  } else if(youtubeHosts.has(url.hostname) && url.pathname === '/watch' && url.searchParams.getAll('v').length === 1) {
    id = url.searchParams.get('v');
  }
  return id && /^[\w-]{11}$/.test(id) ? id : null;
}

// A shared watch link with a list parameter means the entire playlist.
export function playlistId(url: URL): string | null {
  if(!isWebLink(url)) return null;
  const playlistPage = youtubeHosts.has(url.hostname) && /^\/playlist\/?$/.test(url.pathname);
  if(!playlistPage && !videoId(url)) return null;
  const ids = url.searchParams.getAll('list');
  return ids.length === 1 && /^[\w-]{1,128}$/.test(ids[0]) ? ids[0] : null;
}
