#!/bin/bash
# tokyo-01 hourly Binance OI cache -> commit+push to isolated data branch (deploy key).
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/oi-radar-repo.lock
  flock -w 120 9
fi
git pull --ff-only --quiet origin main
python3 oi-cache-collector.py --limit "${CACHE_LIMIT:-50}" --output oi-radar-live.json
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh OI radar cache" oi-radar-live.json
