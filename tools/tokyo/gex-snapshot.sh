#!/bin/bash
# tokyo-01 every-2h Options GEX snapshot -> commit+push to isolated data branch (deploy key).
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/oi-radar-repo.lock
  flock -w 120 9
fi
restore_gex() {
  git reset -q HEAD -- gex-snapshot.json >/dev/null 2>&1 || true
  if git cat-file -e HEAD:gex-snapshot.json 2>/dev/null; then
    git checkout -q HEAD -- gex-snapshot.json >/dev/null 2>&1 || true
  else
    rm -f gex-snapshot.json
  fi
}
trap restore_gex EXIT
git pull --ff-only --quiet origin main
if git fetch --depth=1 origin data >/dev/null 2>&1; then
  if git cat-file -e FETCH_HEAD:gex-snapshot.json 2>/dev/null; then
    git show FETCH_HEAD:gex-snapshot.json > gex-snapshot.json
  fi
fi
python3 gex-snapshot-collector.py --merge-existing --out gex-snapshot.json
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh options GEX snapshot" gex-snapshot.json
