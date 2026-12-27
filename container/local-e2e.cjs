// No Discord login, API keys, media downloads or external connections.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const { Readable } = require('node:stream');
const { newClient } = require('./built/helpers/redis');
const { sendCommand, consumeCommands } = require('./built/storage/CommandStream');
const { PlaylistRepository } = require('./built/storage/PlaylistRepository');
const { acquireLease } = require('./built/voice_bot/lease');
const { PlaybackSession } = require('./built/voice_bot/PlaybackSession');
const { EventEmitter } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const memory = key => readFileSync('/sys/fs/cgroup/memory.' + key, 'utf8').trim();
const timeout = setTimeout(() => { console.error('Timed out'); process.exit(1); }, 30000);
async function run() {
  assert.equal(process.getuid(), 1000);
  console.log('memory.max', memory('max'));
  assert.equal(Number(memory('max')), 1536 * 1024 * 1024);
  const client = await newClient();
  const lease = await acquireLease(client, 0, () => process.exit(1));
  const abort = new AbortController();
  const pcm = execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','sine=duration=1','-f','wav','-']);
  const packets = [0,0,0];
  const sessions = packets.map((_, id) => {
    const player = Object.assign(new EventEmitter(), {
      state: {status:'idle'}, stop() {},
      play(resource) { resource.playStream.on('data', () => packets[id]++); },
    });
    return new PlaybackSession({guildId:'7',channelId:String(id),player,onIdle(){},
      repository:new PlaylistRepository(client,String(id),'7',lease),
      provider:{ async createStream() { return Readable.from([pcm]); } }});
  });
  const reader = consumeCommands(client, 0, cmd => sessions[Number(cmd.channelId)].handle(cmd), abort.signal);
  const send = (id,type) => sendCommand(client,{guildId:'7',channelId:String(id),interactionId:type+id,type,
    tracks:type==='play' ? [{id:String(id),title:'tone',audio:{type:'youtube',videoId:'fixture'}}] : undefined});
  for(const result of await Promise.all(sessions.map((_,i)=>send(i,'play')))) assert.match(result,/Queued/);
  for(let i=0;i<100 && packets.some(n => n<50);i++) await sleep(50);
  assert.ok(packets.every(n=>n>=50), String(packets));
  assert.match(await send(1,'stop'),/Stopped/);
  assert.deepEqual((await PlaylistRepository.active(client)).map(s=>s.channelId).sort(),['0','2']);
  abort.abort();
  await reader;
  sessions.forEach(s=>s.close());
  await lease.release();
  client.disconnect();
  console.log('PASS: Opus packets',packets,'memory.peak',memory('peak'),memory('events'));
}
run().then(()=>clearTimeout(timeout)).catch(e=>{console.error(e);process.exit(1);});
