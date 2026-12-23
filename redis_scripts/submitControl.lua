-- KEYS: watched set, free list, song queue, channel control inbox
-- ARGV: channel id, operation, encoded event, inbox expiry (seconds)
local watched = redis.call('SISMEMBER', KEYS[1], ARGV[1])
local count = redis.call('LLEN', KEYS[3])
if ARGV[2] == 'stop' then
  -- Linearize with enqueue and reservation. Never drain again at the worker:
  -- /play may have added new songs while the bot was connecting or stopping.
  for _, uuid in ipairs(redis.call('LRANGE', KEYS[3], 0, -1)) do
    redis.call('DEL', KEYS[3] .. '-entry:' .. uuid)
  end
  redis.call('DEL', KEYS[3], KEYS[4])
  redis.call('LREM', KEYS[2], 0, ARGV[1])
  if watched == 0 and count > 0 then return 'cleared' end
end
if watched == 0 and count == 0 then return 'absent' end
redis.call('LPUSH', KEYS[4], ARGV[3])
redis.call('EXPIRE', KEYS[4], ARGV[4])
return 'queued'
