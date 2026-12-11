#!/bin/bash
# tokyo-01 每日离线统计验证与候选元标签训练 -> 仅产出 candidate 候选模型并推至 data 分支，严禁静默覆盖生产模型
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/oi-radar-repo.lock
  flock -w 180 9
fi
git pull --ff-only --quiet origin main
python3 offline-validator.py --universe 30 --output validation.json --model-output meta-label-model.candidate.json
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh offline validation and candidate meta-label model" \
    validation.json meta-label-model.candidate.json
