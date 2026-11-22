// Pure half of the spam import recovery: reading the Gmail export, matching it
// to the imported tickets and deciding what happens to each. No I/O here, so
// every rule is unit-testable; recover.ts does the Intercom calls.

export const IMPORT_AUTHOR = "support@postiz.com";
export const INTERCOM_INBOUND = "d7n4qsa4@postiz-9183ded888ad.intercom-mail.com";
// The import sent every forward on 18 Nov 2026 between 02:21 and 02:28 UTC.
export const IMPORT_WINDOW = { after: Date.parse("2026-11-18T00:00:00Z") / 1000, before: Date.parse("2026-11-19T00:00:00Z") / 1000 };

export type Action = "repair" | "already-repaired" | "follow-up" | "duplicate" | "unrecovered" | "closed" | "skip";
export const ACTIONS: readonly Action[] = ["repair", "already-repaired", "follow-up", "duplicate", "unrecovered", "closed", "skip"];

// ---- CSV ----

// RFC 4180: quoted fields, doubled quotes, newlines inside quotes, CRLF or LF.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c !== ""));
}

export function toCsv(rows: Array<Array<string | number | null | undefined>>): string {
  const cell = (v: string | number | null | undefined) => {
    const s = v == null ? "" : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return rows.map((r) => r.map(cell).join(",")).join("\n") + "\n";
}

// Header-keyed records. A leading apostrophe the Sheets export kept in front
// of = + - @ is dropped.
export function csvRecords(text: string): Array<Record<string, string>> {
  const [header, ...rows] = parseCsv(text);
  if (!header) return [];
  const keys = header.map((h) => h.trim());
  return rows.map((r) => {
    const rec: Record<string, string> = {};
    keys.forEach((k, i) => {
      const v = r[i] ?? "";
      rec[k] = /^'[=+\-@]/.test(v) ? v.slice(1) : v;
    });
    return rec;
  });
}

// ---- Gmail export ----

export interface GmailRow {
  forwardId: string;
  forwardSentAt: number | null; // unix seconds
  forwardSubject: string;
  match: string;
  candidateSenders: number;
  originalMessageId: string;
  originalDate: number | null; // unix seconds
  originalFrom: string;
  originalReplyTo: string;
  originalSubject: string;
  originalLocation: string;
  originalBodyStart: string;
}

const unixOf = (iso: string): number | null => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
};

export function parseGmailExport(text: string): GmailRow[] {
  return csvRecords(text)
    .filter((r) => r.forward_id)
    .map((r) => ({
      forwardId: r.forward_id,
      forwardSentAt: unixOf(r.forward_sent_at ?? ""),
      forwardSubject: r.forward_subject ?? "",
      match: r.match ?? "",
      candidateSenders: Number(r.candidate_senders) || 0,
      originalMessageId: r.original_message_id ?? "",
      originalDate: unixOf(r.original_date ?? ""),
      originalFrom: r.original_from ?? "",
      originalReplyTo: r.original_reply_to ?? "",
      originalSubject: r.original_subject ?? "",
      originalLocation: r.original_location ?? "",
      originalBodyStart: r.original_body_start ?? "",
    }));
}

// ---- Text helpers ----

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[​-‍﻿]/g, "");
}

const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

export function normSubject(s: string): string {
  return collapse(htmlToText(s)).toLowerCase();
}

const FWD_PREFIX = /^\s*(?:fwd|fw)\s*:\s*/i;
const REPLY_PREFIX = /^\s*(?:re|aw|antw|sv|wg|tr|fwd|fw)\s*(?:\[\d+\])?\s*:\s*/i;

export function stripImportPrefix(subject: string): string {
  return subject.replace(FWD_PREFIX, "");
}

// Every leading Re:/Fwd:/Aw: (and friends) removed, normalized.
export function baseSubject(subject: string): string {
  let s = normSubject(subject);
  while (REPLY_PREFIX.test(s)) s = s.replace(REPLY_PREFIX, "");
  return s.trim();
}

// The base subject when the original (the import's Fwd: removed) was a reply.
export function followUpBase(importSubject: string): string | null {
  const original = stripImportPrefix(collapse(htmlToText(importSubject)));
  return /^\s*(?:re|aw|antw|sv)\s*(?:\[\d+\])?\s*:/i.test(original) ? baseSubject(original) || null : null;
}

// Same words the Apps Script fingerprints: letters and digits, links dropped.
export function fingerprint(text: string, words = 25): string {
  return text
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/<[^>]*>/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter((w) => w !== "")
    .slice(0, words)
    .join(" ");
}

// ---- Addresses ----

export interface Address {
  email: string;
  name: string | null;
}

// First address of a header value: `Name <a@b.c>`, `"Name" <a@b.c>`, `a@b.c`.
export function parseAddress(header: string): Address | null {
  const first = header.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)[0] ?? "";
  const angled = /<\s*([^<>\s]+@[^<>\s]+)\s*>/.exec(first);
  if (angled) {
    const name = first.slice(0, angled.index).replace(/["']/g, "").trim();
    return { email: angled[1].toLowerCase(), name: name || null };
  }
  const bare = /([^\s<>",;]+@[^\s<>",;]+\.[^\s<>",;]+)/.exec(first);
  return bare ? { email: bare[1].toLowerCase(), name: null } : null;
}

// Reply-To wins when set (it is where the sender asked replies to go); the
// From display name is kept when both name the same address.
export function chooseSender(row: Pick<GmailRow, "originalFrom" | "originalReplyTo">): (Address & { via: "reply-to" | "from" }) | null {
  const from = parseAddress(row.originalFrom);
  const replyTo = row.originalReplyTo ? parseAddress(row.originalReplyTo) : null;
  if (replyTo && replyTo.email !== from?.email) return { ...replyTo, via: "reply-to" };
  return from ? { ...from, via: "from" } : null;
}

const NO_REPLY = /^(?:no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|bounce[s]?)(?:[+.-][^@]*)?@/i;

// Why this address must not become the ticket's customer, or null when it may.
export function senderBlockReason(email: string, teammateEmails: Set<string>): string | null {
  const e = email.toLowerCase();
  if (e === IMPORT_AUTHOR || e === INTERCOM_INBOUND) return "the sender is the import address itself";
  if (e.endsWith("@postiz.com") || e.endsWith(".intercom-mail.com")) return "the sender is a Postiz or Intercom address";
  if (teammateEmails.has(e)) return "the sender is a teammate";
  if (NO_REPLY.test(e)) return "the sender is a no-reply address";
  return null;
}

// ---- Imported tickets ----

export interface ImportedTicket {
  id: string;
  createdAt: number;
  open: boolean;
  subject: string; // plain, as Intercom stored it (with the import's Fwd:)
  bodyHtml: string;
  title: string;
  authorEmail: string | null;
  participantIds: string[];
  tagIds: string[];
  ticketId: string | null;
  hasAdminReply: boolean;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

export function parseImportedTicket(raw: unknown): ImportedTicket | null {
  const o = obj(raw);
  const id = str(o?.id);
  if (!o || !id) return null;
  const source = obj(o.source);
  const author = obj(source?.author);
  const stats = obj(o.statistics);
  const ticket = obj(o.ticket);
  return {
    id,
    createdAt: Number(o.created_at) || 0,
    open: o.open === true || o.state === "open" || o.state === "snoozed",
    subject: collapse(htmlToText(str(source?.subject) ?? "")),
    bodyHtml: str(source?.body) ?? "",
    title: str(o.title) ?? "",
    authorEmail: str(author?.email)?.toLowerCase() ?? null,
    participantIds: arr(obj(o.contacts)?.contacts)
      .map((c) => str(obj(c)?.id))
      .filter((x): x is string => !!x),
    tagIds: arr(obj(o.tags)?.tags)
      .map((t) => str(obj(t)?.id))
      .filter((x): x is string => !!x),
    ticketId: str(ticket?.id),
    hasAdminReply: stats?.last_admin_reply_at != null,
  };
}

// Pairs each imported ticket with the forward that created it: same subject and
// a send time within the window, closest first. Tickets whose subject Intercom
// mangled fall back to time plus the opening words of the body.
export function matchRows(tickets: ImportedTicket[], rows: GmailRow[], windowSec = 300): Map<string, GmailRow> {
  const out = new Map<string, GmailRow>();
  const used = new Set<string>();
  const pairs: Array<{ t: ImportedTicket; r: GmailRow; delta: number }> = [];
  for (const t of tickets) {
    const subj = normSubject(t.subject);
    for (const r of rows) {
      if (r.forwardSentAt == null || normSubject(r.forwardSubject) !== subj) continue;
      const delta = Math.abs(r.forwardSentAt - t.createdAt);
      if (delta <= windowSec) pairs.push({ t, r, delta });
    }
  }
  const take = (list: typeof pairs) => {
    list.sort((a, b) => a.delta - b.delta);
    for (const p of list) {
      if (out.has(p.t.id) || used.has(p.r.forwardId)) continue;
      out.set(p.t.id, p.r);
      used.add(p.r.forwardId);
    }
  };
  take(pairs);

  const loose: typeof pairs = [];
  for (const t of tickets) {
    if (out.has(t.id)) continue;
    const words = fingerprint(htmlToText(t.bodyHtml), 8);
    if (words.split(" ").length < 4) continue;
    for (const r of rows) {
      if (used.has(r.forwardId) || r.forwardSentAt == null) continue;
      const delta = Math.abs(r.forwardSentAt - t.createdAt);
      if (delta <= 120 && fingerprint(r.originalBodyStart, 8) === words) loose.push({ t, r, delta });
    }
  }
  take(loose);
  return out;
}

// ---- Lost replies ----

export interface PartLike {
  id: string;
  partType: string;
  authorType: string;
  authorId: string;
  body: string;
  // null when Intercom recorded no email headers for the part.
  recipients: Array<{ email: string; dropped: boolean }> | null;
}

export function parsePart(raw: unknown): PartLike | null {
  const o = obj(raw);
  const id = str(o?.id);
  if (!o || !id) return null;
  const author = obj(o.author);
  const meta = obj(o.email_message_metadata);
  const headers = meta ? arr(meta.email_address_headers) : null;
  return {
    id,
    partType: str(o.part_type) ?? "",
    authorType: str(author?.type) ?? "",
    authorId: str(author?.id) ?? "",
    body: str(o.body) ?? "",
    recipients: headers
      ? headers
          .map((h) => obj(h))
          .filter((h): h is Obj => !!h && (h.type === "to" || h.type === "cc"))
          .map((h) => ({ email: (str(h.email_address) ?? "").toLowerCase(), dropped: h.drop_reason != null }))
      : null,
  };
}

export interface LostReply {
  adminId: string;
  body: string; // the newest copy's HTML
  partIds: string[];
}

// Teammate comments that reached no real address. A text counts as delivered
// when any copy of it reached someone (a hand repair resent it), and copies of
// one text are resent once.
export function lostReplies(parts: PartLike[], junkEmails: Set<string>): LostReply[] {
  const comments = parts.filter((p) => p.partType === "comment" && p.authorType === "admin" && htmlToText(p.body).trim());
  const key = (p: PartLike) => collapse(htmlToText(p.body)).toLowerCase();
  const delivered = new Set<string>();
  for (const p of comments) {
    if (p.recipients?.some((r) => !r.dropped && r.email && !junkEmails.has(r.email))) delivered.add(key(p));
  }
  const lost = new Map<string, LostReply>();
  for (const p of comments) {
    const k = key(p);
    if (delivered.has(k)) continue;
    const prev = lost.get(k);
    if (prev) {
      prev.partIds.push(p.id);
      prev.body = p.body;
      prev.adminId = p.authorId;
    } else {
      lost.set(k, { adminId: p.authorId, body: p.body, partIds: [p.id] });
    }
  }
  return [...lost.values()];
}

// ---- Decisions ----

export interface SenderConversation {
  id: string;
  createdAt: number;
  title: string;
  customerInitiated: boolean;
}

export interface PlanRow {
  ticketId: string;
  action: Action;
  reason: string;
  senderEmail: string;
  senderName: string;
  senderVia: string;
  linkedConversation: string;
  linkedTitle: string;
  lostReplies: number;
  originalDate: string;
  originalMessageId: string;
  originalLocation: string;
  match: string;
  subject: string;
}

export const PLAN_COLUMNS = [
  "ticket_id",
  "action",
  "reason",
  "sender_email",
  "sender_name",
  "sender_via",
  "linked_conversation",
  "linked_title",
  "lost_replies",
  "original_date",
  "original_message_id",
  "original_location",
  "match",
  "subject",
] as const;

export function planRowToCells(r: PlanRow): string[] {
  return [
    r.ticketId,
    r.action,
    r.reason,
    r.senderEmail,
    r.senderName,
    r.senderVia,
    r.linkedConversation,
    r.linkedTitle,
    String(r.lostReplies),
    r.originalDate,
    r.originalMessageId,
    r.originalLocation,
    r.match,
    r.subject,
  ];
}

export function planRowsFromCsv(text: string): PlanRow[] {
  return csvRecords(text)
    .filter((r) => r.ticket_id)
    .map((r) => ({
      ticketId: r.ticket_id.trim(),
      action: (r.action ?? "").trim() as Action,
      reason: r.reason ?? "",
      senderEmail: (r.sender_email ?? "").trim().toLowerCase(),
      senderName: (r.sender_name ?? "").trim(),
      senderVia: r.sender_via ?? "",
      linkedConversation: (r.linked_conversation ?? "").trim(),
      linkedTitle: r.linked_title ?? "",
      lostReplies: Number(r.lost_replies) || 0,
      originalDate: r.original_date ?? "",
      originalMessageId: r.original_message_id ?? "",
      originalLocation: r.original_location ?? "",
      match: r.match ?? "",
      subject: r.subject ?? "",
    }));
}

// What an edited plan row needs before apply may run it, or null when fine.
export function planRowProblem(r: PlanRow): string | null {
  if (!ACTIONS.includes(r.action)) return `unknown action "${r.action}"`;
  if ((r.action === "repair" || r.action === "follow-up") && !r.senderEmail) return `${r.action} needs sender_email`;
  if ((r.action === "duplicate" || r.action === "follow-up") && !/^\d+$/.test(r.linkedConversation)) {
    return `${r.action} needs linked_conversation`;
  }
  return null;
}

// The sender's earlier thread a follow-up belongs in: same base subject,
// created before the follow-up was sent, newest first.
export function findEarlierThread(base: string, sentAt: number, convs: SenderConversation[]): SenderConversation | null {
  const hits = convs.filter((c) => c.createdAt < sentAt && baseSubject(c.title) === base).sort((a, b) => b.createdAt - a.createdAt);
  return hits[0] ?? null;
}

// A conversation the sender started after the spam-filed email was sent:
// they wrote again, and that thread already carries the issue.
export function findDuplicate(sentAt: number, convs: SenderConversation[]): SenderConversation | null {
  const hits = convs.filter((c) => c.customerInitiated && c.createdAt > sentAt).sort((a, b) => a.createdAt - b.createdAt);
  return hits[0] ?? null;
}

// A follow-up pointing at another import that is itself moved (a follow-up)
// or closed (a duplicate) goes where that one goes, so every reply of a
// thread ends up in the one conversation that stays.
export function resolveFollowUpChains(rows: PlanRow[]): void {
  const byId = new Map(rows.map((r) => [r.ticketId, r]));
  for (const r of rows) {
    if (r.action !== "follow-up") continue;
    const seen = new Set([r.ticketId]);
    let target = byId.get(r.linkedConversation);
    while (target && (target.action === "follow-up" || target.action === "duplicate") && !seen.has(target.ticketId)) {
      seen.add(target.ticketId);
      r.linkedConversation = target.linkedConversation;
      r.linkedTitle = target.linkedTitle;
      target = byId.get(r.linkedConversation);
    }
  }
}

export function isoOrEmpty(unix: number | null): string {
  return unix == null ? "" : new Date(unix * 1000).toISOString();
}
