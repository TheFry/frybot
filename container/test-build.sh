#!/usr/bin/env bash
# Exercise the build script without contacting Docker, a registry or Nomad.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export TRACE="$tmp/trace"
cat > "$tmp/docker" <<'STUB'
#!/usr/bin/env bash
if [[ $1 == build && ${DOCKER_BUILDKIT:-} != 1 ]]; then exit 3; fi
echo "${0##*/} $*" >> "$TRACE"
if [[ ${FAIL:-} == "$1" || ${FAIL:-} == "$1 $2" ]]; then exit 1; fi
STUB
chmod +x "$tmp/docker"
ln -s docker "$tmp/nomad"
export DOCKER_BUILDKIT=0 REG=registry.test
export PATH="$tmp:$PATH" PUSH=0 DEPLOY=0 DEBUG=0 FAIL=''
./build.sh
[[ $(wc -l <"$TRACE") == 1 ]]
grep -q '^docker build ' "$TRACE"
: >"$TRACE"
DEBUG=1 PUSH=1 ./build.sh
grep -q ':dev$' "$TRACE"
! grep -E 'nomad|docker push .*:(prod|latest)$' "$TRACE" || exit 1
: >"$TRACE"
DEPLOY=1 ./build.sh
image=$(awk '/^docker push / {print $3; exit}' "$TRACE")
[[ $image =~ ^registry[.]test/frybot:[0-9]{8}T[0-9]{15}Z$ ]]
local_image=frybot:${image##*:}
cat >"$tmp/expected" <<TRACE
nomad job validate -var=image=$image frybot.hcl
docker build -t $local_image -t frybot:latest -f Dockerfile ..
docker tag $local_image $image
docker push $image
docker tag $local_image registry.test/frybot:latest
docker push registry.test/frybot:latest
docker tag $local_image registry.test/frybot:prod
docker push registry.test/frybot:prod
nomad job run -var=image=$image frybot.hcl
TRACE
diff -u "$tmp/expected" "$TRACE"
steps=0
for failure in 'job validate' build tag push; do
  steps=$((steps + 1))
  : >"$TRACE"
  if DEPLOY=1 FAIL="$failure" ./build.sh; then exit 1; fi
  [[ $(wc -l <"$TRACE") == "$steps" ]]
  if grep -q '^nomad job run' "$TRACE"; then exit 1; fi
done
: >"$TRACE"
if DEPLOY=1 DEBUG=1 ./build.sh 2>/dev/null; then exit 1; fi
if DEPLOY=yes ./build.sh 2>/dev/null; then exit 1; fi
[[ ! -s $TRACE ]]
[[ $(grep -c 'force_pull = true' frybot.hcl) == 3 ]]
[[ $(grep -c 'image = var.image' frybot.hcl) == 3 ]]
[[ $(grep -c 'memory = 1536' frybot.hcl) == 1 ]]
[[ $(grep -c 'VALKEY_URL' frybot.hcl) == 3 ]]
[[ $(grep -o 'secret/data/discord/voicebot[123]' frybot.hcl | sort -u | wc -l) == 3 ]]
! grep -q 'default = .*:prod' frybot.hcl || exit 1
