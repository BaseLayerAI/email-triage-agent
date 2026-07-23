import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Parse KEY=VALUE lines; already-set real env always wins.
export function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const [, key, raw] = m;
    if (process.env[key]) continue;
    process.env[key] = raw.replace(/^["']|["']$/g, "");
  }
}

// .env is loaded here, at import time, so the address constants below can be
// derived from it. Real environment variables always win over the file.
loadEnvFile(path.join(ROOT, ".env"));

// EA_STATE_DIR override keeps tests out of the real state
export const STATE_DIR = process.env.EA_STATE_DIR || path.join(ROOT, "state");
export const LOG_DIR = path.join(ROOT, "logs");

// "a@b.com" from "Name <a@b.com>" or a bare address.
const bareAddr = (s) =>
  (s ?? "").match(/<([^<>\s]+@[^<>\s]+)>/)?.[1] ?? (s ?? "").trim();

// Outbound identity. Must be on a Resend-verified sending domain.
// e.g. EA_FROM_ADDRESS="Assistant <assistant@example.com>"
export const FROM_ADDRESS = process.env.EA_FROM_ADDRESS || "Assistant <assistant@example.com>";
// Where replies should land — typically the Resend-managed receiving address
// (anything@<subdomain>.resend.app lands in the account's Receiving inbox —
// no DNS needed). Defaults to the bare EA_FROM_ADDRESS.
export const REPLY_TO_ADDRESS = process.env.EA_REPLY_TO_ADDRESS || bareAddr(FROM_ADDRESS);

// Addresses the assistant itself owns — never reply to these (mail-loop
// guard). Built from FROM/REPLY_TO plus EA_SELF_ADDRESSES, a comma-separated
// list where an entry starting with "@" matches ANY local part at that domain
// (use that for wildcard inbound domains like @yoursubdomain.resend.app).
function selfAddressRegex() {
  const entries = [
    bareAddr(FROM_ADDRESS),
    REPLY_TO_ADDRESS,
    ...(process.env.EA_SELF_ADDRESSES ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  ];
  const parts = [...new Set(entries.map((e) => {
    const esc = e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return e.startsWith("@") ? `[^<>\\s@]+${esc}` : esc;
  }))];
  return new RegExp(`(^|<|\\s)(${parts.join("|")})(>|$|\\s)`, "i");
}
export const SELF_ADDRESSES = selfAddressRegex();

// The owner's personal address — the only sender allowed to answer pending
// clarifications by email (still requires DKIM/DMARC alignment to its domain).
export const OWNER_EMAIL = (process.env.EA_OWNER_EMAIL || "owner@example.com").toLowerCase();
// The owner's Telegram numeric chat/user id (DMs with the bot).
export const OWNER_TELEGRAM_ID = Number(process.env.TELEGRAM_CHAT_ID || 0);

export const TELEGRAM_PLUGIN_ENV = path.join(
  os.homedir(), ".claude", "channels", "telegram", ".env",
);

export const MODEL = () => process.env.EA_MODEL || "sonnet";

// Caps and timing (lock/watchdog arithmetic: 240s x 5 = 20min LLM budget
// < 25min watchdog < 40min stale-lock reclaim in tick.sh)
export const MAX_REPLIES_PER_RUN = 5;
export const MAX_REPLIES_PER_SENDER_PER_DAY = 3;
export const MAX_EMAILS_PER_RUN = 5;
export const SURGE_THRESHOLD = 25;
export const CLAUDE_TIMEOUT_MS = 240_000;
export const CLAUDE_KILL_GRACE_MS = 10_000;
export const WATCHDOG_MS = 25 * 60_000;

export const REMINDER_AFTER_MS = 4 * 3600_000;
export const EXPIRE_AFTER_MS = 48 * 3600_000;
export const INFLIGHT_REPLAY_MAX_AGE_MS = 12 * 3600_000; // Resend idempotency window is 24h
export const HEARTBEAT_EVERY_MS = 24 * 3600_000;

export const EMAIL_BODY_CHAR_CAP = 8000;
export const TELEGRAM_TEXT_CAP = 4000;

export const SIGNATURE = process.env.EA_SIGNATURE
  || `\n\n—\nClaude, an AI email assistant\n${bareAddr(FROM_ADDRESS)}`;
