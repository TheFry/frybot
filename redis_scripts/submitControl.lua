-- KEYS: watched set, free list, song queue, channel control inbox
-- ARGV: channel id, operation, encoded event, inbox expiry (seconds)
local event = cjson.decode(ARGV[3])
local seen = KEYS[4] .. ':seen:' .. event.interactionId
local previous = redis.call('GET', seen)
if previous then return previous end
local now = redis.call('TIME')
local remaining = event.expires - (now[1] * 1000 + math.floor(now[2] / 1000))
if remaining <= 0 then return 'expired' end
local function finish(status)
  redis.call('SET', seen, status, 'PX', math.max(remaining, ARGV[4] * 1000))
  return status
end

local permits = KEYS[3] .. ':replays'
local watched = redis.call('SISMEMBER', KEYS[1], ARGV[1])
local count = redis.call('LLEN', KEYS[3])
if ARGV[2] == 'stop' then
  -- Linearize with enqueue and reservation. Never drain again at the worker:
  -- /play may have added new songs while the bot was connecting or stopping.
  for _, uuid in ipairs(redis.call('LRANGE', KEYS[3], 0, -1)) do
    redis.call('DEL', KEYS[3] .. '-entry:' .. uuid)
  end
  redis.call('DEL', KEYS[3], KEYS[4], permits)
  redis.call('LREM', KEYS[2], 0, ARGV[1])
  if watched == 0 and count > 0 then return finish('cleared') end
end
if watched == 0 and count == 0 then return finish('absent') end
-- A replay can already be in the worker when stop clears its inbox.
-- Give it a single-use permit that stop can revoke atomically.
if ARGV[2] == 'replay' then
  redis.call('HSET', permits, event.interactionId, event.expires)
  redis.call('EXPIRE', permits, ARGV[4])
end
redis.call('LPUSH', KEYS[4], ARGV[3])
redis.call('EXPIRE', KEYS[4], ARGV[4])
return finish('queued')
