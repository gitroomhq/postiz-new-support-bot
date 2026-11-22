// Spam import recovery, Intercom half. Runs on a laptop through Agent Vault,
// which adds the Intercom token to every request:
//
//   av node_modules/.bin/ts-node --transpile-only src/scripts/spamImportRecovery/recover.ts \
//     plan --gmail <export.csv> --out <dir>
//   av node_modules/.bin/ts-node --transpile-only src/scripts/spamImportRecovery/recover.ts \
//     apply --plan <dir>/plan.csv [--only <id,id>] [--limit <n>]
//
// plan only reads. It writes plan.csv, one row per imported ticket; its action,
// sender_email, sender_name and linked_conversation columns may be edited before
// apply, which runs exactly that file. Apply records each finished step next to
// the plan (plan.csv.applied.json), so running it again carries on.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SettingsStore } from "../../config/SettingsStore";
import { IntercomClient, IntercomHttpError } from "../../intercom/IntercomClient";
import { ensureEmailContact, type EmailContactMatch } from "../../intercom/emailContact";
import { escapeHtmlText } from "../../intercom/IntercomEventExecutor";
import {
  type Action,
  type GmailRow,
  type ImportedTicket,
  type PlanRow,
  type SenderConversation,
  IMPORT_AUTHOR,
  IMPORT_WINDOW,
  INTERCOM_INBOUND,
  PLAN_COLUMNS,
  chooseSender,
  findDuplicate,
  findEarlierThread,
  followUpBase,
  htmlToText,
  isoOrEmpty,
  lostReplies,
  matchRows,
  parseGmailExport,
  parseImportedTicket,
  parsePart,
  planRowProblem,
  planRowToCells,
  planRowsFromCsv,
  resolveFollowUpChains,
  senderBlockReason,
  stripImportPrefix,
  toCsv,
} from "./plan";

const TEMP_TAG = "temp_bad-emails";
const JUNK_EMAILS = new Set([IMPORT_AUTHOR, INTERCOM_INBOUND]);
const WRITE_PAUSE_MS = 200;

type Args = Record<string, string>;

function parseArgs(argv: string[]): { command: string; args: Args } {
  const [command = "", ...rest] = argv;
  const args: Args = {};
  for (let i = 0; i < rest.length; i++) {
    const m = /^--([a-z-]+)$/.exec(rest[i]);
    if (!m) throw new Error(`unexpected argument ${rest[i]}`);
    args[m[1]] = rest[i + 1] ?? "";
    i++;
  }
  return { command, args };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const say = (line: string) => console.log(line);

function makeClient(region: string): IntercomClient {
  const settings = {
    intercomRegion: () => region,
    // Agent Vault's proxy replaces this with the real token.
    intercomAccessToken: () => "agent-vault",
  } as unknown as SettingsStore;
  return new IntercomClient(settings);
}

// Retries rate limits and server errors; everything else is the caller's.
async function call<T>(what: string, fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const retry = e instanceof IntercomHttpError && (e.status === 429 || e.status >= 500);
      if (!retry || attempt >= 5) throw e;
      const waitSec = (e as IntercomHttpError).retryAfterSeconds ?? 2 ** attempt;
      say(`  ${what}: HTTP ${(e as IntercomHttpError).status}, retrying in ${waitSec}s`);
      await sleep(waitSec * 1000);
    }
  }
}

async function write<T>(what: string, fn: () => Promise<T>): Promise<T> {
  const out = await call(what, fn);
  await sleep(WRITE_PAUSE_MS);
  return out;
}

async function searchAll(client: IntercomClient, query: object): Promise<unknown[]> {
  const out: unknown[] = [];
  let cursor: string | null = null;
  do {
    const page = await call("conversation search", () => client.searchConversationsByQueryRaw(query, cursor));
    out.push(...page.items);
    cursor = page.nextStartingAfter;
  } while (cursor);
  return out;
}

async function tagIdByName(client: IntercomClient, name: string): Promise<string | null> {
  const tags = await call("tags", () => client.listTags());
  return tags.find((t) => t.name.toLowerCase() === name.toLowerCase())?.id ?? null;
}

async function junkContactIds(client: IntercomClient): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const email of JUNK_EMAILS) {
    for (const c of await call("contact search", () => client.searchContactsByEmail(email))) ids.add(c.id);
  }
  return ids;
}

// Every conversation the import created, plus anything else carrying the temp
// tag (listed, never touched).
async function loadTickets(client: IntercomClient, tempTagId: string | null): Promise<{ imported: ImportedTicket[]; tagOnly: ImportedTicket[] }> {
  const raw = await searchAll(client, {
    operator: "AND",
    value: [
      { field: "source.author.email", operator: "=", value: IMPORT_AUTHOR },
      { field: "created_at", operator: ">", value: IMPORT_WINDOW.after },
      { field: "created_at", operator: "<", value: IMPORT_WINDOW.before },
    ],
  });
  const imported = raw.map(parseImportedTicket).filter((t): t is ImportedTicket => !!t);
  const ids = new Set(imported.map((t) => t.id));
  let tagOnly: ImportedTicket[] = [];
  if (tempTagId) {
    const tagged = await searchAll(client, { field: "tag_ids", operator: "=", value: tempTagId });
    tagOnly = tagged
      .map(parseImportedTicket)
      .filter((t): t is ImportedTicket => !!t && !ids.has(t.id));
  }
  return { imported, tagOnly };
}

async function senderConversations(client: IntercomClient, contactId: string, skip: Set<string>): Promise<SenderConversation[]> {
  const raw = await searchAll(client, { field: "contact_ids", operator: "=", value: contactId });
  const out: SenderConversation[] = [];
  for (const r of raw) {
    const o = r as { id?: string | number; created_at?: number; title?: string | null; source?: { subject?: string | null; delivered_as?: string; author?: { type?: string } } };
    if (o.id == null || skip.has(String(o.id))) continue;
    const authorType = o.source?.author?.type ?? "";
    out.push({
      id: String(o.id),
      createdAt: Number(o.created_at) || 0,
      title: o.title || htmlToText(o.source?.subject ?? ""),
      customerInitiated: o.source?.delivered_as === "customer_initiated" || authorType === "user" || authorType === "lead",
    });
  }
  return out;
}

async function lostRepliesOf(client: IntercomClient, conversationId: string) {
  const raw = (await call("conversation get", () => client.getConversationRaw(conversationId))) as {
    conversation_parts?: { conversation_parts?: unknown[] };
  } | null;
  const parts = (raw?.conversation_parts?.conversation_parts ?? []).map(parsePart).filter((p): p is NonNullable<typeof p> => !!p);
  return lostReplies(parts, JUNK_EMAILS);
}

function pickContact(matches: Array<{ id: string; role: "user" | "lead" | null }>) {
  return matches.find((m) => m.role === "user") ?? matches.find((m) => m.role === "lead") ?? null;
}

// ---- plan ----

async function plan(client: IntercomClient, args: Args): Promise<void> {
  if (!args.gmail || !args.out) throw new Error("plan needs --gmail <export.csv> --out <dir>");
  const rows = parseGmailExport(readFileSync(args.gmail, "utf8"));
  say(`Gmail export: ${rows.length} forwards`);

  const admins = await call("admins", () => client.listAdmins());
  const teammates = new Set(admins.map((a) => a.email?.toLowerCase()).filter((e): e is string => !!e));
  const junkIds = await junkContactIds(client);
  const tempTagId = await tagIdByName(client, TEMP_TAG);
  if (!tempTagId) say(`warning: no tag named ${TEMP_TAG}`);

  const { imported, tagOnly } = await loadTickets(client, tempTagId);
  say(`Intercom: ${imported.length} imported tickets, ${tagOnly.length} more carry ${TEMP_TAG}`);
  const importIds = new Set(imported.map((t) => t.id));
  const matched = matchRows(imported, rows);

  const out = new Map<string, PlanRow>();
  const senderOf = new Map<string, { email: string; sentAt: number }>();
  const blank = (t: ImportedTicket, action: Action, reason: string, row?: GmailRow): PlanRow => ({
    ticketId: t.id,
    action,
    reason,
    senderEmail: "",
    senderName: "",
    senderVia: "",
    linkedConversation: "",
    linkedTitle: "",
    lostReplies: 0,
    originalDate: isoOrEmpty(row?.originalDate ?? null),
    originalMessageId: row?.originalMessageId ?? "",
    originalLocation: row?.originalLocation ?? "",
    match: row?.match ?? "",
    subject: t.subject,
  });

  let n = 0;
  for (const t of imported) {
    n++;
    if (n % 25 === 0) say(`  ${n}/${imported.length}`);
    const row = matched.get(t.id);
    const lost = t.hasAdminReply ? (await lostRepliesOf(client, t.id)).length : 0;

    if (!t.open) {
      out.set(t.id, blank(t, "closed", "already closed; only the temp tag is removed", row));
      continue;
    }
    if (t.participantIds.some((id) => !junkIds.has(id))) {
      out.set(t.id, { ...blank(t, "already-repaired", "a real contact is already attached", row), lostReplies: lost });
      continue;
    }
    if (!row) {
      out.set(t.id, blank(t, "unrecovered", "no forward with this subject and time in the Gmail export"));
      continue;
    }
    if (row.match === "none" || !row.match) {
      out.set(t.id, blank(t, "unrecovered", "original email not found in Gmail", row));
      continue;
    }
    if (row.match === "ambiguous") {
      out.set(t.id, blank(t, "unrecovered", `${row.candidateSenders} possible originals from different senders`, row));
      continue;
    }
    const sender = chooseSender(row);
    if (!sender) {
      out.set(t.id, blank(t, "unrecovered", "the original has no usable sender address", row));
      continue;
    }
    const blocked = senderBlockReason(sender.email, teammates);
    if (blocked) {
      out.set(t.id, { ...blank(t, "unrecovered", blocked, row), senderEmail: sender.email, senderVia: sender.via });
      continue;
    }
    const sentAt = row.originalDate ?? t.createdAt;
    senderOf.set(t.id, { email: sender.email, sentAt });
    const contact = pickContact(await call("contact search", () => client.searchContactsByEmail(sender.email)));
    const convs = contact ? await senderConversations(client, contact.id, importIds) : [];

    const base: PlanRow = {
      ...blank(t, "repair", contact ? "sender has an Intercom contact" : "sender gets a new contact", row),
      senderEmail: sender.email,
      senderName: sender.name ?? "",
      senderVia: sender.via,
      lostReplies: lost,
    };
    const followBase = followUpBase(t.subject);
    const earlier = followBase ? findEarlierThread(followBase, sentAt, convs) : null;
    if (earlier) {
      out.set(t.id, { ...base, action: "follow-up", reason: "reply to an earlier thread of this sender", linkedConversation: earlier.id, linkedTitle: earlier.title });
      continue;
    }
    const dup = findDuplicate(sentAt, convs);
    if (dup) {
      out.set(t.id, { ...base, action: "duplicate", reason: "the sender wrote again after this email", linkedConversation: dup.id, linkedTitle: dup.title });
      continue;
    }
    out.set(t.id, base);
  }

  // Follow-ups whose earlier thread is another import of the same sender: it is
  // repaired in this run, so the reply goes there.
  for (const t of imported) {
    const r = out.get(t.id);
    const me = senderOf.get(t.id);
    if (!r || r.action !== "repair" || !me) continue;
    const followBase = followUpBase(t.subject);
    if (!followBase) continue;
    const siblings: SenderConversation[] = imported
      .filter((o) => o.id !== t.id && senderOf.get(o.id)?.email === me.email && out.get(o.id)?.action === "repair")
      .map((o) => ({ id: o.id, createdAt: senderOf.get(o.id)!.sentAt, title: stripImportPrefix(o.subject), customerInitiated: true }));
    const earlier = findEarlierThread(followBase, me.sentAt, siblings);
    if (earlier) {
      out.set(t.id, { ...r, action: "follow-up", reason: "reply to another imported email of this sender", linkedConversation: earlier.id, linkedTitle: earlier.title });
    }
  }

  const planRows = [...out.values()];
  for (const t of tagOnly) {
    planRows.push({ ...blank(t, "skip", `carries ${TEMP_TAG} but was not created by the import`), subject: t.subject });
  }
  resolveFollowUpChains(planRows);
  if (!existsSync(args.out)) mkdirSync(args.out, { recursive: true });
  const planPath = join(args.out, "plan.csv");
  writeFileSync(planPath, toCsv([[...PLAN_COLUMNS], ...planRows.map(planRowToCells)]));

  const counts = new Map<string, number>();
  for (const r of planRows) counts.set(r.action, (counts.get(r.action) ?? 0) + 1);
  say(`\nplan written to ${planPath}`);
  for (const [action, count] of counts) say(`  ${action}: ${count}`);
  const lostTotal = planRows.reduce((s, r) => s + r.lostReplies, 0);
  say(`  lost replies to resend: ${lostTotal}`);
}

// ---- apply ----

const ORDER: Action[] = ["already-repaired", "repair", "follow-up", "duplicate", "unrecovered", "closed", "skip"];

class StepLog {
  private done: Record<string, string[]>;
  constructor(private path: string) {
    this.done = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, string[]>) : {};
  }
  has(ticketId: string, step: string): boolean {
    return this.done[ticketId]?.includes(step) ?? false;
  }
  async run(ticketId: string, step: string, fn: () => Promise<unknown>): Promise<void> {
    if (this.has(ticketId, step)) return;
    await fn();
    (this.done[ticketId] ??= []).push(step);
    writeFileSync(this.path, JSON.stringify(this.done, null, 1));
  }
}

async function apply(client: IntercomClient, args: Args): Promise<void> {
  if (!args.plan) throw new Error("apply needs --plan <plan.csv>");
  const rows = planRowsFromCsv(readFileSync(args.plan, "utf8"));
  const problems = rows.map((r) => [r.ticketId, planRowProblem(r)] as const).filter(([, p]) => p);
  if (problems.length > 0) {
    for (const [id, p] of problems) say(`plan row ${id}: ${p}`);
    throw new Error("fix the plan rows above first");
  }
  const only = args.only ? new Set(args.only.split(",").map((s) => s.trim())) : null;
  const limit = args.limit ? Number(args.limit) : Infinity;
  const todo = rows
    .filter((r) => !only || only.has(r.ticketId))
    // Oldest email first within an action, so replies land in sending order.
    .sort((a, b) => ORDER.indexOf(a.action) - ORDER.indexOf(b.action) || a.originalDate.localeCompare(b.originalDate))
    .slice(0, limit);

  const me = await call("me", () => client.getMe());
  const adminId = args.admin || me.id;
  const appId = me.appIdCode ?? "_";
  const link = (id: string) => `https://app.intercom.com/a/apps/${appId}/conversations/${id}`;
  const junkIds = await junkContactIds(client);
  const tempTagId = await tagIdByName(client, TEMP_TAG);
  const steps = new StepLog(join(dirname(args.plan), "plan.csv.applied.json"));
  say(`acting admin ${adminId}; ${todo.length} rows`);

  const untagTemp = async (id: string, live: ImportedTicket) => {
    if (!tempTagId || !live.tagIds.includes(tempTagId)) return;
    await steps.run(id, "untag", () => write("untag", () => client.untagConversation(id, tempTagId, adminId)));
  };
  const note = (id: string, step: string, html: string) =>
    steps.run(id, step, () => write("note", () => client.replyAsAdmin(id, { adminId, note: true, body: html })));
  const close = (id: string) => steps.run(id, "close", () => write("close", () => client.setConversationOpen(id, false, adminId)));
  const provenance = (r: PlanRow) =>
    [
      `<p>Sender: ${escapeHtmlText(r.senderEmail)}${r.senderVia === "reply-to" ? " (Reply-To)" : ""}</p>`,
      r.originalDate ? `<p>Sent: ${escapeHtmlText(r.originalDate)}</p>` : "",
      r.originalMessageId ? `<p>Message-ID: ${escapeHtmlText(r.originalMessageId)}</p>` : "",
      r.originalLocation ? `<p>Found in support@ Gmail: ${escapeHtmlText(r.originalLocation)}</p>` : "",
    ].join("");

  const contactFor = async (r: PlanRow): Promise<EmailContactMatch> =>
    call("contact", () =>
      ensureEmailContact(client, { email: r.senderEmail, name: r.senderName || null }, {
        beforeWrite: () => sleep(WRITE_PAUSE_MS),
        onWarn: (m) => say(`  ${m}`),
      })
    );

  // Detaches the import address and Intercom's inbound address, never the last
  // participant.
  const detachJunk = async (id: string) => {
    const participants = await call("participants", () => client.listConversationParticipants(id));
    const junk = participants.filter((p) => junkIds.has(p.id) || (p.email && JUNK_EMAILS.has(p.email)));
    if (junk.length === participants.length) throw new Error("only junk participants; attach the sender first");
    for (const p of junk) {
      const outcome = await write("detach", () => client.removeConversationParticipant(id, p.id, adminId));
      if (outcome === "unsupported") throw new Error("Intercom refused the participant endpoint");
    }
  };

  const stripTitle = async (id: string, live: ImportedTicket) => {
    const stripped = stripImportPrefix(live.title).trim();
    if (!live.ticketId || stripped === live.title.trim() || !stripped) return;
    await steps.run(id, "title", () =>
      write("title", () => client.updateTicket(live.ticketId!, { adminId, attributes: { _default_title_: stripped } }))
    );
  };

  const resendLost = async (id: string) => {
    for (const lr of await lostRepliesOf(client, id)) {
      await steps.run(id, `reply:${lr.partIds[0]}`, async () => {
        try {
          await write("resend", () => client.replyAsAdmin(id, { adminId: lr.adminId, body: lr.body }));
        } catch (e) {
          // A teammate who can no longer reply (removed seat): send it as the
          // acting admin instead of losing it again.
          if (!(e instanceof IntercomHttpError) || e.status === 429 || e.status >= 500) throw e;
          say(`  resend as ${lr.adminId} refused (${e.status}), sending as ${adminId}`);
          await write("resend", () => client.replyAsAdmin(id, { adminId, body: lr.body }));
        }
      });
    }
  };

  const counts = new Map<string, number>();
  for (const r of todo) {
    const id = r.ticketId;
    try {
      const live = parseImportedTicket(await call("conversation get", () => client.getConversationRaw(id)));
      if (!live) {
        say(`${id}: gone, skipped`);
        continue;
      }
      if (!live.open && (r.action === "repair" || r.action === "already-repaired" || r.action === "follow-up")) {
        // Closed since the plan was made: someone handled it.
        say(`${id}: closed since the plan, only the temp tag removed`);
        await untagTemp(id, live);
        continue;
      }
      switch (r.action) {
        case "repair": {
          const contact = await contactFor(r);
          await steps.run(id, "attach", async () => {
            const participants = await call("participants", () => client.listConversationParticipants(id));
            if (!participants.some((p) => p.id === contact.id)) {
              await write("attach", () => client.addConversationParticipant(id, contact.id, adminId));
            }
          });
          await steps.run(id, "detach", () => detachJunk(id));
          await note(id, "note", `<p><b>Spam import repaired</b></p>${provenance(r)}`);
          await stripTitle(id, live);
          await resendLost(id);
          await untagTemp(id, live);
          break;
        }
        case "already-repaired": {
          await steps.run(id, "detach", () => detachJunk(id));
          await stripTitle(id, live);
          await resendLost(id);
          await untagTemp(id, live);
          break;
        }
        case "follow-up": {
          const contact = await contactFor(r);
          const linked = r.linkedConversation;
          const sent = r.originalDate ? ` (sent ${escapeHtmlText(r.originalDate)})` : "";
          await steps.run(id, "forward", async () => {
            if (contact.role === "user") {
              await write("customer reply", () => client.replyAsContact(linked, { intercomUserId: contact.id, body: live.bodyHtml }));
              await write("note", () =>
                client.replyAsAdmin(linked, {
                  adminId,
                  note: true,
                  body: `<p><b>Spam import</b></p><p>The reply above was recovered from support@'s spam${sent}; import ticket ${escapeHtmlText(id)}.</p>`,
                })
              );
            } else {
              // Intercom refuses a lead as reply author.
              await write("note", () =>
                client.replyAsAdmin(linked, {
                  adminId,
                  note: true,
                  body: `<p><b>Spam import: follow-up from ${escapeHtmlText(r.senderEmail)}</b>${sent}</p>${live.bodyHtml}`,
                })
              );
              const target = parseImportedTicket(await call("conversation get", () => client.getConversationRaw(linked)));
              if (target && !target.open) await write("reopen", () => client.setConversationOpen(linked, true, adminId));
            }
          });
          await note(id, "note", `<p><b>Spam import: follow-up</b></p><p>Moved to <a href="${link(linked)}">conversation ${escapeHtmlText(linked)}</a>.</p>${provenance(r)}`);
          await untagTemp(id, live);
          await close(id);
          break;
        }
        case "duplicate": {
          const linked = r.linkedConversation;
          await note(id, "note", `<p><b>Spam import: duplicate</b></p><p>The sender wrote again in <a href="${link(linked)}">conversation ${escapeHtmlText(linked)}</a>.</p>${provenance(r)}`);
          await note(linked, `backlink:${id}`, `<p><b>Spam import</b></p><p>An earlier email from this sender was recovered from support@'s spam: <a href="${link(id)}">conversation ${escapeHtmlText(id)}</a>.</p>`);
          await untagTemp(id, live);
          await close(id);
          break;
        }
        case "unrecovered": {
          await note(id, "note", `<p><b>Spam import: sender not recovered</b></p><p>${escapeHtmlText(r.reason || "no original email found")}.</p>`);
          await untagTemp(id, live);
          await close(id);
          break;
        }
        case "closed":
          await untagTemp(id, live);
          break;
        case "skip":
          break;
      }
      counts.set(r.action, (counts.get(r.action) ?? 0) + 1);
      say(`${id}: ${r.action} done`);
    } catch (e) {
      counts.set("failed", (counts.get("failed") ?? 0) + 1);
      say(`${id}: ${r.action} FAILED: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  say("");
  for (const [action, count] of counts) say(`  ${action}: ${count}`);
}

async function main(): Promise<void> {
  const { command, args } = parseArgs(process.argv.slice(2));
  const client = makeClient(args.region || "us");
  if (command === "plan") return plan(client, args);
  if (command === "apply") return apply(client, args);
  throw new Error("usage: recover.ts plan --gmail <export.csv> --out <dir> | apply --plan <plan.csv> [--only <ids>] [--limit <n>] [--admin <id>]");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});

