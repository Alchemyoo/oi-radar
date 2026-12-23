#!/bin/bash
# tokyo-01 5m Binance OI cache -> commit+push to isolated data branch (deploy key).
set -eu
REPO=/opt/alpha-card/oi-radar
TMP_OUT="$(mktemp /tmp/oi-radar-live.XXXXXX.json)"
cleanup(){ rm -f "$TMP_OUT"; }
trap cleanup EXIT

export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"

# Serialize only our own collector instances; never hold repo lock during network fetches.
exec 8>/tmp/oi-radar-oi-cache.lock
flock -n 8 || { echo "oi-cache already active, skipping"; exit 0; }

cd "$REPO"
if command -v flock >/dev/null 2>&1; then
  flock -w 60 /tmp/oi-radar-repo.lock git pull --ff-only --quiet origin main
else
  git pull --ff-only --quiet origin main
fi

python3 oi-cache-collector.py --limit "${CACHE_LIMIT:-50}" --output "$TMP_OUT"

if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/oi-radar-repo.lock
  flock -w 120 9
fi
cp -f "$TMP_OUT" "$REPO/oi-radar-live.json"
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh OI radar cache" oi-radar-live.json
