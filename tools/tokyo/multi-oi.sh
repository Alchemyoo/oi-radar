#!/bin/bash
# tokyo-01 定时刷新多所 OI、离线统计验证与元标签模型 -> 原子推送至独立 data 分支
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
python3 offline-validator.py --universe 30 --output validation.json --model-output meta-label-model.json
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh multi-venue OI, validation and meta-label model" \
    multi-oi-snapshot.json validation.json meta-label-model.json
