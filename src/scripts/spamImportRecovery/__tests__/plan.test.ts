import { test } from "node:test";
import assert from "node:assert/strict";
import {
  type GmailRow,
  type ImportedTicket,
  type PartLike,
  type PlanRow,
  baseSubject,
  chooseSender,
  csvRecords,
  findDuplicate,
  findEarlierThread,
  followUpBase,
  htmlToText,
  lostReplies,
  matchRows,
  parseCsv,
  parseGmailExport,
  parseImportedTicket,
  planRowProblem,
  planRowsFromCsv,
  planRowToCells,
  PLAN_COLUMNS,
  resolveFollowUpChains,
  senderBlockReason,
  toCsv,
} from "../plan";

const JUNK = new Set(["support@postiz.com", "d7n4qsa4@postiz-9183ded888ad.intercom-mail.com"]);

const ticket = (over: Partial<ImportedTicket>): ImportedTicket => ({
  id: "1",
  createdAt: 1_000_000,
  open: true,
  subject: "Fwd: Hello",
  bodyHtml: "<div>Hi there team, my posts are failing every night since Monday</div>",
  title: "Fwd: Hello",
  authorEmail: "support@postiz.com",
  participantIds: ["junk"],
  tagIds: [],
  ticketId: "1",
  hasAdminReply: false,
  ...over,
});

const row = (over: Partial<GmailRow>): GmailRow => ({
  forwardId: "f1",
  forwardSentAt: 1_000_000,
  forwardSubject: "Fwd: Hello",
  match: "thread",
  candidateSenders: 1,
  originalMessageId: "<m@x>",
  originalDate: 900_000,
  originalFrom: "Jane <jane@example.com>",
  originalReplyTo: "",
  originalSubject: "Hello",
  originalLocation: "spam",
  originalBodyStart: "Hi there team, my posts are failing every night since Monday",
  ...over,
});

const comment = (over: Partial<PartLike>): PartLike => ({
  id: "p1",
  partType: "comment",
  authorType: "admin",
  authorId: "a1",
  body: "<p>Hi Alan, we looped in our developer.</p>",
  recipients: [{ email: "support@postiz.com", dropped: true }],
  ...over,
});

test("parseCsv handles quotes, commas, newlines, CRLF and a BOM", () => {
  const text = '﻿a,b,c\r\n"x, y","he said ""hi""","line1\nline2"\r\nlast,,\n';
  assert.deepEqual(parseCsv(text), [
    ["a", "b", "c"],
    ["x, y", 'he said "hi"', "line1\nline2"],
    ["last", "", ""],
  ]);
});

test("toCsv round-trips through parseCsv", () => {
  const rows = [["id", "text"], ["1", 'a, "b"\nc']];
  assert.deepEqual(parseCsv(toCsv(rows)), rows);
});

test("csvRecords drops the apostrophe Sheets keeps before a formula character", () => {
  const recs = csvRecords("a,b\n'=1+1,'plain\n");
  assert.equal(recs[0].a, "=1+1");
  assert.equal(recs[0].b, "'plain");
});

test("parseGmailExport reads the Apps Script columns", () => {
  const csv = toCsv([
    ["forward_id", "forward_sent_at", "forward_subject", "match", "candidates", "candidate_senders", "original_date", "original_from", "original_reply_to", "original_location"],
    ["f9", "2026-11-18T02:28:05.000Z", "Fwd: Hi", "thread", "1", "1", "2026-11-10T08:00:00.000Z", "A <a@b.co>", "", "spam"],
  ]);
  const [r] = parseGmailExport(csv);
  assert.equal(r.forwardId, "f9");
  assert.equal(r.forwardSentAt, Date.parse("2026-11-18T02:28:05Z") / 1000);
  assert.equal(r.originalDate, Date.parse("2026-11-10T08:00:00Z") / 1000);
  assert.equal(r.originalLocation, "spam");
});

test("htmlToText decodes entities and drops zero-width characters", () => {
  assert.equal(htmlToText("<p>a&amp;b&#39;c&#x41;<br>​d﻿</p>"), "a&b'cA\nd\n");
});

test("matchRows pairs by subject and the closest send time", () => {
  const t1 = ticket({ id: "t1", createdAt: 1000, subject: "Fwd: Same" });
  const t2 = ticket({ id: "t2", createdAt: 1010, subject: "Fwd: Same" });
  const r1 = row({ forwardId: "r1", forwardSentAt: 1009, forwardSubject: "Fwd: Same" });
  const r2 = row({ forwardId: "r2", forwardSentAt: 999, forwardSubject: "Fwd: Same" });
  const m = matchRows([t1, t2], [r1, r2]);
  assert.equal(m.get("t1")?.forwardId, "r2");
  assert.equal(m.get("t2")?.forwardId, "r1");
});

test("matchRows ignores a subject match outside the time window", () => {
  const m = matchRows([ticket({ createdAt: 10_000 })], [row({ forwardSentAt: 1 })]);
  assert.equal(m.size, 0);
});

test("matchRows falls back to time and opening words when Intercom mangled the subject", () => {
  const t = ticket({ subject: "Fwd: ���", createdAt: 5000 });
  const r = row({ forwardSubject: "Fwd: Привет", forwardSentAt: 5003 });
  assert.equal(matchRows([t], [r]).get("1")?.forwardId, "f1");
});

test("matchRows compares Intercom's HTML subject with Gmail's plain one", () => {
  const t = ticket({ subject: htmlToText('<p>Fwd: Cancel &amp; refund: <a href="mailto:x@y.z">x@y.z</a></p>') });
  const r = row({ forwardSubject: "Fwd: Cancel & refund: x@y.z" });
  assert.equal(matchRows([t], [r]).size, 1);
});

test("chooseSender prefers a different Reply-To and keeps the From name otherwise", () => {
  assert.deepEqual(chooseSender({ originalFrom: "Form <noreply@forms.io>", originalReplyTo: "Jo <jo@x.io>" }), {
    email: "jo@x.io",
    name: "Jo",
    via: "reply-to",
  });
  assert.deepEqual(chooseSender({ originalFrom: '"Jane Doe" <Jane@Example.com>', originalReplyTo: "jane@example.com" }), {
    email: "jane@example.com",
    name: "Jane Doe",
    via: "from",
  });
  assert.equal(chooseSender({ originalFrom: "", originalReplyTo: "" }), null);
});

test("senderBlockReason refuses import, Postiz, teammate and no-reply addresses", () => {
  const team = new Set(["mate@other.io"]);
  assert.ok(senderBlockReason("support@postiz.com", team));
  assert.ok(senderBlockReason("nevo@postiz.com", team));
  assert.ok(senderBlockReason("x@postiz-1.intercom-mail.com", team));
  assert.ok(senderBlockReason("mate@other.io", team));
  assert.ok(senderBlockReason("no-reply@stripe.com", team));
  assert.ok(senderBlockReason("mailer-daemon@googlemail.com", team));
  assert.equal(senderBlockReason("jane@example.com", team), null);
});

test("followUpBase finds replies under the import's Fwd:", () => {
  assert.equal(followUpBase("Fwd: Re: Card declined at Pro checkout"), "card declined at pro checkout");
  assert.equal(followUpBase("Fwd: RE: *URGENT* My Subscription"), "*urgent* my subscription");
  assert.equal(followUpBase("Fwd: Hello"), null);
  assert.equal(followUpBase("Fwd: Fwd: Hello"), null);
  assert.equal(baseSubject("Re: Fwd: AW: Topic"), "topic");
});

test("lostReplies: a reply sent to support@ then to the inbound address is resent once, newest copy", () => {
  const parts = [
    comment({ id: "p1", body: "<p>Hi Alan,<br>​<br>we looped in our developer.</p>" }),
    comment({
      id: "p2",
      body: "<p>Hi Alan,<br>​<br>we looped in our developer. </p>",
      recipients: [{ email: "d7n4qsa4@postiz-9183ded888ad.intercom-mail.com", dropped: false }],
    }),
  ];
  const lost = lostReplies(parts, JUNK);
  assert.equal(lost.length, 1);
  assert.deepEqual(lost[0].partIds, ["p1", "p2"]);
  assert.match(lost[0].body, /developer\. <\/p>$/);
});

test("lostReplies: a text that reached the customer after a hand repair is not resent", () => {
  const parts = [
    comment({ id: "p1" }),
    comment({ id: "p2", recipients: [{ email: "rickori@gmail.com", dropped: false }] }),
  ];
  assert.deepEqual(lostReplies(parts, JUNK), []);
});

test("lostReplies ignores notes, bot comments and empty bodies", () => {
  const parts = [
    comment({ id: "n", partType: "note" }),
    comment({ id: "b", authorType: "bot", body: "<p>Are you still there?</p>" }),
    comment({ id: "e", body: "<p> </p>" }),
  ];
  assert.deepEqual(lostReplies(parts, JUNK), []);
});

test("lostReplies treats a comment without email headers as lost", () => {
  assert.equal(lostReplies([comment({ recipients: null })], JUNK).length, 1);
});

test("findDuplicate takes the first customer-started conversation after the email", () => {
  const convs = [
    { id: "old", createdAt: 100, title: "x", customerInitiated: true },
    { id: "outbound", createdAt: 300, title: "Welcome", customerInitiated: false },
    { id: "late", createdAt: 500, title: "y", customerInitiated: true },
    { id: "again", createdAt: 400, title: "z", customerInitiated: true },
  ];
  assert.equal(findDuplicate(200, convs)?.id, "again");
  assert.equal(findDuplicate(600, convs), null);
});

test("findEarlierThread matches the base subject before the follow-up", () => {
  const convs = [
    { id: "a", createdAt: 100, title: "Card declined at Pro checkout", customerInitiated: true },
    { id: "b", createdAt: 300, title: "Re: Card declined at Pro checkout", customerInitiated: true },
    { id: "c", createdAt: 50, title: "Other", customerInitiated: true },
  ];
  assert.equal(findEarlierThread("card declined at pro checkout", 200, convs)?.id, "a");
  assert.equal(findEarlierThread("card declined at pro checkout", 400, convs)?.id, "b");
  assert.equal(findEarlierThread("nothing", 400, convs), null);
});

test("plan rows survive the CSV and edited rows are validated", () => {
  const r: PlanRow = {
    ticketId: "215476900416211",
    action: "repair",
    reason: "x",
    senderEmail: "a@b.co",
    senderName: "A",
    senderVia: "from",
    linkedConversation: "",
    linkedTitle: "",
    lostReplies: 1,
    originalDate: "2026-11-10T08:00:00.000Z",
    originalMessageId: "<m@x>",
    originalLocation: "spam",
    match: "thread",
    subject: "Fwd: a, \"b\"",
  };
  const [back] = planRowsFromCsv(toCsv([[...PLAN_COLUMNS], planRowToCells(r)]));
  assert.deepEqual(back, r);
  assert.equal(planRowProblem(back), null);
  assert.match(planRowProblem({ ...back, action: "nope" as PlanRow["action"] }) ?? "", /unknown action/);
  assert.match(planRowProblem({ ...back, senderEmail: "" }) ?? "", /sender_email/);
  assert.match(planRowProblem({ ...back, action: "duplicate" }) ?? "", /linked_conversation/);
});

test("parseImportedTicket reads what the plan needs from a search hit", () => {
  const t = parseImportedTicket({
    id: 215476900416211,
    created_at: 1794968885,
    state: "open",
    open: true,
    title: "Fwd: AI video clipping",
    source: { subject: "<p>Fwd: AI video &amp; clipping</p>", body: "<div>Hi</div>", author: { email: "Support@Postiz.com" } },
    contacts: { contacts: [{ id: "6b01" }] },
    tags: { tags: [{ id: "17100571" }] },
    ticket: { id: 215476900416211 },
    statistics: { last_admin_reply_at: 1795289295 },
  });
  assert.ok(t);
  assert.equal(t.id, "215476900416211");
  assert.equal(t.subject, "Fwd: AI video & clipping");
  assert.equal(t.authorEmail, "support@postiz.com");
  assert.deepEqual(t.participantIds, ["6b01"]);
  assert.deepEqual(t.tagIds, ["17100571"]);
  assert.equal(t.ticketId, "215476900416211");
  assert.equal(t.hasAdminReply, true);
});

test("resolveFollowUpChains moves a follow-up past moved and closed imports to the thread that stays", () => {
  const base: PlanRow = {
    ticketId: "",
    action: "repair",
    reason: "",
    senderEmail: "a@b.co",
    senderName: "",
    senderVia: "from",
    linkedConversation: "",
    linkedTitle: "",
    lostReplies: 0,
    originalDate: "",
    originalMessageId: "",
    originalLocation: "",
    match: "thread",
    subject: "",
  };
  const rows: PlanRow[] = [
    { ...base, ticketId: "1", action: "follow-up", linkedConversation: "2", linkedTitle: "t2" },
    { ...base, ticketId: "2", action: "follow-up", linkedConversation: "3", linkedTitle: "t3" },
    { ...base, ticketId: "3", action: "repair" },
    { ...base, ticketId: "4", action: "follow-up", linkedConversation: "5", linkedTitle: "t5" },
    { ...base, ticketId: "5", action: "duplicate", linkedConversation: "900", linkedTitle: "existing" },
    { ...base, ticketId: "6", action: "follow-up", linkedConversation: "901", linkedTitle: "outside" },
  ];
  resolveFollowUpChains(rows);
  assert.deepEqual(
    rows.map((r) => [r.ticketId, r.linkedConversation, r.linkedTitle]),
    [
      ["1", "3", "t3"],
      ["2", "3", "t3"],
      ["3", "", ""],
      ["4", "900", "existing"],
      ["5", "900", "existing"],
      ["6", "901", "outside"],
    ]
  );
});
