#!/bin/bash
# tokyo-01 hourly Coinglass coin snapshot -> commit+push to isolated data branch (deploy key).
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
git pull --ff-only --quiet origin main || true
# 先从 data 分支拉取最新前置快照供 cg-snapshot-collector 消费
if git fetch --depth=1 origin data >/dev/null 2>&1; then
  git checkout FETCH_HEAD -- cap-snapshot.json hl-whale-cache.json gex-snapshot.json 2>/dev/null || true
fi
# 若 gex-snapshot.json 距上次采集已超过 90 分钟，先自动刷新期权 GEX 快照，同时供 cg-snapshot-collector 2h 新鲜度门禁直接消费
if python3 -c "import json,pathlib,sys,time; p=pathlib.Path('gex-snapshot.json'); ts=(json.loads(p.read_text()) if p.exists() else {}).get('updatedAt') or 0; sys.exit(0 if (time.time()*1000 - float(ts)) > 5400000 else 1)"; then
  python3 gex-snapshot-collector.py --merge-existing --out gex-snapshot.json || true
fi
python3 cg-snapshot-collector.py --top 140 --workers 6 --output cg-snapshot.json
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh coinglass snapshot" cg-snapshot.json gex-snapshot.json
git checkout -- cap-snapshot.json hl-whale-cache.json gex-snapshot.json cg-snapshot.json >/dev/null 2>&1 || true
