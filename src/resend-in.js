import { SELF_ADDRESSES } from "./config.js";

const MAX_PAGES = 20; // safety valve; baseline guarantees old ids are seen well before this

export function header(headers, name) {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : undefined;
}

// Page newest-first until an entire page is already seen (baseline territory)
// or the list is exhausted. No early-break at the first known id — emails
// deferred by the per-run cap must remain reachable behind newer processed ones.
export async function fetchUnseen(resend, processedIds) {
  const unseen = [];
  let after;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { data, error } = await resend.emails.receiving.list({
      limit: 100,
      ...(after && { after }),
    });
    if (error) throw new Error(`receiving.list failed: ${error.message}`);
    const items = data.data;
    if (items.length === 0) break;
    const fresh = items.filter((e) => !processedIds.has(e.id));
    unseen.push(...fresh);
    if (!data.has_more || fresh.length === 0) break;
    after = items[items.length - 1].id;
    if (page === MAX_PAGES - 1) {
      console.warn(`fetchUnseen: hit ${MAX_PAGES}-page cap; older mail may be pending until backlog drains`);
    }
  }
  return unseen.sort((a, b) => a.created_at.localeCompare(b.created_at)); // oldest first
}

// First run: record every existing received email as baseline, process nothing.
export async function listAllIds(resend) {
  const ids = [];
  let after;
  for (let page = 0; page < 200; page++) {
    const { data, error } = await resend.emails.receiving.list({
      limit: 100,
      ...(after && { after }),
    });
    if (error) throw new Error(`receiving.list failed: ${error.message}`);
    ids.push(...data.data.map((e) => e.id));
    if (!data.has_more || data.data.length === 0) break;
    after = data.data[data.data.length - 1].id;
  }
  return ids;
}

export async function getFull(resend, id) {
  const { data, error } = await resend.emails.receiving.get(id);
  if (error) {
    // Retention race: listed but already gone. Check the typed contract
    // (error.name/statusCode), with the message regex as a fallback.
    if (error.name === "not_found" || error.statusCode === 404
        || /not.?found|404/i.test(error.message ?? "")) return null;
    throw new Error(`receiving.get(${id}) failed: ${error.message}`);
  }
  return data;
}

// Pre-LLM gate on cheap fields. Returns a skip reason or null.
export function skipReason(email) {
  const from = email.from ?? "";
  if (SELF_ADDRESSES.test(from)) return "self";
  if (/mailer-daemon@|postmaster@|no-?reply@|donotreply@/i.test(from)) return "automated-sender";
  const auto = header(email.headers, "auto-submitted");
  if (auto && auto.toLowerCase() !== "no") return "auto-submitted";
  const precedence = header(email.headers, "precedence");
  if (precedence && /bulk|list|junk/i.test(precedence)) return "bulk";
  return null;
}

// "a@b.com" from "Name <a@b.com>" or bare address; null if unparseable.
export function parseAddr(from) {
  const m = (from ?? "").match(/<([^<>\s]+@[^<>\s]+)>/) ?? (from ?? "").match(/^([^<>\s]+@[^<>\s]+)$/);
  return m ? m[1].toLowerCase() : null;
}

// Plain-text body for the LLM: prefer text, else strip HTML.
export function bodyText(email, cap) {
  let text = email.text?.trim();
  if (!text && email.html) {
    text = email.html
      .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  if (!text) return null; // attachment-only / empty — caller forces clarify
  return text.length > cap ? `${text.slice(0, cap)}\n[... truncated ...]` : text;
}

// Domain-aligned authentication gate. A raw dkim=pass is meaningless — any
// attacker domain can sign its own mail. Require DMARC pass (which enforces
// From-domain alignment) or a DKIM pass aligned to the sender's domain.
// Tokens are anchored at stanza starts: attacker-echoed values inside other
// stanzas (e.g. smtp.mailfrom=dmarc=pass@evil.com) must not match.
export function senderAuthenticated(email, fromDomain) {
  const auth = header(email.headers, "authentication-results") ?? "";
  if (!fromDomain) return false;
  const esc = fromDomain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const dmarcStanza = auth.match(/(?:^|;)\s*dmarc=pass\b([^;]*)/i);
  if (dmarcStanza) {
    // If the stanza names the From domain it must be ours; absent, accept.
    const hf = dmarcStanza[1].match(/\bheader\.from=([^\s;]+)/i);
    if (!hf || hf[1].toLowerCase() === fromDomain.toLowerCase()) return true;
  }
  // DKIM alignment: header.d=/d= or Gmail's header.i=@domain form.
  return new RegExp(
    `(?:^|;)\\s*dkim=pass\\b[^;]*\\b(?:header\\.)?(?:d=${esc}|i=(?:[^;\\s]*@)?${esc})(?:\\s|;|$)`,
    "i",
  ).test(auth);
}
