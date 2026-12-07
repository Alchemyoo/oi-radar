#!/bin/bash
# tokyo-01 定时刷新多所 OI 与离线统计验证 -> 提交推送到 oi-radar
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
git pull --rebase --quiet origin main || true
python3 multi-oi-collector.py --use-ccxt --output multi-oi-snapshot.json
python3 offline-validator.py --universe 30 --output validation.json
git add multi-oi-snapshot.json validation.json
if git diff --cached --quiet; then
  echo "no changes"
else
  [ -f tools/build_deploy_zip.py ] && python3 tools/build_deploy_zip.py && git add oi-radar-deploy.zip
  git -c user.name=alpha-collector -c user.email=alpha-collector@tokyo commit -q -m "chore: refresh multi-venue OI and validation"
  git push -q origin main
  echo "pushed"
fi
