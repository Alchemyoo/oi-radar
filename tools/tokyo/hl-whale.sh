#!/bin/bash
# tokyo-01 hourly Hyperliquid whale snapshot + 24h rolling rebalance history -> push to isolated data branch.
set -eu
REPO=/opt/alpha-card/oi-radar
STATE_DIR=/opt/alpha-card/shadow-state
HISTORY_FILE="$STATE_DIR/hl-whale-history.json"
TMP_OUT="$(mktemp /tmp/hl-whale-cache.XXXXXX.json)"
cleanup(){ rm -f "$TMP_OUT"; }
trap cleanup EXIT

export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
mkdir -p "$STATE_DIR"

exec 8>/tmp/oi-radar-hl-whale.lock
flock -n 8 || { echo "hl-whale already active, skipping"; exit 0; }

cd "$REPO"
if command -v flock >/dev/null 2>&1; then
  flock -w 60 /tmp/oi-radar-repo.lock git pull --ff-only --quiet origin main
else
  git pull --ff-only --quiet origin main
fi

python3 hl-whale-collector.py \
  --users "${HL_USERS:-1500}" \
  --history-file "$HISTORY_FILE" \
  --output "$TMP_OUT"

if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/oi-radar-repo.lock
  flock -w 180 9
fi
cp -f "$TMP_OUT" "$REPO/hl-whale-cache.json"
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh HL whale cache" hl-whale-cache.json
