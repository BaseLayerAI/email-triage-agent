import { FROM_ADDRESS, REPLY_TO_ADDRESS, SELF_ADDRESSES, SIGNATURE } from "./config.js";
import { header, parseAddr } from "./resend-in.js";

// The ONLY email send path. Recipient is hard-locked to the original sender's
// From address — the LLM decision schema has no recipient field, and inbound
// Reply-To is deliberately ignored (spoofable redirection surface).
export async function sendReply(resend, orig, replyText, { dryRun = false } = {}) {
  const to = parseAddr(orig.from);
  if (!to) throw new Error(`unparseable sender, refusing to send: ${JSON.stringify(orig.from)}`);
  if (SELF_ADDRESSES.test(to)) throw new Error(`refusing self-addressed reply: ${to}`);

  const rawMsgId = orig.message_id ?? header(orig.headers, "message-id");
  const msgId = rawMsgId ? (rawMsgId.startsWith("<") ? rawMsgId : `<${rawMsgId}>`) : null;
  const priorRefs = (header(orig.headers, "references") ?? "").trim();

  const subject = /^re:/i.test(orig.subject ?? "")
    ? orig.subject
    : `Re: ${orig.subject ?? "(no subject)"}`;

  const payload = {
    from: FROM_ADDRESS,
    to: [to],
    replyTo: REPLY_TO_ADDRESS,
    subject,
    text: replyText + SIGNATURE,
    ...(msgId && {
      headers: {
        "In-Reply-To": msgId,
        References: priorRefs ? `${priorRefs} ${msgId}` : msgId,
      },
    }),
  };

  if (dryRun) {
    console.log(`[dry-run] would send to=${to} subject=${JSON.stringify(subject)}`);
    return "dry-run";
  }

  const { data, error } = await resend.emails.send(payload, {
    idempotencyKey: `ea:reply:${orig.id}`,
  });
  if (error) throw new Error(`emails.send failed: ${error.message}`);
  return data.id;
}
