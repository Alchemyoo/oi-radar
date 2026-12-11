#!/bin/bash
# tokyo-01 每小时独立采集多所永续 OI 快照 -> 原子推送至独立 data 分支（与离线重训彻底解耦，绝不触碰生产模型）
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/oi-radar-repo.lock
  flock -w 120 9
fi
git pull --ff-only --quiet origin main
python3 multi-oi-collector.py --use-ccxt --output multi-oi-snapshot.json
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh multi-venue OI snapshot" \
    multi-oi-snapshot.json
