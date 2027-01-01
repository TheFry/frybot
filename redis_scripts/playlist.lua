-- Every write compares the revision observed by its caller. A retry of a
-- committed write can be recognized even when its original reply was lost.
local state, queue, receipt, lease = unpack(KEYS)
local action, expected, operation, guild, token = unpack(ARGV)
local revision = redis.call('HGET', state, 'revision') or 'initial'
local function snapshot(status)
  return {status, revision, redis.call('HGET', state, 'current') or '',
          redis.call('LLEN', queue), redis.call('HEXISTS', state, 'paused'),
          redis.call('HGET', state, 'generation') or ''}
end
if action == 'read' then return snapshot('read') end
if lease and redis.call('GET', lease) ~= token then
  return redis.error_reply('Playback lease lost')
end
if redis.call('EXISTS', receipt) == 1 then return snapshot('duplicate') end
if expected ~= revision then return snapshot('conflict') end

-- Store complete serialized items. A batch must be accepted in full or not at all.
if action == 'append' or action == 'next' then
  local count = #ARGV - 7
  if count < 1 or count > tonumber(ARGV[6]) or redis.call('LLEN', queue) + count > tonumber(ARGV[7]) then
    return redis.error_reply('Invalid playlist batch or queue full')
  end
  if action == 'append' then
    redis.call('LPUSH', queue, unpack(ARGV, 8))
  else
    local reversed = {}
    for i = #ARGV, 8, -1 do reversed[#reversed + 1] = ARGV[i] end
    redis.call('RPUSH', queue, unpack(reversed))
  end
elseif action == 'advance' then
  local item = redis.call('RPOP', queue)
  if item then
    redis.call('HSET', state, 'current', item, 'generation', operation)
  else
    redis.call('HDEL', state, 'current', 'generation')
  end
elseif action == 'pause' then
  redis.call('HSET', state, 'paused', '1')
elseif action == 'unpause' then
  redis.call('HDEL', state, 'paused')
elseif action == 'stop' then
  redis.call('DEL', queue)
  redis.call('HDEL', state, 'current', 'generation')
else
  return redis.error_reply('Unknown playback action')
end

if redis.call('HEXISTS', state, 'current') == 1 or redis.call('LLEN', queue) > 0 then
  redis.call('HSET', state, 'guild', guild)
else
  redis.call('HDEL', state, 'guild', 'paused')
end

-- Retain the revision after stop: stale callbacks must not match an empty
-- session. Only the short-lived deduplication receipt is disposable.
revision = operation
redis.call('HSET', state, 'revision', revision)
redis.call('SET', receipt, '1', 'EX', 3600)
return snapshot('applied')
