-- Every write compares the revision observed by its caller. A retry of a
-- committed write can be recognized even when its original reply was lost.
local state, queue, receipt = unpack(KEYS)
local action, expected, operation = unpack(ARGV)
local revision = redis.call('HGET', state, 'revision') or 'initial'
local function snapshot(status)
  return {status, revision, redis.call('HGET', state, 'current') or '',
          redis.call('LLEN', queue)}
end
if action == 'read' then return snapshot('read') end
if redis.call('EXISTS', receipt) == 1 then return snapshot('duplicate') end
if expected ~= revision then return snapshot('conflict') end

-- Store complete serialized items. A batch must be accepted in full or not at all.
if action == 'append' or action == 'next' then
  if #ARGV < 4 or #ARGV > 103 or redis.call('LLEN', queue) + #ARGV - 3 > 1000 then
    return redis.error_reply('Invalid playlist batch or queue full')
  end
  if action == 'append' then
    redis.call('LPUSH', queue, unpack(ARGV, 4))
  else
    local reversed = {}
    for i = #ARGV, 4, -1 do reversed[#reversed + 1] = ARGV[i] end
    redis.call('RPUSH', queue, unpack(reversed))
  end
elseif action == 'advance' then
  local item = redis.call('RPOP', queue)
  if item then
    redis.call('HSET', state, 'current', item)
  else
    redis.call('HDEL', state, 'current')
  end
elseif action == 'stop' then
  redis.call('DEL', queue)
  redis.call('HDEL', state, 'current')
else
  return redis.error_reply('Unknown playback action')
end

-- Retain the revision after stop: stale callbacks must not match an empty
-- session. Only the short-lived deduplication receipt is disposable.
revision = operation
redis.call('HSET', state, 'revision', revision)
redis.call('SET', receipt, '1', 'EX', 3600)
return snapshot('applied')
