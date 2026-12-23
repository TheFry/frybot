# Playback control delivery

Run the command processor and voice workers at the same revision. The old
broadcast subscriber is not a fallback: a subscriber count is not proof that
the right player received a command. This uses the existing standalone Redis,
a single reservation owner per channel, unique Discord interaction IDs and
approximately synchronized worker clocks.

- Each channel has a FIFO Redis list, `discord:channel:<id>:controls`. The worker
  drains startup requests before its first download, then maintains a cancellable
  blocking read independently of downloads. Controls expire after 10 seconds
  (both per request and on the inbox), so a dead worker cannot accumulate
  commands indefinitely.
- A command reports player acceptance only on a receipt specific to its
  interaction. Acceptance of a skip means the player started the transition,
  not that the next download succeeded. Timeout is deliberately *unconfirmed*:
  a worker can fail after consuming a command, or a receipt can be lost.
  Do not automatically retry non-idempotent commands such as skip or replay.
- `/stop` atomically deletes the pending playlist and its entry payloads, pending
  controls and duplicate free-list wakeups. Before reservation this is sufficient;
  after reservation it also requests a worker stop and waits for a receipt. The
  worker does not drain the queue a second time. Enqueues after the Redis script
  are new work, not part of that stop. The script runs in time proportional to
  the queue and free-list sizes; this assumes ordinary bounded music queues.
