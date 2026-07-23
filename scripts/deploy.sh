#!/bin/bash
# Deploy to the always-on macOS host (first argument: an ssh alias or
# user@host, e.g. over Tailscale) and (re)install the launchd agent.
# state/ and logs/ are NEVER synced — state lives only on the deployment host.
# Order matters for failure atomicity: nothing on the remote is mutated
# (beyond the copy-once .env) until preflight and the skew check pass.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOST="${1:?usage: $0 <ssh-alias-or-user@host>}"
LABEL="com.baselayer.email-triage"
APP_DIR="email-triage-agent"
# tick.sh and preflight-remote.sh set this same PATH; sshd's non-login shell
# doesn't read ~/.zprofile, so homebrew node/npm need it here too.
REMOTE_PATH='export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$HOME/.npm-packages/bin:$HOME/.local/bin"'
cd "$ROOT"

echo "== local preflight =="
# If Tailscale is installed locally, make sure it is up before trying ssh
# (GUI-app installs don't put the tailscale CLI on PATH — check both).
TS="$(command -v tailscale || true)"
[ -z "$TS" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] \
  && TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
if [ -n "$TS" ] && ! "$TS" status >/dev/null 2>&1; then
  echo "Tailscale not running — attempting to start..."
  open -a Tailscale 2>/dev/null || true
  for _ in $(seq 1 15); do
    sleep 2
    "$TS" status >/dev/null 2>&1 && break
  done
  "$TS" status >/dev/null 2>&1 || { echo "Tailscale still not up — start it and re-run"; exit 1; }
fi
ssh -o ConnectTimeout=8 "$HOST" true || { echo "ssh $HOST unreachable"; exit 1; }
[ -f .env ] || { echo "missing .env — cp .env.example .env and fill it in"; exit 1; }

# secrets first (copy once, before preflight so the claude smoke can use the key)
ssh "$HOST" "mkdir -p ~/$APP_DIR"
if ssh "$HOST" "test -f ~/$APP_DIR/.env"; then
  echo "NOTE: remote .env already exists — NOT updated. If you rotated keys, run:"
  echo "      scp .env $HOST:~/$APP_DIR/.env"
else
  scp .env "$HOST":~/"$APP_DIR"/.env
  ssh "$HOST" "chmod 600 ~/$APP_DIR/.env"
  echo "copied .env to $HOST"
fi

echo "== remote preflight =="
ssh "$HOST" 'bash -s' < scripts/preflight-remote.sh

# clock skew check (idempotency-window reasoning assumes sane clocks)
LOCAL_EPOCH=$(date +%s)
REMOTE_EPOCH=$(ssh "$HOST" date +%s)
SKEW=$(( LOCAL_EPOCH - REMOTE_EPOCH )); SKEW=${SKEW#-}
[ "$SKEW" -lt 60 ] || { echo "clock skew ${SKEW}s between this machine and $HOST — fix time sync first"; exit 1; }

echo "== sync =="
rsync -az --delete \
  --exclude state/ --exclude logs/ --exclude node_modules/ --exclude .env --exclude .lock \
  ./ "$HOST":~/"$APP_DIR"/

echo "== install =="
ssh "$HOST" "$REMOTE_PATH"'; cd ~/'"$APP_DIR"' && npm install --omit=dev --no-fund --no-audit && mkdir -p state logs'

RUID=$(ssh "$HOST" id -u)
REMOTE_HOME=$(ssh "$HOST" 'echo "$HOME"')
# plists can't expand $HOME — substitute the placeholder at install time.
ssh "$HOST" 'mkdir -p ~/Library/LaunchAgents'
sed "s|__HOME__|$REMOTE_HOME|g" "launchd/$LABEL.plist" \
  | ssh "$HOST" "cat > ~/Library/LaunchAgents/$LABEL.plist"
ssh "$HOST" "launchctl bootout gui/$RUID/$LABEL 2>/dev/null || true"
# bootout is asynchronous — wait for the label to disappear before bootstrapping
# or launchd intermittently fails with 'Bootstrap failed: 5: Input/output error'.
ssh "$HOST" "for i in 1 2 3 4 5 6 7 8 9 10; do launchctl print gui/$RUID/$LABEL >/dev/null 2>&1 || exit 0; sleep 2; done; echo 'old agent still unloading' >&2; exit 1"
ssh "$HOST" "launchctl bootstrap gui/$RUID ~/Library/LaunchAgents/$LABEL.plist"
ssh "$HOST" "launchctl kickstart gui/$RUID/$LABEL"

echo "== first tick output (20s) =="
sleep 20
ssh "$HOST" "ls -t ~/$APP_DIR/logs/run-*.log 2>/dev/null | head -1 | xargs tail -40" || echo "(no log yet — check again shortly)"
echo "== deployed =="
