#!/usr/bin/env bash
# Exercise the build script without contacting Docker, a registry or Nomad.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export TRACE="$tmp/trace"
cat > "$tmp/docker" <<'STUB'
#!/usr/bin/env bash
echo "${0##*/} $*" >> "$TRACE"
if [[ ${FAIL:-} == "$1" || ${FAIL:-} == "$1 $2" ]]; then exit 1; fi
STUB
chmod +x "$tmp/docker"
ln -s docker "$tmp/nomad"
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
grep -Fxq "nomad job validate -var=image=$image frybot.hcl" "$TRACE"
grep -Fxq "nomad job run -var=image=$image frybot.hcl" "$TRACE"
for failure in 'job validate' build push; do
  : >"$TRACE"
  if DEPLOY=1 FAIL="$failure" ./build.sh; then exit 1; fi
  if grep -q '^nomad job run' "$TRACE"; then exit 1; fi
done
if DEPLOY=1 DEBUG=1 ./build.sh 2>/dev/null; then exit 1; fi
[[ $(grep -c 'image = var.image' frybot.hcl) == 5 ]]
[[ $(grep -c 'memory = 512' frybot.hcl) == 3 ]]
