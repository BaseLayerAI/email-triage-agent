#!/bin/bash
# launchd entrypoint: lock, log, prune, run one tick.
# Lock arithmetic: LLM budget 20 min < node watchdog 25 min < stale reclaim 40 min.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCK="$ROOT/.lock"
LOG_DIR="$ROOT/logs"
STALE_MINUTES=40

# launchd provides a minimal environment — set PATH explicitly.
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$HOME/.npm-packages/bin:$HOME/.local/bin"

mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/run-$(date +%Y%m%d-%H%M%S).log"
exec >> "$LOG" 2>&1

# Reclaim a stale lock (crashed run) before trying to acquire. mv gives one
# winner per rename; re-checking staleness AFTER winning closes the TOCTOU
# where a competitor re-acquired between our check and our mv — a stolen
# fresh lock is put back.
if [ -d "$LOCK" ]; then
  if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +"$STALE_MINUTES" 2>/dev/null)" ]; then
    RECLAIM="$LOCK.reclaim.$$.$(date +%s)"
    if mv "$LOCK" "$RECLAIM" 2>/dev/null; then
      if [ -n "$(find "$RECLAIM" -maxdepth 0 -mmin +"$STALE_MINUTES" 2>/dev/null)" ]; then
        echo "$(date -u +%FT%TZ) reclaimed stale lock ($STALE_MINUTES+ min old)"
        rmdir "$RECLAIM" 2>/dev/null || true
      else
        mv "$RECLAIM" "$LOCK" 2>/dev/null || true
      fi
    fi
  fi
fi
# Sweep reclaim debris (e.g. crash between mv and rmdir).
find "$ROOT" -maxdepth 1 -name '.lock.reclaim.*' -mmin +60 -exec rm -rf {} + 2>/dev/null

if ! mkdir "$LOCK" 2>/dev/null; then
  echo "$(date -u +%FT%TZ) another tick holds the lock — exiting"
  exit 0
fi
trap 'rmdir "$LOCK" 2>/dev/null' EXIT

echo "$(date -u +%FT%TZ) tick start on $(hostname)"
cd "$ROOT"
node src/run.js "$@"
STATUS=$?
echo "$(date -u +%FT%TZ) tick end (exit $STATUS)"

# Prune logs older than 14 days.
find "$LOG_DIR" -name 'run-*.log' -mtime +14 -delete 2>/dev/null

exit "$STATUS"
