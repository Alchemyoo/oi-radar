#!/bin/bash
# tokyo-01 24/7 headless OI Radar 2.1 shadow collector & 5m verifier.
# Collects paper shadow signals + 4-arm 2.1 study without browser or live orders,
# then pushes shadow-daemon-snapshot.json to the isolated `data` branch.
set -eu
REPO=/opt/alpha-card/oi-radar
STATE_DIR=/opt/alpha-card/shadow-state
STATE_FILE="$STATE_DIR/oi-radar-shadow-state.json"
TMP_OUT="$(mktemp /tmp/shadow-daemon-snapshot.XXXXXX.json)"
cleanup(){ rm -f "$TMP_OUT"; }
trap cleanup EXIT

export GIT_SSH_COMMAND="ssh -i $HOME/.ssh/oiradar_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
mkdir -p "$STATE_DIR"

# Serialize only our own runner instances (never block other collectors during scanning).
exec 8>/tmp/oi-radar-shadow.lock
flock -n 8 || { echo "shadow-runner already active, skipping"; exit 0; }

cd "$REPO"
# Step 1: fast pull under short repo lock so code stays aligned with main.
if command -v flock >/dev/null 2>&1; then
  flock -w 60 /tmp/oi-radar-repo.lock git pull --ff-only --quiet origin main
else
  git pull --ff-only --quiet origin main
fi

# Step 2: run headless scan & 5m replay outside repo lock (takes ~15-60s).
node tools/shadow-runner.js \
  --state "$STATE_FILE" \
  --out "$TMP_OUT" \
  --style "${SHADOW_STYLE:-swing}" \
  --scope "${SHADOW_SCOPE:-crypto}" \
  --sl-policy "${SHADOW_SL_POLICY:-structural_auto_lev}" \
  --auto-track "${SHADOW_AUTO_TRACK:-bucket_cap}"

# Step 3: acquire repo lock briefly only to copy output and push to data branch.
if command -v flock >/dev/null 2>&1; then
  exec 9>/tmp/oi-radar-repo.lock
  flock -w 180 9
fi
cp -f "$TMP_OUT" "$REPO/shadow-daemon-snapshot.json"
DATA_GIT_NAME=alpha-collector DATA_GIT_EMAIL=alpha-collector@tokyo \
  bash tools/push_data_branch.sh "chore(data): update 24/7 shadow ledger snapshot" shadow-daemon-snapshot.json
