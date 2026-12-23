# Local builds and Nomad

Run `container/build.sh` from any directory. It uses the active Docker context
without sudo and only builds locally by default. Run `container/test-build.sh`
to check release sequencing with stub executables.

- `PUSH=1`: push a UTC build tag and the prod/latest aliases. Set `REG` to override the registry.
- `DEBUG=1 PUSH=1`: publish the build tag and dev alias only.
- `DEPLOY=1`: validate frybot.hcl, build, push, and submit the exact build tag.
  Debug deployment is refused: this repository has no separate debug job.

Use the cluster's normal DNS configuration for Consul service resolution.
Allow 512 MiB per voice worker (previously 128 MiB): one download/encode
peaked around 326 MiB. This is not a concurrency guarantee. The three workers,
processor and clip task now reserve 2176 MiB total. Verify capacity, shared
media permissions and service discovery before rollout.

BuildKit is required. All tasks pull on startup, including manual submissions
using the default mutable prod tag. The registry must therefore be reachable
even if the node has cached an older image.
