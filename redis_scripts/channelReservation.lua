-- Keep the free notification, reservation and application ID in sync. Redis
-- serializes this script with /play's checkIfWatched and control submission.
local watched, free, owner, queue, controls = unpack(KEYS)
local channel, bot, action = unpack(ARGV)
local reserved = redis.call('SISMEMBER', watched, channel) == 1
local hasWork = redis.call('LLEN', queue) > 0

-- ioredis can replay the same request if the successful reply was lost.
-- A new claim by the same application must not start a second player.
local claim = owner .. ':claim'
if action == 'claim' and reserved and ARGV[4] and redis.call('GET', claim) == ARGV[4]
    and redis.call('GET', owner) == bot then return 1 end

if action == 'claim' or action == 'defer' then
  -- BLMOVE only peeked. Another bot or /stop may have won since then.
  if redis.call('LINDEX', free, -1) ~= channel then return 0 end
  redis.call('RPOP', free)
  if reserved or not hasWork then return 0 end
  if action == 'defer' then
    redis.call('LPUSH', free, channel)
    return 0
  end
  redis.call('SADD', watched, channel)
  -- A stale ID on an unreserved channel is not proof of ownership.
  if ARGV[4] then redis.call('SET', claim, ARGV[4]) end
  redis.call('SET', owner, bot)
  return 1
end

if not reserved then return 0 end
local current = redis.call('GET', owner)
if action == 'recover' then
  -- Adopt legacy ownerless reservations, never another application's.
  if current and current ~= bot then return 0 end
  if hasWork then
    redis.call('SET', owner, bot)
    return 1
  end
elseif current ~= bot then
  return 0
end

-- Interrupted startup with no work, failed init, stop, idle or playback
-- error. Check for late arrivals before releasing, in the same transaction.
redis.call('SREM', watched, channel)
redis.call('DEL', owner, claim)
-- A late /play may have its own controls waiting for the next worker.
if not hasWork then redis.call('DEL', controls) end
if hasWork or action == 'error' then redis.call('LPUSH', free, channel) end
return 0
