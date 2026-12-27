#!/usr/bin/env bash
# Credential-free test using the actual runtime image, never a host datastore.
set -euo pipefail
cd "$(dirname "$0")/.."
name="frybot-test-$$-$RANDOM"
image=${IMAGE:-frybot:local-test}
if [[ -z ${IMAGE:-} ]]; then docker build -t "$image" -f container/Dockerfile .; fi
docker network create --internal "$name" >/dev/null
id=''
cleanup() {
  if [[ -n $id ]]; then docker stop "$id" >/dev/null; fi
  docker network rm "$name" >/dev/null
}
trap cleanup EXIT
id=$(docker run --rm -d --network "$name" --network-alias store --user valkey --cap-drop ALL \
  --security-opt no-new-privileges --memory 128m valkey/valkey@sha256:15a8c5f03d7c1398ea55cc3863900137d7ce9e96ddd97cf519fd8256fdb73135 valkey-server --appendonly no --save '')
docker run --rm -i --network "$name" --memory 1536m --memory-swap 1536m \
  -e VALKEY_URL=redis://store:6379 "$image" node - < container/local-e2e.cjs
