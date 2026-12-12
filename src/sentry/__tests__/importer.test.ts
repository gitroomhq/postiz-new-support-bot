import { test } from "node:test";
import assert from "node:assert/strict";
import { SentryFeedbackImporter } from "../SentryFeedbackImporter";
import { IntercomHttpError, type IntercomClient } from "../../intercom/IntercomClient";
import type { SentryFeedbackClient, SentryFeedbackContext, SentryFeedbackIssue } from "../SentryFeedbackClient";
import type { SentryFeedbackStore } from "../SentryFeedbackStore";
import type { SettingsStore } from "../../config/SettingsStore";

// Hand-rolled fakes (assignment.test.ts style): every Intercom/Sentry/store
// interaction lands in `ops` so call ORDER is assertable.

interface Harness {
  importer: SentryFeedbackImporter;
  ops: string[];
  // Conversation and note bodies, in the order they were sent.
  bodies: string[];
  ledger: Map<string, { status: string; attempts: number }>;
  recorded: Array<{ attemptAt: Date; lastSyncAt?: Date; watermarkAt?: Date; error: string | null }>;
}

interface HarnessOpts {
  issues?: SentryFeedbackIssue[];
  contexts?: Record<string, SentryFeedbackContext>;
  existingLedgerIds?: string[];
  emailMatches?: Array<{ id: string; role: "user" | "lead" | null }>;
  watermark?: Date;
  enabled?: boolean;
  configured?: boolean;
  teamId?: string | null;
  ticketTypeId?: string | null;
  projectSlugs?: string[];
  createContact409?: boolean;
  // The 409 body names the blocking record ("…already exists with id=X"), which
  // is the production shape that used to dead-letter an item forever.
  createContact409Id?: string;
  contactProbe?: { archived: boolean; role?: "user" | "lead" | null } | null;
  unarchiveFails?: boolean;
  searchAfter409?: Array<{ id: string; role: "user" | "lead" | null }>;
  failedRows?: unknown[];
  ledgerWriteFails?: boolean;
  failNthConversation?: number; // the Nth createConversation call throws
  convertFails?: "permanent" | "permanent-with-existing" | "transient";
  noteFails?: boolean;
  listFails?: boolean;
  replayQueryFails?: boolean;
  replayRows?: unknown[];
}

const issue = (id: string, iso: string, project = "postiz-web"): SentryFeedbackIssue => ({
  id,
  shortId: `POSTIZ-${id}`,
  title: "User Feedback",
  firstSeen: iso,
  permalink: `https://sentry.io/x/${id}`,
  projectSlug: project,
});

const context = (email: string | null, message = "hello"): SentryFeedbackContext => ({
  contactEmail: email,
  name: "Someone",
  message,
  identity: { userId: null, email, orgId: null, stripeCustomerId: null },
  url: "https://app.example.com/page",
});

function makeHarness(opts: HarnessOpts = {}): Harness {
  const ops: string[] = [];
  const bodies: string[] = [];
  const ledger = new Map<string, { status: string; attempts: number }>(
    (opts.existingLedgerIds ?? []).map((id) => [id, { status: "imported", attempts: 0 }])
  );
  const recorded: Array<{ attemptAt: Date; lastSyncAt?: Date; watermarkAt?: Date; error: string | null }> = [];

  const sentry = {
    async listFeedbackIssues() {
      ops.push("sentry.list");
      if (opts.listFails) throw new Error("sentry list boom");
      return { items: opts.issues ?? [], nextCursor: null };
    },
    async getFeedbackContext(issueId: string) {
      ops.push(`sentry.context:${issueId}`);
      const ctx = opts.contexts?.[issueId];
      if (!ctx) throw new Error(`no context stubbed for ${issueId}`);
      return ctx;
    },
  } as unknown as SentryFeedbackClient;

  let contactSeq = 0;
  let convCallCount = 0;
  let after409 = false;
  const intercom = {
    async searchContactsByEmail(email: string) {
      ops.push(`ic.search:${email}`);
      if (after409 && opts.searchAfter409) return opts.searchAfter409;
      return opts.emailMatches ?? [];
    },
    async createEmailContact(input: { email: string }) {
      ops.push(`ic.createContact:${input.email}`);
      if (opts.createContact409) {
        after409 = true;
        throw new IntercomHttpError(
          409,
          opts.createContact409Id
            ? `A contact matching those details already exists with id=${opts.createContact409Id}`
            : "duplicate contact"
        );
      }
      contactSeq++;
      return { id: `contact-${contactSeq}` };
    },
    async getContact(contactId: string) {
      ops.push(`ic.getContact:${contactId}`);
      return opts.contactProbe === undefined
        ? null
        : opts.contactProbe && { id: contactId, archived: opts.contactProbe.archived, role: opts.contactProbe.role ?? null };
    },
    async unarchiveContact(contactId: string) {
      ops.push(`ic.unarchive:${contactId}`);
      if (opts.unarchiveFails) throw new IntercomHttpError(400, "marked for permanent deletion and is not restorable");
    },
    async createConversation(contactId: string, body: string, _createdAtIso?: string, fromType = "user") {
      ops.push(`ic.createConversation:${contactId}:${fromType}`);
      bodies.push(body);
      convCallCount++;
      if (opts.failNthConversation === convCallCount) throw new IntercomHttpError(500, "boom");
      return `conv-${contactId}`;
    },
    async replyAsAdmin(conversationId: string, input: { note?: boolean; body?: string }) {
      ops.push(`ic.note:${conversationId}:${input.note ? "note" : "reply"}`);
      bodies.push(input.body ?? "");
      if (opts.noteFails) throw new IntercomHttpError(500, "note boom");
      return { partId: "p1" };
    },
    async createContactAttribute(name: string) {
      ops.push(`ic.contactAttr.create:${name}`);
    },
    async updateContact(contactId: string) {
      ops.push(`ic.contact.update:${contactId}`);
    },
    async findOrCreateTag(name: string) {
      ops.push(`ic.tag.ensure:${name}`);
      return { id: "tag-1" };
    },
    async tagConversation(conversationId: string) {
      ops.push(`ic.tag.apply:${conversationId}`);
    },
    async assignConversationToTeam(conversationId: string, teamId: string) {
      ops.push(`ic.assign:${conversationId}:${teamId}`);
    },
    async convertToTicket(conversationId: string, ticketTypeId: string, attributes?: Record<string, unknown>) {
      ops.push(`ic.convert:${conversationId}:${ticketTypeId}:${attributes ? "attrs" : "bare"}`);
      if (opts.convertFails === "transient") throw new IntercomHttpError(500, "convert boom");
      if (opts.convertFails === "permanent" || opts.convertFails === "permanent-with-existing") {
        throw new IntercomHttpError(422, "cannot convert");
      }
      return { ticketId: `ticket-${conversationId}` };
    },
    async getConversationTicketId(conversationId: string) {
      ops.push(`ic.ticketOf:${conversationId}`);
      return opts.convertFails === "permanent-with-existing" ? `ticket-existing-${conversationId}` : null;
    },
    async updateTicket(ticketId: string, input: { assigneeId?: string }) {
      ops.push(`ic.ticketAssign:${ticketId}:${input.assigneeId ?? "?"}`);
    },
  } as unknown as IntercomClient;

  const store = {
    async getByIssueId(id: string) {
      return ledger.get(id) ?? null;
    },
    // One query for the whole window: the dedup verdict must not cost an
    // Intercom-sized budget slot per item.
    async ledgerStates(ids: string[]) {
      ops.push(`store.states:${ids.length}`);
      return new Map(ids.filter((id) => ledger.has(id)).map((id) => [id, ledger.get(id)!]));
    },
    async recordImported(data: { sentryIssueId: string }) {
      ops.push(`store.imported:${data.sentryIssueId}`);
      ledger.set(data.sentryIssueId, { status: "imported", attempts: 0 });
    },
    async recordSkipped(data: { sentryIssueId: string }) {
      ops.push(`store.skipped:${data.sentryIssueId}`);
      ledger.set(data.sentryIssueId, { status: "skipped_no_email", attempts: 0 });
    },
    async recordFailure(data: { sentryIssueId: string; error: string }) {
      ops.push(`store.failed:${data.sentryIssueId}`);
      if (opts.ledgerWriteFails) throw new Error("ledger write boom");
      const prev = ledger.get(data.sentryIssueId);
      ledger.set(data.sentryIssueId, { status: prev?.status ?? "failed", attempts: (prev?.attempts ?? 0) + 1 });
    },
    async listFailedForRetry() {
      return opts.failedRows ?? [];
    },
    async setTicketId(sentryIssueId: string, ticketId: string) {
      ops.push(`store.ticket:${sentryIssueId}:${ticketId}`);
    },
    // Replay of previously-skipped rows is exercised in replay.test.ts; these
    // keep the main walk's assertions about call ORDER unpolluted.
    async listSkippedForRetry() {
      if (opts.replayQueryFails) throw new Error("replay query boom");
      return opts.replayRows ?? [];
    },
    async markRetried(sentryIssueId: string) {
      ops.push(`store.retried:${sentryIssueId}`);
    },
    async promoteToImported(sentryIssueId: string) {
      ops.push(`store.promoted:${sentryIssueId}`);
      ledger.set(sentryIssueId, { status: "imported", attempts: 0 });
    },
  } as unknown as SentryFeedbackStore;

  const settings = {
    intercomConfigured: () => opts.configured ?? true,
    sentryFeedbackConfigured: () => opts.configured ?? true,
    sentryReadEnabled: () => opts.enabled ?? true,
    intercomAdminId: () => "admin-1",
    intercomAuthorAdminId: () => "admin-1",
    sentryFeedbackWatermarkAt: () => opts.watermark ?? new Date("2026-07-20T10:00:00Z"),
    sentryFeedbackProjectSlugs: () => opts.projectSlugs ?? [],
    sentryFeedbackTeamId: () => opts.teamId ?? null,
    sentryFeedbackTicketTypeId: () => opts.ticketTypeId ?? null,
    recordSentryFeedbackSync: async (data: {
      attemptAt: Date;
      lastSyncAt?: Date;
      watermarkAt?: Date;
      error: string | null;
    }) => {
      recorded.push(data);
    },
  } as unknown as SettingsStore;

  return { importer: new SentryFeedbackImporter(sentry, intercom, store, settings), ops, bodies, ledger, recorded };
}

test("unconfigured or disabled ticks skip without touching Sentry or Intercom", async () => {
  const off = makeHarness({ configured: false });
  assert.equal((await off.importer.tick(false)).skipped, true);
  assert.deepEqual(off.ops, []);

  const disabled = makeHarness({ enabled: false, issues: [issue("1", "2026-07-20T11:00:00Z")] });
  assert.equal((await disabled.importer.tick(false)).skipped, true);
  assert.deepEqual(disabled.ops, []);
});

test("feedback assignment runs after every decoration and carries the converted ticket", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")], contexts: { "1": context("user@example.com") },
    teamId: "team-1", ticketTypeId: "type-1",
  });
  h.importer.setAssignmentService({ maybeAssignOnCreate: async (id, team, thread, ticket) => {
    assert.equal(thread, null);
    h.ops.push(`balance:${id}:${team}:${ticket}`);
  } });
  assert.equal((await h.importer.tick(false)).imported, 1);
  assert.equal(h.ops.at(-1), "balance:conv-contact-1:team-1:ticket-conv-contact-1");
  assert.ok(h.ops.indexOf("ic.ticketAssign:ticket-conv-contact-1:team-1") < h.ops.indexOf(h.ops.at(-1)!));
});

test("failed feedback assignment keeps the successful import for sweep recovery", async () => {
  const h = makeHarness({ issues: [issue("1", "2026-07-20T11:00:00Z")], contexts: { "1": context("user@example.com") }, teamId: "team-1" });
  h.importer.setAssignmentService({ maybeAssignOnCreate: async () => { throw new Error("assignment unavailable"); } });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.equal(result.failed, 0);
  assert.equal(h.ledger.get("1")?.status, "imported");
});

test("a gated tick stamps the attempt with its reason; a switched-off one stamps nothing", async () => {
  const gated = makeHarness({ configured: false });
  const result = await gated.importer.tick(false);
  assert.equal(result.reason, "Intercom is not configured");
  assert.equal(gated.recorded.length, 1);
  assert.equal(gated.recorded[0].error, "skipped: Intercom is not configured");
  // The sync stamp must NOT move: a stale sync next to a fresh attempt is the
  // signal that the feature is on and getting nowhere.
  assert.equal(gated.recorded[0].lastSyncAt, undefined);

  const disabled = makeHarness({ enabled: false });
  assert.equal((await disabled.importer.tick(false)).reason, null);
  assert.deepEqual(disabled.recorded, []);
});

test("a completed tick stamps both timestamps and clears the error", async () => {
  const h = makeHarness({ issues: [], contexts: {} });
  await h.importer.tick(false);
  assert.equal(h.recorded.length, 1);
  assert.equal(h.recorded[0].error, null);
  assert.ok(h.recorded[0].lastSyncAt instanceof Date);
  assert.ok(h.recorded[0].attemptAt instanceof Date);
});

test("a listing failure stamps the reason, leaves the sync stamp alone and rethrows", async () => {
  const h = makeHarness({ listFails: true });
  await assert.rejects(() => h.importer.tick(false), /sentry list boom/);
  assert.equal(h.recorded.length, 1);
  assert.equal(h.recorded[0].lastSyncAt, undefined);
  assert.match(h.recorded[0].error ?? "", /sentry list boom/);
});

test("a listing failure still drains the replay queue", async () => {
  const h = makeHarness({
    listFails: true,
    contexts: { r1: context("replayed@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
    replayRows: [
      {
        sentryIssueId: "r1",
        sentryShortId: "POSTIZ-r1",
        contactName: null,
        pageUrl: null,
        feedbackAt: new Date("2026-07-20T11:00:00Z"),
      },
    ],
  });
  await assert.rejects(() => h.importer.tick(false));
  // Sentry's issue listing and Intercom's contact/conversation API are
  // different surfaces: one being down must not park the other's backlog.
  assert.ok(h.ops.includes("store.promoted:r1"));
});

test("the walk heartbeats per page and per item, not on a timer", async () => {
  // The activity is killed server-side when heartbeats stop, and a background
  // interval demonstrably did not deliver them: every beat has to come from
  // inside the work.
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z"), issue("2", "2026-07-20T12:00:00Z")],
    contexts: { "1": context("a@b.c"), "2": context("d@e.f") },
    emailMatches: [{ id: "user-7", role: "user" }],
  });
  let beats = 0;
  const result = await h.importer.tick(false, { onProgress: () => beats++ });
  assert.equal(result.imported, 2);
  // One per list page and per item at the very least; the Intercom writes beat
  // again through paceWrite.
  assert.ok(beats >= 3, `expected per-page and per-item beats, got ${beats}`);
});

test("a tick that runs out of budget records what it finished instead of dying", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z"), issue("2", "2026-07-20T12:00:00Z")],
    contexts: { "1": context("a@b.c"), "2": context("d@e.f") },
    emailMatches: [{ id: "user-7", role: "user" }],
  });
  // Zero budget: the listing runs (the deadline is checked before each page),
  // then the walk stops before the first item.
  const result = await h.importer.tick(false, { budgetMs: 0 });
  assert.equal(result.capped, true);
  assert.equal(result.imported, 0);
  // The tick still COMPLETES: it stamps a sync rather than being killed with
  // everything discarded, which is what turned a slow tick into a permanent one.
  assert.equal(h.recorded.length, 1);
  assert.ok(h.recorded[0].lastSyncAt instanceof Date);
  assert.equal(h.recorded[0].error, null);
});

test("the budget stops the walk between items and keeps the finished ones", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z"), issue("2", "2026-07-20T12:00:00Z")],
    contexts: { "1": context("a@b.c"), "2": context("d@e.f") },
    emailMatches: [{ id: "user-7", role: "user" }],
  });
  // Budget expires while the first item is being written.
  const result = await h.importer.tick(false, { budgetMs: 300 });
  assert.equal(result.imported, 1);
  assert.equal(result.capped, true);
  // The watermark advances past the item that finished, so the next tick
  // resumes at the second one rather than redoing both.
  assert.equal(h.recorded[0].watermarkAt?.toISOString(), "2026-07-20T11:00:00.000Z");
});

test("a failing replay drain does not discard the walk it ran after", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
    replayQueryFails: true,
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.equal(result.errors, 1);
  // The import happened, so the watermark and sync stamp MUST advance —
  // otherwise the same walk repeats every tick and never gets anywhere.
  assert.equal(h.recorded[0].watermarkAt?.toISOString(), "2026-07-20T11:00:00.000Z");
  assert.ok(h.recorded[0].lastSyncAt instanceof Date);
  assert.match(h.recorded[0].error ?? "", /replay drain failed: .*replay query boom/);
});

test("force runs a disabled-but-configured tick (Sync Now semantics)", async () => {
  const h = makeHarness({ enabled: false, issues: [], contexts: {} });
  const result = await h.importer.tick(true);
  assert.equal(result.skipped, false);
  assert.deepEqual(h.ops, ["sentry.list"]);
});

test("anonymous feedback is skipped into the ledger with zero Intercom calls", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context(null) },
  });
  const result = await h.importer.tick(false);
  assert.equal(result.skippedNoEmail, 1);
  assert.equal(result.imported, 0);
  assert.deepEqual(h.ops, ["sentry.list", "store.states:1", "sentry.context:1", "store.skipped:1"]);
  assert.equal(h.recorded[0].watermarkAt?.toISOString(), "2026-07-20T11:00:00.000Z");
});

test("existing user-role contact is reused; conversation → ledger → decorations in order", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [
      { id: "lead-9", role: "lead" },
      { id: "user-7", role: "user" },
    ],
    teamId: "team-3",
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.deepEqual(h.ops, [
    "sentry.list",
    "store.states:1",
    "sentry.context:1",
    "ic.search:a@b.c",
    "ic.createConversation:user-7:user",
    "store.imported:1",
    "ic.assign:conv-user-7:team-3",
    "ic.note:conv-user-7:note",
    "ic.tag.ensure:sentry-feedback",
    "ic.tag.apply:conv-user-7",
  ]);
});

test("feedback identity is a claim: nothing is stamped on the contact and both bodies say so", async () => {
  // Anyone can post to the public DSN with a customer's email and ids.
  const forged: SentryFeedbackContext = {
    ...context("victim@example.com", "please cancel my subscription"),
    identity: { userId: "usr_victim", email: "victim@example.com", orgId: "org_victim", stripeCustomerId: "cus_attacker" },
  };
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": forged },
    emailMatches: [{ id: "user-7", role: "user" }],
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.ok(!h.ops.some((o) => o.startsWith("ic.contact")), "no contact attribute is created or written");
  const [conversationBody, note] = h.bodies;
  assert.ok(conversationBody.startsWith("<p><i>[In-app feedback form: sender not verified]</i></p>"));
  assert.ok(conversationBody.includes("please cancel my subscription"));
  assert.ok(note.includes("Sender not verified."));
  assert.ok(note.includes("Claimed by the form:<br>Postiz user: usr_victim<br>Organization: org_victim"));
  assert.ok(!note.includes("cus_attacker"), "a Stripe id never comes from the browser");
});

test("lead-only match is reused with fromType lead", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [{ id: "lead-9", role: "lead" }],
  });
  await h.importer.tick(false);
  assert.ok(h.ops.includes("ic.createConversation:lead-9:lead"));
});

test("no match creates an email contact; a 409 falls back to one re-search", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [],
    createContact409: true,
    searchAfter409: [{ id: "user-42", role: "user" }],
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.ok(h.ops.includes("ic.createContact:a@b.c"));
  assert.ok(h.ops.includes("ic.createConversation:user-42:user"));
});

test("a 409 naming an archived contact revives it instead of dead-lettering the item", async () => {
  // The production stall: Intercom refuses the create because an ARCHIVED
  // contact holds the email, and search cannot see archived records — so the
  // re-search found nothing and the item failed on every tick forever.
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [],
    createContact409: true,
    createContact409Id: "arch-1",
    contactProbe: { archived: true, role: "user" },
    searchAfter409: [],
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.equal(result.failed, 0);
  assert.ok(h.ops.includes("ic.unarchive:arch-1"));
  assert.ok(h.ops.includes("ic.createConversation:arch-1:user"));
});

test("a 409 naming a live contact reuses it without unarchiving", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [],
    createContact409: true,
    createContact409Id: "live-1",
    contactProbe: { archived: false, role: "lead" },
    searchAfter409: [],
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.ok(!h.ops.some((op) => op.startsWith("ic.unarchive:")));
  assert.ok(h.ops.includes("ic.createConversation:live-1:lead"));
});

test("an unrestorable archived contact fails the item once, and the ledger takes it", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [],
    createContact409: true,
    createContact409Id: "arch-1",
    contactProbe: { archived: true },
    unarchiveFails: true,
    searchAfter409: [],
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 0);
  assert.equal(result.failed, 1);
  // Recorded, so the watermark still advances and the drain owns the retries.
  assert.ok(h.ops.includes("store.failed:1"));
  assert.equal(h.recorded[0].watermarkAt?.toISOString(), "2026-07-20T11:00:00.000Z");
});

test("a decoration failure does not fail the item (ledger row already committed)", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
    noteFails: true,
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.equal(result.errors, 0);
  assert.ok(h.ops.includes("store.imported:1"));
  assert.ok(h.ops.includes("ic.tag.apply:conv-user-7")); // later decorations still ran
  assert.equal(h.recorded[0].watermarkAt?.toISOString(), "2026-07-20T11:00:00.000Z");
});

test("a failed item is recorded and the walk moves past it instead of stalling", async () => {
  const h = makeHarness({
    issues: [
      issue("1", "2026-07-20T11:00:00Z"),
      issue("2", "2026-07-20T12:00:00Z"),
      issue("3", "2026-07-20T13:00:00Z"),
    ],
    contexts: { "1": context("a@b.c"), "2": context("fail@b.c"), "3": context("c@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
    // All items share contact user-7 → the second createConversation call IS item 2.
    failNthConversation: 2,
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 2);
  assert.equal(result.failed, 1);
  // The failure is ledgered, which is what lets the watermark pass it: one
  // submission Intercom refuses used to freeze the walk for good while every
  // newer submission sat behind it and the panel read "completed".
  assert.ok(h.ops.includes("store.failed:2"));
  assert.equal(h.ledger.get("2")?.attempts, 1);
  assert.equal(h.recorded[0].watermarkAt?.toISOString(), "2026-07-20T13:00:00.000Z");
  assert.match(h.recorded[0].error ?? "", /1 item\(s\) failed/);
});

test("a failure the ledger refuses keeps the watermark back", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z"), issue("2", "2026-07-20T12:00:00Z")],
    contexts: { "1": context("a@b.c"), "2": context("b@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
    failNthConversation: 1,
    ledgerWriteFails: true,
  });
  const result = await h.importer.tick(false);
  assert.equal(result.failed, 1);
  // Nothing recorded the failure, so the next tick has to see the item again:
  // the watermark stays put even though the later item imported.
  assert.equal(h.recorded[0].watermarkAt, undefined);
});

test("the failure drain retries a ledgered failure and imports it", async () => {
  const h = makeHarness({
    issues: [],
    contexts: { "9": context("late@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
    failedRows: [
      {
        sentryIssueId: "9",
        sentryShortId: "POSTIZ-9",
        projectSlug: "postiz-web",
        feedbackAt: new Date("2026-07-20T11:00:00Z"),
        attempts: 1,
      },
    ],
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.equal(result.recovered, 1);
  assert.ok(h.ops.includes("store.imported:9"));
});

test("known items are walked for free: they never consume the import budget", async () => {
  // 30 already-imported items in front of one new submission. The plan used to
  // stop at the per-tick cap, so the new item was invisible — exactly how the
  // import stopped for thirteen days while every tick reported success.
  const known = Array.from({ length: 30 }, (_, i) =>
    issue(`i${i}`, `2026-07-20T11:${String(i).padStart(2, "0")}:00Z`)
  );
  const fresh = issue("new", "2026-07-20T13:00:00Z");
  const h = makeHarness({
    issues: [...known, fresh],
    existingLedgerIds: known.map((i) => i.id),
    contexts: { new: context("a@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
  });
  const result = await h.importer.tick(false);
  assert.equal(result.deduped, 30);
  assert.equal(result.imported, 1);
  assert.equal(result.capped, false);
  // One batched query for the dedup verdicts, not one per item.
  assert.equal(h.ops.filter((op) => op.startsWith("store.states:")).length, 1);
  assert.equal(h.recorded[0].watermarkAt?.toISOString(), "2026-07-20T13:00:00.000Z");
});

test("the import budget still caps fresh work, and the remainder waits for the next tick", async () => {
  const issues = Array.from({ length: 30 }, (_, i) =>
    issue(`i${i}`, `2026-07-20T11:${String(i).padStart(2, "0")}:00Z`)
  );
  const h = makeHarness({
    issues,
    contexts: Object.fromEntries(issues.map((i) => [i.id, context(`${i.id}@b.c`)])),
    emailMatches: [{ id: "user-7", role: "user" }],
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 25); // MAX_IMPORTS_PER_TICK
  assert.equal(result.capped, true);
  assert.equal(h.recorded[0].watermarkAt?.toISOString(), "2026-07-20T11:24:00.000Z");
});

test("a parked failure is walked for free and is never retried by the walk", async () => {
  const h = makeHarness({
    issues: [issue("bad", "2026-07-20T11:00:00Z"), issue("good", "2026-07-20T12:00:00Z")],
    contexts: { good: context("a@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
  });
  h.ledger.set("bad", { status: "failed", attempts: 5 });
  const result = await h.importer.tick(false);
  assert.equal(result.parked, 1);
  assert.equal(result.imported, 1);
  assert.ok(!h.ops.includes("sentry.context:bad"));
  assert.equal(h.recorded[0].watermarkAt?.toISOString(), "2026-07-20T12:00:00.000Z");
});

test("ticket type set: convert lands right after the ledger commit, ticket gets the team too", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
    ticketTypeId: "tt-9",
    teamId: "team-3",
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.deepEqual(h.ops, [
    "sentry.list",
    "store.states:1",
    "sentry.context:1",
    "ic.search:a@b.c",
    "ic.createConversation:user-7:user",
    "store.imported:1",
    "ic.convert:conv-user-7:tt-9:attrs",
    "store.ticket:1:ticket-conv-user-7",
    "ic.assign:conv-user-7:team-3",
    "ic.ticketAssign:ticket-conv-user-7:team-3",
    "ic.note:conv-user-7:note",
    "ic.tag.ensure:sentry-feedback",
    "ic.tag.apply:conv-user-7",
  ]);
});

test("permanent convert failure adopts an existing conversion instead of degrading", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
    ticketTypeId: "tt-9",
    convertFails: "permanent-with-existing",
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.equal(result.errors, 0);
  assert.ok(h.ops.includes("ic.ticketOf:conv-user-7"));
  assert.ok(h.ops.includes("store.ticket:1:ticket-existing-conv-user-7"));
});

test("convert failure is best-effort: the conversation import stands", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z")],
    contexts: { "1": context("a@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
    ticketTypeId: "tt-9",
    convertFails: "transient",
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.equal(result.errors, 0);
  assert.ok(!h.ops.some((op) => op.startsWith("store.ticket:")));
  assert.ok(h.ops.includes("ic.note:conv-user-7:note")); // later decorations still ran
  assert.equal(h.recorded[0].watermarkAt?.toISOString(), "2026-07-20T11:00:00.000Z");
});

test("project allowlist filters client-side", async () => {
  const h = makeHarness({
    issues: [issue("1", "2026-07-20T11:00:00Z", "other-app"), issue("2", "2026-07-20T12:00:00Z", "postiz-web")],
    contexts: { "2": context("a@b.c") },
    emailMatches: [{ id: "user-7", role: "user" }],
    projectSlugs: ["postiz-web"],
  });
  const result = await h.importer.tick(false);
  assert.equal(result.imported, 1);
  assert.ok(!h.ops.includes("sentry.context:1"));
});
