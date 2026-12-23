#!/bin/bash
# tokyo-01 每30分钟独立采集多所永续 OI 快照 -> 原子推送至独立 data 分支（与离线重训及仓锁彻底解耦，绝不触碰生产模型）
set -eu
REPO=/opt/alpha-card/oi-radar
TMP_OUT="$(mktemp /tmp/multi-oi-snapshot.XXXXXX.json)"
cleanup(){ rm -f "$TMP_OUT"; }
trap cleanup EXIT

export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"

exec 8>/tmp/oi-radar-multi-oi.lock
flock -n 8 || { echo "multi-oi already active, skipping"; exit 0; }

cd "$REPO"
if command -v flock >/dev/null 2>&1; then
  flock -w 60 /tmp/oi-radar-repo.lock git pull --ff-only --quiet origin main
else
  git pull --ff-only --quiet origin main
fi

python3 multi-oi-collector.py --use-ccxt --output "$TMP_OUT"

if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/oi-radar-repo.lock
  flock -w 180 9
fi
cp -f "$TMP_OUT" "$REPO/multi-oi-snapshot.json"
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh multi-venue OI snapshot" \
    multi-oi-snapshot.json
