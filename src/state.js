import fs from "node:fs";
import path from "node:path";
import { ROOT, STATE_DIR, TELEGRAM_PLUGIN_ENV, loadEnvFile } from "./config.js";

const PROCESSED = path.join(STATE_DIR, "processed.jsonl");
const PENDING_DIR = path.join(STATE_DIR, "pending");
const INFLIGHT_DIR = path.join(STATE_DIR, "inflight");
const TG_SEEN = path.join(STATE_DIR, "tg-seen.json");
const RATE = path.join(STATE_DIR, "rate.json");
const META = path.join(STATE_DIR, "meta.json"); // heartbeat, failures, surge alert, baseline marker

export function ensureDirs() {
  for (const d of [STATE_DIR, PENDING_DIR, INFLIGHT_DIR]) fs.mkdirSync(d, { recursive: true });
}

// config.js already loaded ROOT/.env at import time; re-running is a no-op.
// The extra step here is the shared-bot fallback: if no dedicated bot token
// was configured, borrow the Claude Code telegram plugin's token.
export function loadEnv() {
  loadEnvFile(path.join(ROOT, ".env"));
  if (!process.env.TELEGRAM_BOT_TOKEN) loadEnvFile(TELEGRAM_PLUGIN_ENV);
}

export function atomicWrite(file, content) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// ---- processed.jsonl: the "completed" flag ----

// Tolerates a torn final line (crash mid-append): bad lines are skipped.
export function loadProcessed() {
  const ids = new Set();
  if (!fs.existsSync(PROCESSED)) return ids;
  for (const line of fs.readFileSync(PROCESSED, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      ids.add(JSON.parse(line).id);
    } catch {
      // torn tail — the email will be re-fetched and re-processed idempotently
    }
  }
  return ids;
}

export function markProcessed(id, action, extra = {}) {
  const line = JSON.stringify({ id, action, at: new Date().toISOString(), ...extra });
  fs.appendFileSync(PROCESSED, line + "\n");
}

// ---- pending clarifications ----

export function writePending(emailId, obj) {
  atomicWrite(path.join(PENDING_DIR, `${emailId}.json`), JSON.stringify(obj, null, 2));
}

export function listPending() {
  return fs.readdirSync(PENDING_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson(path.join(PENDING_DIR, f), null))
    .filter(Boolean);
}

export function deletePending(emailId) {
  fs.rmSync(path.join(PENDING_DIR, `${emailId}.json`), { force: true });
}

// ---- inflight journal (crash-safe execute-then-mark) ----

export function writeInflight(emailId, obj) {
  atomicWrite(path.join(INFLIGHT_DIR, `${emailId}.json`), JSON.stringify(obj, null, 2));
}

export function readInflight(emailId) {
  return readJson(path.join(INFLIGHT_DIR, `${emailId}.json`), null);
}

export function listInflight() {
  return fs.readdirSync(INFLIGHT_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson(path.join(INFLIGHT_DIR, f), null))
    .filter(Boolean);
}

export function deleteInflight(emailId) {
  fs.rmSync(path.join(INFLIGHT_DIR, `${emailId}.json`), { force: true });
}

// ---- telegram seen update ids (we never confirm offsets — see telegram.js) ----

export function loadTgSeen() {
  return new Set(readJson(TG_SEEN, []));
}

export function saveTgSeen(seen) {
  // Cap growth: Telegram retains updates 24h; a few hundred ids is plenty.
  atomicWrite(TG_SEEN, JSON.stringify([...seen].slice(-500)));
}

// ---- per-sender daily reply rate ----

export function rateAllows(sender, maxPerDay) {
  const today = new Date().toISOString().slice(0, 10);
  const rate = readJson(RATE, {});
  const day = rate.date === today ? rate : { date: today, senders: {} };
  return (day.senders[sender.toLowerCase()] ?? 0) < maxPerDay;
}

export function rateRecord(sender) {
  const today = new Date().toISOString().slice(0, 10);
  const rate = readJson(RATE, {});
  const day = rate.date === today ? rate : { date: today, senders: {} };
  const key = sender.toLowerCase();
  day.senders[key] = (day.senders[key] ?? 0) + 1;
  atomicWrite(RATE, JSON.stringify(day));
}

// ---- misc run metadata ----

export function getMeta() {
  return readJson(META, {});
}

export function setMeta(patch) {
  atomicWrite(META, JSON.stringify({ ...getMeta(), ...patch }, null, 2));
}
