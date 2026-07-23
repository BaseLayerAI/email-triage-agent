import { OWNER_TELEGRAM_ID, TELEGRAM_TEXT_CAP } from "./config.js";

function api(method) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN not set");
  return `https://api.telegram.org/bot${token}/${method}`;
}

// Attacker-controlled email fields get quoted into these messages: plain text
// only (no parse_mode), control chars stripped (keep \n and \t), hard length cap.
export function sanitize(text) {
  let clean = "";
  for (const ch of String(text ?? "")) {
    const code = ch.codePointAt(0);
    const isControl = (code < 32 && code !== 10 && code !== 9) || (code >= 127 && code <= 159);
    if (!isControl) clean += ch;
  }
  return clean.length > TELEGRAM_TEXT_CAP ? `${clean.slice(0, TELEGRAM_TEXT_CAP)}…` : clean;
}

export async function sendMessage(text, { dryRun = false } = {}) {
  if (dryRun) {
    console.log(`[dry-run] telegram: ${sanitize(text).slice(0, 200)}`);
    return { message_id: 0 };
  }
  const res = await fetch(api("sendMessage"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: OWNER_TELEGRAM_ID, text: sanitize(text) }),
  });
  const body = await res.json();
  if (!body.ok) throw new Error(`telegram sendMessage failed: ${body.description}`);
  return body.result;
}

// NON-DESTRUCTIVE read: no offset parameter, so we never confirm updates and
// never steal messages queued for the interactive telegram plugin (shared bot
// token). No allowed_updates either — that parameter is PERSISTENT server-side
// state and would silently reconfigure the shared bot; we filter client-side.
// The same updates come back every run until the plugin confirms them or
// Telegram expires them (24h); state/tg-seen.json dedupes our handling.
// 409 = another getUpdates consumer (plugin poll, or a webhook is set) —
// skip this cycle; the caller escalates if it persists.
export async function readOwnerMessages(seenUpdateIds) {
  const res = await fetch(`${api("getUpdates")}?timeout=0`);
  if (res.status === 409) return { contention: true, saturated: false, messages: [] };
  const body = await res.json();
  if (!body.ok) {
    if (body.error_code === 409) return { contention: true, saturated: false, messages: [] };
    throw new Error(`telegram getUpdates failed: ${body.description}`);
  }
  const updates = body.result ?? [];
  const messages = [];
  for (const update of updates) {
    if (seenUpdateIds.has(update.update_id)) continue;
    const msg = update.message;
    if (!msg?.text || msg.from?.id !== OWNER_TELEGRAM_ID) continue;
    messages.push({
      updateId: update.update_id,
      text: msg.text,
      date: msg.date, // unix seconds — guards stale-answer misattribution
      replyToMessageId: msg.reply_to_message?.message_id ?? null,
    });
  }
  // getUpdates without offset returns only the EARLIEST ~100 unconfirmed
  // updates: a full window means newer answers may be invisible behind it
  // (wedge) — surface that instead of reading "nothing new". A full window is
  // rare enough that alerting on size alone (daily-throttled) beats a
  // stricter test that misses the plugin-chatter case.
  const saturated = updates.length >= 100;
  return { contention: false, saturated, messages };
}
