#!/bin/bash
# tokyo-01 hourly Coinglass coin snapshot -> commit+push to oi-radar (deploy key).
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
git pull --rebase --quiet origin main || true
# 若 gex-snapshot.json 距上次采集已超过 90 分钟，先自动刷新期权 GEX 快照，同时供 cg-snapshot-collector 2h 新鲜度门禁直接消费
if python3 -c "import json,pathlib,sys,time; p=pathlib.Path('gex-snapshot.json'); ts=(json.loads(p.read_text()) if p.exists() else {}).get('updatedAt') or 0; sys.exit(0 if (time.time()*1000 - float(ts)) > 5400000 else 1)"; then
  python3 gex-snapshot-collector.py --merge-existing --out gex-snapshot.json || true
fi
python3 cg-snapshot-collector.py --top 140 --workers 6 --output cg-snapshot.json
git add cg-snapshot.json gex-snapshot.json
if git diff --cached --quiet; then
  echo "no changes"
else
  [ -f tools/build_deploy_zip.py ] && python3 tools/build_deploy_zip.py && git add oi-radar-deploy.zip
  git -c user.name=alpha-collector -c user.email=alpha-collector@tokyo commit -q -m "chore: refresh coinglass snapshot"
  git push -q origin main
  echo "pushed"
fi
