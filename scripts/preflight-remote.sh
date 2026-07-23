#!/bin/bash
# Runs ON the deployment host via `ssh <host> 'bash -s' < scripts/preflight-remote.sh`
# (deploy.sh invokes it AFTER copying .env, BEFORE syncing the repo).
# Verifies the box can run the email triage agent. Exits nonzero on any failure.
set -u
FAIL=0
note() { echo "  [ok] $1"; }
fail() { echo "  [FAIL] $1"; FAIL=1; }

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$HOME/.npm-packages/bin:$HOME/.local/bin"

# Extract just ANTHROPIC_API_KEY (don't source the file — the runtime's .env
# parser is more tolerant than the shell, and sourcing could execute stray
# words or trip set -u on $-containing values).
ANTHROPIC_API_KEY=""
if [ -f "$HOME/email-triage-agent/.env" ]; then
  ANTHROPIC_API_KEY=$(sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}ANTHROPIC_API_KEY[[:space:]]*=[[:space:]]*//p' "$HOME/email-triage-agent/.env" | head -1 | tr -d '"'"'"'')
fi

echo "== preflight on $(hostname) =="

# node >= 20
if command -v node >/dev/null; then
  MAJOR=$(node -v | sed 's/^v\([0-9]*\).*/\1/')
  if [ "$MAJOR" -ge 20 ]; then note "node $(node -v)"; else fail "node $(node -v) < 20"; fi
else
  fail "node not found"
fi

# rsync is the only remote binary the deploy itself needs
command -v rsync >/dev/null && note "rsync present" || fail "rsync not found"

# claude CLI + hermetic headless auth smoke (proves keychain login OR API key
# works). Run under the SAME minimal env decide.js uses (env -i), so this
# exercises the real runtime auth path, not the ssh session's environment.
# perl alarm as the timeout — macOS ships no `timeout` binary.
if command -v claude >/dev/null; then
  note "claude $(claude --version 2>/dev/null | head -1)"
  SMOKE=$(echo 'reply with exactly: OK' | env -i \
    PATH="$PATH" HOME="$HOME" USER="${USER:-$(id -un)}" TMPDIR="${TMPDIR:-/tmp}" \
    ${ANTHROPIC_API_KEY:+ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY"} \
    perl -e 'alarm 120; exec @ARGV' claude -p --output-format json \
    --tools "" --disallowedTools "*" --setting-sources project \
    --strict-mcp-config --mcp-config '{"mcpServers":{}}' 2>&1)
  # A 401 still prints a "result" wrapper — check the error flag, not presence.
  if echo "$SMOKE" | grep -q '"is_error":false'; then
    note "claude headless auth works"
  else
    fail "claude headless smoke failed — run 'claude login' on this box or set ANTHROPIC_API_KEY in ~/email-triage-agent/.env and re-run deploy. Output: $(echo "$SMOKE" | head -c 300)"
  fi
else
  fail "claude CLI not found"
fi

# disk > 1GB free in home
AVAIL_KB=$(df -k "$HOME" | awk 'NR==2 {print $4}')
if [ "${AVAIL_KB:-0}" -gt 1048576 ]; then note "disk $(( AVAIL_KB / 1048576 ))GB free"; else fail "under 1GB free in \$HOME"; fi

# power management: a sleeping mac never ticks. sleep=0 is ideal; a machine
# whose sleep is actively prevented (displaysleep=0 keeps powerd holding a
# PreventUserIdleSystemSleep assertion) is also fine in practice.
SLEEP_SETTING=$(pmset -g custom 2>/dev/null | awk '/^ sleep/ {print $2; exit}')
if [ "${SLEEP_SETTING:-1}" = "0" ]; then
  note "pmset sleep disabled"
elif pmset -g 2>/dev/null | grep -q "sleep prevented by"; then
  note "system sleep held off by an active assertion (sleep=${SLEEP_SETTING}) — for robustness consider: sudo pmset -a sleep 0"
else
  fail "pmset sleep=${SLEEP_SETTING:-?} — run: sudo pmset -a sleep 0 (a sleeping Mac stops all ticks)"
fi

exit $FAIL
