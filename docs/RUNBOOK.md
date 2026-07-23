# Runbook — email-triage-agent

## Where it runs

An always-on macOS host (desktop or mini) reachable over ssh, ideally on a
tailnet. The agent lives in `~/email-triage-agent` on that host; all runtime
state is in `~/email-triage-agent/state/` and exists **only there**. Do not
copy `state/` between machines — a second machine with the same state can
double-send.

## Trigger

`launchd` user agent `com.baselayer.email-triage`
(`~/Library/LaunchAgents/com.baselayer.email-triage.plist`):
`StartInterval` 1800 s + `RunAtLoad`. Each fire runs `bin/tick.sh`, which takes
a directory lock (stale-reclaimed after 40 min), writes a per-run log to
`logs/run-<timestamp>.log`, and runs one `src/run.js` tick (25-min internal
watchdog). Logs are pruned after 14 days.

```bash
# status / pause / resume (on the host)
launchctl print gui/$(id -u)/com.baselayer.email-triage
launchctl bootout gui/$(id -u)/com.baselayer.email-triage
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.baselayer.email-triage.plist
# manual tick
cd ~/email-triage-agent && bash bin/tick.sh
```

The host must not sleep: `sudo pmset -a sleep 0` (the deploy preflight checks this).

## Credentials

All in `~/email-triage-agent/.env` (mode 0600) on the host; see `.env.example`.

| Credential | Scope | Rotation |
|---|---|---|
| `RESEND_API_KEY` | Receiving inbox reads + outbound sends | Create a new key in the Resend dashboard, `scp .env <host>:~/email-triage-agent/.env`, revoke the old key. No restart needed — each tick re-reads `.env`. |
| `ANTHROPIC_API_KEY` | Headless `claude -p` decisions only (the decision subprocess sees nothing else) | Same file-swap procedure. Alternative: `claude login` on the host and leave it unset. |
| `TELEGRAM_BOT_TOKEN` | Clarifications, alerts, heartbeat | @BotFather → revoke/regenerate, update `.env`. If using the plugin-env fallback, rotate there instead. |

`deploy.sh` never overwrites an existing remote `.env` — rotations are always
an explicit `scp`.

## Failure signatures

| Symptom | Meaning |
|---|---|
| Telegram: "N consecutive failed runs" (at 3, then ~6-hourly) | Tick is crashing — read the newest `logs/run-*.log` |
| Daily heartbeat missing | Host asleep/offline, launchd agent unloaded, or Telegram token dead — the agent cannot tell you itself, so treat a silent day as an incident |
| Telegram: "contention" / "queue saturated" | Another consumer (webhook or second poller) on the same bot token — switch to a dedicated bot |
| Telegram: "stale inflight … too old to replay safely" | A crash left a journal older than 12 h. Check the Resend dashboard **Sent** tab for whether the reply went out, handle the email manually; the journal has already been cleared |
| Telegram: "Surge guard: N new emails" | Batch was skipped, nothing sent. Review the Resend Receiving inbox; genuinely important mail must be answered manually (skipped mail is marked processed) |
| Log: "another tick holds the lock" every tick | A wedged run. The lock self-reclaims after 40 min; if it persists, check for a hung `node`/`claude` process and kill it |

## Recovery

1. **Read the newest log:** `ls -t ~/email-triage-agent/logs/run-*.log | head -1 | xargs tail -60`.
2. **Run a manual dry tick:** `cd ~/email-triage-agent && EA_SKIP_TELEGRAM_READ=1 node src/run.js --dry-run` — exercises everything except sends/state writes.
3. **Crashed mid-action?** Do nothing — the inflight journal replays the same
   decision on the next tick, idempotently (up to 3 attempts, then it alerts and
   gives up).
4. **Redeploy from a clean checkout:** `bash scripts/deploy.sh <host>` — rsync
   excludes `state/`, so redeploys never touch history.
5. **Full reset (last resort):** stop the agent, move `state/` aside, restart.
   The next run re-baselines the entire inbox and replies to nothing — safe, but
   any pending clarifications are forgotten.

## Invariants worth knowing before touching anything

- `processed.jsonl` is append-only and is the only thing standing between the
  agent and re-answering old mail. Never truncate it while the agent is live.
- Timing chain: 20 min LLM budget < 25 min watchdog < 40 min stale-lock
  reclaim < 12 h inflight replay ceiling < 24 h Resend idempotency window.
  Change one, re-derive the rest.
- The decision subprocess env contains only `PATH/HOME/USER/TMPDIR` (+
  `ANTHROPIC_API_KEY`) — keep it that way; its input is attacker-controlled.
