#!/bin/bash
# tokyo-01 hourly alpha-card snapshot -> commit+push to isolated data branch (deploy key).
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
git pull --ff-only --quiet origin main || true
python3 alpha-card-collector.py --limit "${ALPHA_LIMIT:-60}" --output alpha-card-cache.json
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh Alpha card cache" alpha-card-cache.json
