// Run inside the production image, without bot credentials or a Redis service.
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { download } = require('./built/helpers/youtube.js');

async function main() {
  const id = process.argv[2];
  if (!/^[\w-]{11}$/.test(id || '')) throw new Error('Expected an 11-character video ID');
  const version = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }).trim();
  const ejs = version('python3', ['-c', 'import shutil,sys; sys.path.insert(0,shutil.which("yt-dlp")); import yt_dlp_ejs; print(yt_dlp_ejs.version)']);
  console.log('Node', process.version, 'yt-dlp', version('yt-dlp', ['--version']), 'EJS', ejs);
  const dir = mkdtempSync(join(tmpdir(), 'frybot-smoke-'));
  const path = join(dir, 'sample');
  try {
    const stream = await download(id, path);
    stream.destroy();
    const pcm = execFileSync('ffmpeg', [
      '-v', 'error', '-xerror', '-i', path + '.mp3', '-map', '0:a:0',
      '-t', '1', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1',
    ], { timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (!pcm.length) throw new Error('No audio decoded');
    console.log('PASS: decoded', pcm.length, 'bytes of PCM');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(err => {
  // The helper logs only classified errors. Never print a subprocess or raw stderr.
  console.error('FAIL:', err.code || err.message.split('\n')[0]);
  process.exitCode = 1;
});
