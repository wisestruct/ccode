#!/usr/bin/env bash
set -euo pipefail

mkdir -p /root/.claude /workspace

if [ "${CC_HAHA_SERVER_MODE:-remote}" = "remote" ]; then
  echo '[Docker] Creating an administrator token for the native Web UI:'
  claude-haha server token create --name docker-web-admin
fi

exec "$@"
