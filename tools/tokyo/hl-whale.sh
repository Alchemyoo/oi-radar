#!/bin/bash
# tokyo-01 hourly Hyperliquid whale snapshot -> commit+push to isolated data branch (deploy key).
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
git pull --ff-only --quiet origin main || true
python3 hl-whale-collector.py --users "${HL_USERS:-1500}" --output hl-whale-cache.json
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh HL whale cache" hl-whale-cache.json
