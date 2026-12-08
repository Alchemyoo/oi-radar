#!/bin/bash
# 将动态 JSON 快照原子提交并推送到独立 data 分支，彻底隔离 main 源码分支（绝不修改 main、绝不提交二进制 oi-radar-deploy.zip）。
# 用法：bash tools/push_data_branch.sh "<commit-message>" file1.json [file2.json ...]
set -eu

if [ "$#" -lt 2 ]; then
  echo "用法: $0 <commit-message> <file1.json> [file2.json ...]" >&2
  exit 1
fi

COMMIT_MSG="$1"
shift

REPO="$(git rev-parse --show-toplevel)"
cd "$REPO"

AUTHOR_NAME="${DATA_GIT_NAME:-oi-radar-cache[bot]}"
AUTHOR_EMAIL="${DATA_GIT_EMAIL:-oi-radar-cache[bot]@users.noreply.github.com}"

# 收集实际存在的文件到隔离临时目录，防止后续清理或并发操作影响
STAGE_DIR="$(mktemp -d)"
WT_DIR=""
FILES=()
restore_baseline() {
  local f
  if [ "${#FILES[@]}" -eq 0 ]; then
    return 0
  fi
  for f in "${FILES[@]}"; do
    git reset -q HEAD -- "$f" >/dev/null 2>&1 || true
    if git cat-file -e "HEAD:$f" 2>/dev/null; then
      git checkout -q HEAD -- "$f" >/dev/null 2>&1 || true
    else
      rm -f "$REPO/$f"
    fi
  done
}
cleanup() {
  if [ -n "$WT_DIR" ] && [ -d "$WT_DIR" ]; then
    git worktree remove --force "$WT_DIR" >/dev/null 2>&1 || rm -rf "$WT_DIR"
  fi
  rm -rf "$STAGE_DIR"
  restore_baseline
}
trap cleanup EXIT

for f in "$@"; do
  if [ -f "$REPO/$f" ]; then
    cp -f "$REPO/$f" "$STAGE_DIR/$(basename "$f")"
    FILES+=("$f")
  fi
done

if [ "${#FILES[@]}" -eq 0 ]; then
  echo "无可用快照文件可推送"
  exit 0
fi

# 最多重试 3 次，兼容多个定时任务并发推送到 data 分支的短暂竞争
PUSHED=0
for attempt in 1 2 3; do
  WT_DIR="$(mktemp -d)"
  rm -rf "$WT_DIR"
  if git fetch --depth=1 origin data >/dev/null 2>&1; then
    git worktree add --quiet --detach "$WT_DIR" FETCH_HEAD
  else
    git worktree add --quiet --detach "$WT_DIR" HEAD
    (
      cd "$WT_DIR"
      git checkout --quiet --orphan data
      git rm -rf --quiet --ignore-unmatch .
    )
  fi

  for f in "${FILES[@]}"; do
    mkdir -p "$WT_DIR/$(dirname "$f")"
    cp -f "$STAGE_DIR/$(basename "$f")" "$WT_DIR/$f"
  done

  if (
    cd "$WT_DIR"
    git add -- "${FILES[@]}"
    if git diff --cached --quiet; then
      echo "data 分支快照无变化，跳过提交"
      exit 0
    fi
    git -c user.name="$AUTHOR_NAME" -c user.email="$AUTHOR_EMAIL" commit -q -m "$COMMIT_MSG"
    git push -q origin HEAD:refs/heads/data
  ); then
    PUSHED=1
    break
  fi

  git worktree remove --force "$WT_DIR" >/dev/null 2>&1 || rm -rf "$WT_DIR"
  WT_DIR=""
  echo "data 分支并发推送冲突，第 ${attempt} 次重试..." >&2
  sleep 2
done

# 显式按 HEAD 还原 main 索引与工作区基线文件，确保主分支索引和工作区始终干净、可随时 fast-forward 同步代码
restore_baseline

if [ "$PUSHED" -ne 1 ]; then
  echo "推送 data 分支失败（已重试 3 次）" >&2
  exit 1
fi
echo "已原子推送至 origin/data: ${FILES[*]}"
