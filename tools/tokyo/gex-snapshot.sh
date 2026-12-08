#!/bin/bash
# tokyo-01 every-2h Options GEX snapshot -> commit+push to isolated data branch (deploy key).
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
git pull --ff-only --quiet origin main || true
if git fetch --depth=1 origin data >/dev/null 2>&1; then
  git checkout FETCH_HEAD -- gex-snapshot.json 2>/dev/null || true
fi
python3 gex-snapshot-collector.py --merge-existing --out gex-snapshot.json
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh options GEX snapshot" gex-snapshot.json
