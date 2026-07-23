import crypto from "node:crypto";
import { Resend } from "resend";
import {
  EMAIL_BODY_CHAR_CAP, EXPIRE_AFTER_MS, HEARTBEAT_EVERY_MS,
  INFLIGHT_REPLAY_MAX_AGE_MS, MAX_EMAILS_PER_RUN, MAX_REPLIES_PER_RUN,
  MAX_REPLIES_PER_SENDER_PER_DAY, OWNER_EMAIL, REMINDER_AFTER_MS,
  REPLY_TO_ADDRESS, SURGE_THRESHOLD, WATCHDOG_MS,
} from "./config.js";
import { decideEmail, decideResume } from "./decide.js";
import {
  bodyText, fetchUnseen, getFull, header, listAllIds, parseAddr,
  senderAuthenticated, skipReason,
} from "./resend-in.js";
import { sendReply } from "./resend-out.js";
import {
  deleteInflight, deletePending, ensureDirs, getMeta, listInflight,
  listPending, loadEnv, loadProcessed, loadTgSeen, markProcessed, rateAllows,
  rateRecord, readInflight, saveTgSeen, setMeta, writeInflight, writePending,
} from "./state.js";
import { readOwnerMessages, sendMessage } from "./telegram.js";

const TAG_RE = /\[EA-([0-9a-f]{4})\]/i;
const MAX_REPLAY_ATTEMPTS = 3;

const tagFor = (emailId) =>
  crypto.createHash("sha256").update(emailId).digest("hex").slice(0, 4);

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// Append to processed.jsonl AND the in-memory set, so emails handled earlier
// in this tick (e.g. inflight replays) are invisible to fetchUnseen.
function mark(ctx, id, action, extra = {}) {
  ctx.processed.add(id);
  if (!ctx.dryRun) markProcessed(id, action, extra);
}

// Minimal copy of the original email kept in pending/inflight files so the
// resume/replay paths can decide AND thread a reply without re-fetching
// (Resend retention race). Includes the body — resumed decisions must see
// the original content, not just headers.
function emailSnapshot(email) {
  return {
    id: email.id,
    from: email.from,
    to: email.to,
    subject: email.subject,
    created_at: email.created_at,
    message_id: email.message_id,
    text: bodyText(email, EMAIL_BODY_CHAR_CAP),
    attachments: (email.attachments ?? []).map((a) => ({
      filename: a.filename, content_type: a.content_type,
    })),
    headers: {
      references: header(email.headers, "references") ?? "",
      "message-id": header(email.headers, "message-id") ?? email.message_id ?? "",
    },
  };
}

// ---- decision execution ----
// Journal -> side effect -> mark -> clear journal. Crash anywhere: the journal
// replays the SAME decision next tick (no re-deciding); the Resend
// idempotencyKey (ea:reply:<emailId>) makes replayed sends exactly-once.
// Returns: replied | clarified | ignored | deferred | rate-capped | skipped

async function executeDecision(ctx, email, decision, { isReplay = false } = {}) {
  const { resend, dryRun, counters } = ctx;

  const journal = () => {
    if (!dryRun && !isReplay) {
      // Preserve an existing journal's attempts/at: overwriting them would
      // reset the replay give-up counter and the stale-age clock.
      const prior = readInflight(email.id);
      writeInflight(email.id, {
        emailId: email.id, phase: "executing",
        at: prior?.at ?? new Date().toISOString(),
        attempts: prior?.attempts ?? 0,
        decision, email: emailSnapshot(email),
      });
    }
  };

  if (decision.action === "reply") {
    const sender = parseAddr(email.from);
    if (!sender) {
      await sendMessage(
        `I decided to reply to an email but its sender address is unparseable ` +
        `(${JSON.stringify(email.from)}, subject "${email.subject}"). Skipped — handle manually.`,
        { dryRun },
      );
      mark(ctx, email.id, "unparseable-sender");
      if (!dryRun) deleteInflight(email.id);
      return "skipped";
    }
    journal();
    if (counters.replies >= MAX_REPLIES_PER_RUN) {
      // Journal (if fresh) stays: next tick's recoverInflight retries the
      // exact same decision without another LLM call.
      log(`cap: per-run reply cap reached, deferring ${email.id} to next tick`);
      return "deferred";
    }
    if (!rateAllows(sender, MAX_REPLIES_PER_SENDER_PER_DAY)) {
      log(`cap: daily per-sender cap for ${sender}, marking rate-capped`);
      // Alert BEFORE clearing state: a crash costs a duplicate alert, not a silent drop.
      await sendMessage(
        `Rate cap: I've already replied to ${sender} ${MAX_REPLIES_PER_SENDER_PER_DAY}x today. ` +
        `Skipped their email "${email.subject}". Handle manually if it matters.`,
        { dryRun },
      );
      mark(ctx, email.id, "rate-capped", { sender });
      if (!dryRun) { deleteInflight(email.id); deletePending(email.id); }
      return "rate-capped";
    }
    const resendId = await sendReply(resend, email, decision.reply_text, { dryRun });
    counters.replies++;
    if (!dryRun) rateRecord(sender);
    mark(ctx, email.id, "reply", { resendId, reason: decision.reason });
    if (!dryRun) { deleteInflight(email.id); deletePending(email.id); }
    log(`replied to ${sender} for ${email.id} (${resendId})`);
    return "replied";
  }

  if (decision.action === "clarify") {
    journal(); // crash after the send replays this same clarify (duplicate DM, same tag — harmless) instead of re-deciding
    const tag = tagFor(email.id);
    const question =
      `[EA-${tag}] Email from ${email.from}\n` +
      `Subject: ${email.subject}\n\n` +
      `${decision.clarify_question}\n\n` +
      `Reply here mentioning [EA-${tag}] (or reply directly to this message). ` +
      `You can also email ${REPLY_TO_ADDRESS} with [EA-${tag}] in the subject.`;
    const sent = await sendMessage(question, { dryRun });
    if (!dryRun) {
      writePending(email.id, {
        emailId: email.id, tag,
        question: decision.clarify_question,
        stakes: decision.stakes,
        tgMessageId: sent.message_id,
        askedAt: new Date().toISOString(),
        remindedAt: null,
        answer: null,
        email: emailSnapshot(email),
      });
    }
    mark(ctx, email.id, "clarify-pending", { tag, reason: decision.reason });
    if (!dryRun) deleteInflight(email.id);
    log(`asked clarification [EA-${tag}] for ${email.id}`);
    return "clarified";
  }

  // ignore
  mark(ctx, email.id, "ignore", { reason: decision.reason });
  if (!dryRun) { deleteInflight(email.id); deletePending(email.id); }
  log(`ignored ${email.id}: ${decision.reason}`);
  return "ignored";
}

// ---- resume: a pending clarification that has a stored answer ----
// The answer was durably written into the pending file when it arrived
// (telegram or email channel), so this is crash-safe: until the pending file
// is deleted, every tick retries from the stored answer.

async function resumePending(ctx, pending) {
  log(`resuming [EA-${pending.tag}] via ${pending.answerSource}`);
  let decision;
  try {
    decision = await decideResume(pending.email, pending.question, pending.answer);
  } catch (err) {
    log(`resume decide failed for [EA-${pending.tag}]: ${err.message}`);
    // Alert BEFORE clearing the answer: a crash between costs a duplicate
    // alert, not a silently discarded answer.
    await sendMessage(
      `I couldn't process your answer for [EA-${pending.tag}] (${err.message}). ` +
      `Please answer again with different wording, or handle the email manually.`,
      { dryRun: ctx.dryRun },
    );
    if (!ctx.dryRun) {
      // Clear the answer so a persistently failing decide doesn't loop forever.
      writePending(pending.emailId, {
        ...pending, answer: null,
        decideFailures: (pending.decideFailures ?? 0) + 1,
      });
    }
    return;
  }

  if (decision.action === "clarify") {
    // Follow-up question: refresh the pending item. Persist first (with the
    // answer cleared) so a crash between here and the send just re-asks.
    if (!ctx.dryRun) {
      writePending(pending.emailId, {
        ...pending,
        question: decision.clarify_question,
        answer: null, answerSource: null,
        tgMessageId: null,
        askedAt: new Date().toISOString(),
        remindedAt: null,
      });
    }
    const sent = await sendMessage(
      `[EA-${pending.tag}] Follow-up on the email from ${pending.email.from}:\n\n` +
      `${decision.clarify_question}\n\nReply here mentioning [EA-${pending.tag}].`,
      { dryRun: ctx.dryRun },
    );
    if (!ctx.dryRun && sent.message_id) {
      writePending(pending.emailId, {
        ...pending,
        question: decision.clarify_question,
        answer: null, answerSource: null,
        tgMessageId: sent.message_id,
        askedAt: new Date().toISOString(),
        remindedAt: null,
      });
    }
    return;
  }

  const result = await executeDecision(ctx, pending.email, decision);
  if (result === "deferred") return; // pending (with answer) survives; next tick retries
  if (!ctx.dryRun) deletePending(pending.emailId);
  mark(ctx, pending.emailId, `resolved-${decision.action}`, {
    tag: pending.tag, via: pending.answerSource,
  });
}

async function resumeAnswered(ctx) {
  for (const p of listPending()) {
    if (!p.answer) continue;
    // Once resumed, retries belong to the inflight journal (with its attempt
    // cap) — re-deciding here would reset the counter and can flip the
    // decision. Also guard against the second same-tick pass re-deciding.
    if (ctx.resumed.has(p.emailId) || readInflight(p.emailId)) continue;
    ctx.resumed.add(p.emailId);
    try {
      await resumePending(ctx, p);
    } catch (err) {
      log(`resume [EA-${p.tag}] failed: ${err.message} — journal will retry next tick`);
    }
  }
}

// ---- phases ----

async function recoverInflight(ctx) {
  for (const journal of listInflight()) {
    try {
      const age = Date.now() - new Date(journal.at).getTime();
      if (age > INFLIGHT_REPLAY_MAX_AGE_MS) {
        // Outside Resend's 24h idempotency window a blind re-send could duplicate.
        log(`stale inflight ${journal.emailId} (${Math.round(age / 3600_000)}h) — alerting, not replaying`);
        await sendMessage(
          `I crashed mid-action on an email from ${journal.email.from} ` +
          `("${journal.email.subject}") and the journal is too old to replay safely. ` +
          `Check whether my reply went out (Resend dashboard) and handle manually. ` +
          `Any pending clarification for it is cancelled.`,
          { dryRun: ctx.dryRun },
        );
        mark(ctx, journal.emailId, "stale-inflight");
        // Delete the pending too: a surviving answered pending would re-send
        // outside the idempotency window (duplicate reply).
        if (!ctx.dryRun) { deleteInflight(journal.emailId); deletePending(journal.emailId); }
        continue;
      }
      const attempts = (journal.attempts ?? 0) + 1;
      if (attempts > MAX_REPLAY_ATTEMPTS) {
        log(`giving up on inflight ${journal.emailId} after ${journal.attempts} attempts`);
        await sendMessage(
          `I failed ${journal.attempts}x to execute my decision on the email from ` +
          `${journal.email.from} ("${journal.email.subject}"). Giving up — handle manually. ` +
          `Any pending clarification for it is cancelled.`,
          { dryRun: ctx.dryRun },
        );
        mark(ctx, journal.emailId, "replay-failed");
        if (!ctx.dryRun) { deleteInflight(journal.emailId); deletePending(journal.emailId); }
        continue;
      }
      if (!ctx.dryRun) writeInflight(journal.emailId, { ...journal, attempts });
      log(`replaying inflight ${journal.emailId} (attempt ${attempts})`);
      const result = await executeDecision(ctx, journal.email, journal.decision, { isReplay: true });
      if (result === "deferred" && !ctx.dryRun) {
        // A cap deferral is not a failure — restore the attempt counter.
        writeInflight(journal.emailId, { ...journal, attempts: journal.attempts ?? 0 });
      }
    } catch (err) {
      // One failing replay must not block the rest of the tick.
      log(`replay of ${journal.emailId} failed: ${err.message}`);
    }
  }
}

async function processTelegramAnswers(ctx) {
  if (process.env.EA_SKIP_TELEGRAM_READ === "1") {
    log("telegram read skipped (EA_SKIP_TELEGRAM_READ)");
    return;
  }
  const seen = loadTgSeen();
  const { contention, saturated, messages } = await readOwnerMessages(seen);

  const meta = getMeta();
  if (contention) {
    const streak = (meta.tgContentionStreak ?? 0) + 1;
    log(`CONTENTION: telegram getUpdates unavailable (streak ${streak})`);
    if (!ctx.dryRun) setMeta({ tgContentionStreak: streak });
    // 8 consecutive = ~4h of never reading answers: systemic (e.g. a webhook
    // was set on the shared bot), not transient. sendMessage still works.
    const lastAlert = meta.tgContentionAlertAt ? new Date(meta.tgContentionAlertAt).getTime() : 0;
    if (streak >= 8 && Date.now() - lastAlert > 24 * 3600_000) {
      await sendMessage(
        `I haven't been able to read Telegram replies for ${streak} consecutive runs ` +
        `(getUpdates conflict — possibly a webhook on this bot, or the interactive plugin). ` +
        `Answer clarifications by emailing ${REPLY_TO_ADDRESS} with the [EA-xxxx] tag instead, ` +
        `and consider a dedicated bot (see README).`,
        { dryRun: ctx.dryRun },
      );
      if (!ctx.dryRun) setMeta({ tgContentionAlertAt: new Date().toISOString() });
    }
    return;
  }
  if (!ctx.dryRun && (meta.tgContentionStreak ?? 0) > 0) setMeta({ tgContentionStreak: 0 });

  if (saturated) {
    const lastAlert = meta.tgSaturatedAlertAt ? new Date(meta.tgSaturatedAlertAt).getTime() : 0;
    if (Date.now() - lastAlert > 24 * 3600_000) {
      await sendMessage(
        `Telegram update queue is saturated (100+ unconfirmed updates) — I may be missing ` +
        `your newer replies. Answer via email (${REPLY_TO_ADDRESS} with the [EA-xxxx] tag), ` +
        `or set up a dedicated bot (README).`,
        { dryRun: ctx.dryRun },
      );
      if (!ctx.dryRun) setMeta({ tgSaturatedAlertAt: new Date().toISOString() });
    }
  }
  if (messages.length === 0) return;

  const pendings = listPending();
  const unanswered = pendings.filter((p) => !p.answer);
  for (const msg of messages) {
    let match = null;
    const tag = msg.text.match(TAG_RE)?.[1]?.toLowerCase();
    if (tag) match = pendings.find((p) => p.tag === tag);
    if (!match && msg.replyToMessageId) {
      match = pendings.find((p) => p.tgMessageId === msg.replyToMessageId);
    }
    // Untagged inference only when unambiguous, low-stakes, and the message is
    // newer than the question: an untagged "yes do it" typed for an interactive
    // session must never approve a high-stakes pending action.
    if (!match && unanswered.length === 1 && unanswered[0].stakes === "low") {
      match = unanswered[0];
      log(`untagged answer attributed to sole low-stakes pending [EA-${match.tag}]`);
    }
    if (!match) continue;

    // An answer must postdate its question — a stale update re-fetched after
    // a crash must not be re-attributed to a NEWER follow-up with the same tag.
    if (msg.date * 1000 <= new Date(match.askedAt).getTime()) {
      log(`stale update ${msg.updateId} predates [EA-${match.tag}] question — consuming without action`);
      if (!ctx.dryRun) { seen.add(msg.updateId); saveTgSeen(seen); }
      continue;
    }
    // Already answered (duplicate/re-fetched update): just consume it.
    if (match.answer) {
      if (!ctx.dryRun) { seen.add(msg.updateId); saveTgSeen(seen); }
      continue;
    }

    // Durably store the answer in the pending file FIRST, then persist the
    // consumed update id. Execution happens in resumeAnswered; a crash
    // anywhere between leaves state that converges next tick.
    if (!ctx.dryRun) {
      writePending(match.emailId, {
        ...match, answer: msg.text, answerSource: "telegram",
        answeredAt: new Date().toISOString(),
      });
      seen.add(msg.updateId);
      saveTgSeen(seen);
    }
    log(`stored telegram answer for [EA-${match.tag}]`);
    match.answer = msg.text; // duplicates in this batch hit the consume branch
    const ui = unanswered.indexOf(match);
    if (ui !== -1) unanswered.splice(ui, 1);
  }
}

async function sweepPending(ctx) {
  const now = Date.now();
  for (const p of listPending()) {
    if (p.answer) continue; // mid-resume; not waiting on the owner
    const age = now - new Date(p.askedAt).getTime();
    if (age > EXPIRE_AFTER_MS) {
      log(`expiring [EA-${p.tag}] after ${Math.round(age / 3600_000)}h`);
      // Alert first: a crash costs a duplicate alert, not a silent expiry.
      await sendMessage(
        `[EA-${p.tag}] expired unanswered (${Math.round(age / 3600_000)}h). ` +
        `I took no action on the email from ${p.email.from} ("${p.email.subject}").`,
        { dryRun: ctx.dryRun },
      );
      if (!ctx.dryRun) deletePending(p.emailId);
      mark(ctx, p.emailId, "expired", { tag: p.tag });
    } else if (age > REMINDER_AFTER_MS && !p.remindedAt) {
      log(`reminding [EA-${p.tag}]`);
      await sendMessage(
        `Reminder [EA-${p.tag}]: still waiting on your answer about the email from ` +
        `${p.email.from} ("${p.email.subject}"). If you already replied, my listener may ` +
        `have missed it — reply again mentioning [EA-${p.tag}], or email ${REPLY_TO_ADDRESS} ` +
        `with [EA-${p.tag}] in the subject.`,
        { dryRun: ctx.dryRun },
      );
      if (!ctx.dryRun) writePending(p.emailId, { ...p, remindedAt: new Date().toISOString() });
    }
  }
}

async function heartbeat(ctx) {
  const meta = getMeta();
  const last = meta.lastHeartbeat ? new Date(meta.lastHeartbeat).getTime() : 0;
  if (Date.now() - last < HEARTBEAT_EVERY_MS) return;
  await sendMessage(
    `Email triage agent heartbeat: alive. ${ctx.processed.size} emails processed all-time, ` +
    `${listPending().length} awaiting your answer.`,
    { dryRun: ctx.dryRun },
  );
  if (!ctx.dryRun) setMeta({ lastHeartbeat: new Date().toISOString() });
}

// Owner can resolve a pending item by EMAIL (contention-free channel): from
// the owner address, DKIM-aligned to the owner's domain, [EA-xxxx] in
// subject or body. The answer is stored durably; resumeAnswered executes it.
async function tryOwnerEmailAnswer(ctx, email, pendings) {
  const sender = parseAddr(email.from);
  if (sender !== OWNER_EMAIL) return false;
  const text = `${email.subject ?? ""}\n${bodyText(email, 4000) ?? ""}`;
  const tag = text.match(TAG_RE)?.[1]?.toLowerCase();
  if (!tag) return false;
  const match = pendings.find((p) => p.tag === tag);
  if (!match) {
    // Tag-bearing owner mail whose pending is gone (already resolved, or a
    // crash consumed the pending first): consume it — the owner's own answer
    // must never fall through to the LLM as a fresh email.
    log(`owner email ${email.id} references unknown/resolved [EA-${tag}] — consuming`);
    mark(ctx, email.id, "owner-answer-orphan", { tag });
    return true;
  }
  if (match.answer) {
    mark(ctx, email.id, "owner-answer-duplicate", { tag });
    return true;
  }
  const ownerDomain = OWNER_EMAIL.split("@")[1];
  if (!senderAuthenticated(email, ownerDomain)) {
    log(`owner-answer email ${email.id} FAILED domain-aligned auth — treating as forged`);
    await sendMessage(
      `Someone emailed an answer for [EA-${tag}] claiming to be you, but it failed ` +
      `DKIM/DMARC alignment for ${ownerDomain}. I ignored it. If it was really you, ` +
      `answer here on Telegram.`,
      { dryRun: ctx.dryRun },
    );
    mark(ctx, email.id, "spoofed-owner-answer");
    return true; // consumed (as a rejected attempt)
  }
  if (!ctx.dryRun) {
    writePending(match.emailId, {
      ...match, answer: bodyText(email, 4000) ?? email.subject,
      answerSource: "email", answeredAt: new Date().toISOString(),
    });
  }
  mark(ctx, email.id, "owner-answer", { tag });
  log(`stored email answer for [EA-${tag}]`);
  return true;
}

async function ingestNewEmails(ctx) {
  // Emails with an inflight journal are mid-execution: the journal owns their
  // retries. Re-deciding them here would reset the attempt counter and could
  // flip the journaled decision.
  for (const j of listInflight()) ctx.processed.add(j.emailId);

  const unseen = await fetchUnseen(ctx.resend, ctx.processed);
  log(`${unseen.length} unseen inbound email(s)`);
  if (unseen.length === 0) return;

  if (unseen.length > SURGE_THRESHOLD) {
    // Likely mail loop or spam wave. Skip the whole batch (recoverable: they
    // stay visible in the Resend dashboard) and tell the owner once.
    log(`surge: ${unseen.length} unseen — skipping batch`);
    await sendMessage(
      `Surge guard: ${unseen.length} new emails arrived at once (possible mail loop or ` +
      `spam wave). I marked them all skipped WITHOUT replying — review them in the ` +
      `Resend dashboard if any matter.`,
      { dryRun: ctx.dryRun },
    );
    for (const stub of unseen) mark(ctx, stub.id, "surge-skipped");
    return;
  }

  const pendings = listPending();
  for (const stub of unseen.slice(0, MAX_EMAILS_PER_RUN)) {
    if (ctx.processed.has(stub.id)) continue; // marked mid-loop (e.g. owner answers)
    const email = await getFull(ctx.resend, stub.id);
    if (!email) {
      log(`email ${stub.id} gone from Resend (retention race)`);
      mark(ctx, stub.id, "gone");
      continue;
    }

    const skip = skipReason(email);
    if (skip) {
      log(`skipping ${email.id}: ${skip}`);
      mark(ctx, email.id, "skipped", { reason: skip });
      continue;
    }

    if (await tryOwnerEmailAnswer(ctx, email, pendings)) continue;

    let decision;
    if (!bodyText(email, 100)) {
      // Empty/attachment-only: never let the LLM decide on a void.
      decision = {
        action: "clarify", stakes: "high", reason: "empty or attachment-only body",
        clarify_question:
          `This email has no readable text (attachments: ` +
          `${(email.attachments ?? []).map((a) => a.filename).join(", ") || "none"}). ` +
          `What should I do with it?`,
      };
    } else {
      try {
        decision = await decideEmail(email);
      } catch (err) {
        log(`decide failed for ${email.id}: ${err.message} — falling back to clarify`);
        decision = {
          action: "clarify", stakes: "high", reason: `decide error: ${err.message}`,
          clarify_question:
            `I couldn't analyze this email (${err.message}). ` +
            `Reply with "reply: <text>" to send a response, or "ignore".`,
        };
      }
    }

    // Autonomous replies only to authenticated senders: a spoofed From must
    // not turn the assistant into a backscatter source. Owner-directed
    // resumes are exempt (the owner explicitly approved those).
    const senderDomain = parseAddr(email.from)?.split("@")[1];
    if (decision.action === "reply" && !senderAuthenticated(email, senderDomain)) {
      log(`sender of ${email.id} not domain-authenticated — downgrading reply to clarify`);
      decision = {
        action: "clarify", stakes: "high",
        reason: `wanted to reply but sender failed DKIM/DMARC alignment`,
        clarify_question:
          `I drafted a reply but the sender (${email.from}) failed email authentication ` +
          `(possible spoof). Draft:\n\n${decision.reply_text}\n\nSend it? (yes/no/edit)`,
      };
    }

    log(`decision for ${email.id}: ${decision.action} (${decision.stakes}) — ${decision.reason}`);
    await executeDecision(ctx, email, decision);
  }
}

// ---- main ----

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const watchdog = setTimeout(() => {
    console.error("watchdog: run exceeded budget, exiting");
    process.exit(2);
  }, WATCHDOG_MS);
  watchdog.unref();

  loadEnv();
  ensureDirs();
  for (const key of [
    "RESEND_API_KEY", "EA_FROM_ADDRESS", "EA_OWNER_EMAIL",
    "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID",
  ]) {
    if (!process.env[key]) throw new Error(`${key} not set — see .env.example`);
  }
  const resend = new Resend(process.env.RESEND_API_KEY);
  const ctx = {
    resend, dryRun, counters: { replies: 0 },
    processed: loadProcessed(), resumed: new Set(),
  };

  // First run: baseline everything already in the inbox, reply to nothing.
  if (!getMeta().baselinedAt) {
    const ids = await listAllIds(resend);
    log(`first run: baselining ${ids.length} existing email(s)`);
    if (!dryRun) {
      for (const id of ids) markProcessed(id, "baseline");
      setMeta({ baselinedAt: new Date().toISOString() });
    }
    log("baseline created — normal processing starts next tick");
    return;
  }

  await recoverInflight(ctx);
  await processTelegramAnswers(ctx);
  await resumeAnswered(ctx);
  await sweepPending(ctx);
  await ingestNewEmails(ctx);
  await resumeAnswered(ctx); // owner answers that arrived by email this tick
  await heartbeat(ctx);

  if (!dryRun) setMeta({ consecutiveFailures: 0, lastRunAt: new Date().toISOString() });
  log("tick complete");
}

main().catch(async (err) => {
  console.error("RUN FAILED:", err);
  const dryRun = process.argv.includes("--dry-run");
  try {
    if (!dryRun) {
      loadEnv();
      ensureDirs();
      const failures = (getMeta().consecutiveFailures ?? 0) + 1;
      setMeta({ consecutiveFailures: failures });
      // Alert at 3, then re-alert every 12 (≈ every 6h) so a long outage
      // isn't a single easily-missed message.
      if (failures >= 3 && (failures === 3 || failures % 12 === 0)) {
        await sendMessage(
          `Email triage agent: ${failures} consecutive failed runs. Latest error: ${err.message}. ` +
          `Check logs/ in the app directory on the deployment host.`,
        );
      }
    }
  } catch (alertErr) {
    console.error("failure alert also failed:", alertErr.message);
  }
  process.exit(1);
});
