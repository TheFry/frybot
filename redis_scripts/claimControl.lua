-- Peeking leaves the command available during worker shutdown. Only remove
-- the exact event we peeked, and remember the winner across a lost reply.
local inbox, winner = unpack(KEYS)
local raw, attempt, expires = unpack(ARGV)
local now = redis.call('TIME')
local remaining = tonumber(expires) - (now[1] * 1000 + math.floor(now[2] / 1000))
if remaining <= 0 then
  redis.call('LREM', inbox, -1, raw)
  return 0
end
if redis.call('GET', winner) == attempt then return 1 end
if redis.call('LREM', inbox, -1, raw) == 0 then return 0 end
redis.call('SET', winner, attempt, 'PX', remaining)
return 1
