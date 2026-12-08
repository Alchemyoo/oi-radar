#!/bin/bash
# tokyo-01 hourly Coinglass coin snapshot -> commit+push to isolated data branch (deploy key).
set -eu
REPO=/opt/alpha-card/oi-radar
export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
cd "$REPO"
if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/oi-radar-repo.lock
  flock -w 120 9
fi
restore_files() {
  local f
  for f in cap-snapshot.json hl-whale-cache.json gex-snapshot.json cg-snapshot.json; do
    git reset -q HEAD -- "$f" >/dev/null 2>&1 || true
    if git cat-file -e "HEAD:$f" 2>/dev/null; then
      git checkout -q HEAD -- "$f" >/dev/null 2>&1 || true
    else
      rm -f "$f"
    fi
  done
}
trap restore_files EXIT
git pull --ff-only --quiet origin main
# 先从 data 分支只写工作树导出前置快照（严禁 git checkout FETCH_HEAD 污染 main 索引）
if git fetch --depth=1 origin data >/dev/null 2>&1; then
  for f in cap-snapshot.json hl-whale-cache.json gex-snapshot.json; do
    if git cat-file -e "FETCH_HEAD:$f" 2>/dev/null; then
      git show "FETCH_HEAD:$f" > "$f"
    fi
  done
fi
# 若 gex-snapshot.json 距上次采集已超过 90 分钟，先自动刷新期权 GEX 快照，同时供 cg-snapshot-collector 2h 新鲜度门禁直接消费
if python3 -c "import json,pathlib,sys,time; p=pathlib.Path('gex-snapshot.json'); ts=(json.loads(p.read_text()) if p.exists() else {}).get('updatedAt') or 0; sys.exit(0 if (time.time()*1000 - float(ts)) > 5400000 else 1)"; then
  python3 gex-snapshot-collector.py --merge-existing --out gex-snapshot.json || true
fi
python3 cg-snapshot-collector.py --top 140 --workers 6 --output cg-snapshot.json
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): refresh coinglass snapshot" cg-snapshot.json gex-snapshot.json
