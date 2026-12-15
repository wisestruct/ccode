#!/usr/bin/env bash
set -euo pipefail

export CC_HAHA_WORKSPACE_ROOTS="${CC_HAHA_WORKSPACE_ROOTS:-/works:/home}"
mkdir -p -- "${CLAUDE_CONFIG_DIR:-${HOME}/.claude}"
IFS=':,' read -ra roots <<< "$CC_HAHA_WORKSPACE_ROOTS"
for root in "${roots[@]}"; do
  if [[ -n "$root" ]]; then mkdir -p -- "$root"; fi
done

export CC_HAHA_SERVER_AUTO_BOOTSTRAP=0

exec "$@"
