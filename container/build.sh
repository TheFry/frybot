#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

app=frybot
tag=$(date -u +%Y%m%dT%H%M%S%NZ)
remote="${REG:-docker-reg.service.consul:5000}/$app"
job=frybot.hcl
for flag in "${PUSH:-0}" "${DEPLOY:-0}" "${DEBUG:-0}"; do
  case "$flag" in 0|1) ;; *) echo 'PUSH, DEPLOY and DEBUG must be 0 or 1' >&2; exit 2;; esac
done
if [[ ${DEPLOY:-0} == 1 ]]; then
  if [[ ${DEBUG:-0} == 1 ]]; then
    echo 'No debug job is configured. Use DEBUG=1 PUSH=1 to publish dev only.' >&2
    exit 2
  fi
  nomad job validate -var="image=$remote:$tag" "$job"
fi

DOCKER_BUILDKIT=1 docker build -t "$app:$tag" -t "$app:latest" -f Dockerfile ..
if [[ ${PUSH:-0} == 1 || ${DEPLOY:-0} == 1 ]]; then
  tags=("$tag")
  if [[ ${DEBUG:-0} == 1 ]]; then
    tags+=(dev)
  else
    tags+=(latest prod)
  fi
  for dest in "${tags[@]}"; do
    docker tag "$app:$tag" "$remote:$dest"
    docker push "$remote:$dest"
  done
fi
if [[ ${DEPLOY:-0} == 1 ]]; then
  nomad job run -var="image=$remote:$tag" "$job"
fi
