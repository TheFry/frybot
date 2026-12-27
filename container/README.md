# Local builds and Nomad

Run `container/build.sh` from any directory. It uses the active Docker context
without sudo and only builds locally by default. Run `container/test-build.sh`
to check release sequencing with stub executables.

- `PUSH=1`: push a UTC build tag and the prod/latest aliases. Set `REG` to override the registry.
- `DEBUG=1 PUSH=1`: publish the build tag and dev alias only.
- `DEPLOY=1`: validate frybot.hcl, build, push, and submit the exact build tag.
  Debug deployment is refused: this repository has no separate debug job.

Use the cluster's normal DNS configuration for Consul service resolution.
Budget 1536 MiB initially for the grouped voice manager, 512 MiB for
clips and 128 MiB for commands. Check actual download concurrency and memory
before rollout. Three synthetic tracks are not a production capacity estimate.
The shared /frybot_media volume must be writable by UID 1000 on both the
command processor and clip worker. See [runtime](runtime.md).

### Local verification

Run `DOCKER_CONTEXT=rootless bash container/test-local.sh` from the repo root
on Linux amd64. The script uses a disposable internal Docker network and
Valkey, not production credentials or Nomad. It sends three commands through
the compiled stream consumer and real sessions, generates audio, verifies
Opus output and stops one session independently. The voice player and source
are synthetic. Set IMAGE to a previously built local image to skip building.
For all test suites point VALKEY_URL to a private, empty disposable server.
Use a dedicated standalone Valkey service (not Cluster); configure persistence,
ACLs, network isolation, no eviction, and monitoring for memory and pending
jobs. Do not point tests at live data.

### Deployment and scaling

1. Provision Valkey, check DNS and volumes, and validate the job with Nomad.
   Set VALKEY_URL on all tasks. Supply DC_TOKEN, DC_CLIENT, G_ID and YT_TOKEN
   only to the command processor. VOICE_TOKENS is a comma-separated list of
   distinct voice bot tokens for the manager, built from the three existing
   Vault entries. Each bot needs guild membership and voice permissions.
2. Stop accepting commands, drain old work and stop all old tasks together
   before switching. Do not rely on a mixed rolling update. The v2 keys and
   stream protocol are separate; no v1 queues are imported. Retain the old
   image and datastore for rollback. Rollback likewise needs a drain and stop;
   changes in v2 will not be visible in v1.
3. Start with one manager. For N partitions, configure VOICE_PARTITIONS=N on
   the processor and each manager. Start one manager per VOICE_PARTITION
   (zero-based), each with distinct bot accounts. Do not replicate the whole
   task group. Guild IDs map deterministically to one partition. Drain and
   stop before changing N; unread commands are not repartitioned automatically.
4. A manager renews its partition lease every five seconds. On loss it
   disconnects; a replacement must wait up to 30 seconds. Playlist writes
   verify the owner token in Valkey. Track startup failures, command timeouts,
   stale workers, clip backlog, shared storage usage and OOM events.

BuildKit is required. All tasks pull on startup, including manual submissions
which must now supply an explicit image tag. The registry must therefore be reachable
even if the node has cached an older image.
