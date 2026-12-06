process.env.STRIPE_SECRET_KEY ??= "sk_test_queue_auth_spec";
process.env.DATABASE_URL ??= "postgres://queue-auth-spec";
process.env.DISCORD_TOKEN ??= "queue-auth-spec-discord";

import { test } from "node:test";
import assert from "node:assert/strict";
import { QueueAuth, type QueueAuthSettings, type QueueRefusalAudit } from "../QueueAuth";
import { QueueSessions, type QueueSessionDb } from "../QueueSessions";
import type { QueueTeammate } from "../QueueData";
import type { OidcClient, OidcIdentity, OidcRefreshResult } from "../../auth/oidc/OidcClient";
import { encryptSecret } from "../../util/crypto";

// The queue's side of the shared sign-in: the group that admits a person, the
// session the callback creates, the five-minute re-check at the provider, and
// the Intercom teammate id looked up by email. The provider and the database
// are fakes.

type Row = Record<string, unknown> & { id: string };

function matches(row: Row, where: Record<string, unknown> | undefined): boolean {
  if (!where) return true;
  for (const [k, cond] of Object.entries(where)) {
    if (k === "OR") {
      if (!(cond as Array<Record<string, unknown>>).some((w) => matches(row, w))) return false;
      continue;
    }
    const v = row[k];
    if (cond && typeof cond === "object" && !(cond instanceof Date)) {
      const c = cond as { lt?: Date; gt?: Date; in?: string[] };
      if (c.in && !c.in.includes(v as string)) return false;
      if (c.lt && !((v as Date).getTime() < c.lt.getTime())) return false;
      if (c.gt && !((v as Date).getTime() > c.gt.getTime())) return false;
    } else if (v !== cond) return false;
  }
  return true;
}

function fakeDb(): { db: QueueSessionDb; rows: Map<string, Row> } {
  const rows = new Map<string, Row>();
  const qs = {
    create: async ({ data }: { data: Row }) => {
      rows.set(data.id, { ...data });
      return data;
    },
    findUnique: async ({ where }: { where: { id: string } }) => (rows.has(where.id) ? { ...rows.get(where.id)! } : null),
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const r = rows.get(where.id);
      if (!r) throw new Error("not found");
      Object.assign(r, data);
      return r;
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      let count = 0;
      for (const r of rows.values()) if (matches(r, where)) (Object.assign(r, data), count++);
      return { count };
    },
    deleteMany: async (args?: { where?: Record<string, unknown> }) => {
      let count = 0;
      for (const [id, r] of [...rows]) if (matches(r, args?.where)) (rows.delete(id), count++);
      return { count };
    },
    findMany: async (args: { where?: Record<string, unknown>; take?: number }) => {
      const list = [...rows.values()].filter((r) => matches(r, args.where)).sort((a, b) => (a.createdAt as Date).getTime() - (b.createdAt as Date).getTime());
      return (args.take ? list.slice(0, args.take) : list).map((r) => ({ id: r.id }));
    },
    count: async (args?: { where?: Record<string, unknown> }) => [...rows.values()].filter((r) => matches(r, args?.where)).length,
  };
  return { db: { queueSession: qs } as unknown as QueueSessionDb, rows };
}

const NOW = 2_000_000_000_000;

function identity(over: Partial<OidcIdentity> = {}): OidcIdentity {
  return { sub: "42", email: "ada@example.test", emailVerified: true, name: "Ada", groups: ["App: Intercom Queue"], authTime: NOW / 1000, ...over };
}

function setup(opts: { enabled?: boolean } = {}) {
  let now = NOW;
  const state = { enabled: opts.enabled ?? true, epoch: 0 };
  const settings: QueueAuthSettings = {
    queueEnabled: () => state.enabled,
    queueEpoch: () => state.epoch,
    authentikGroups: () => ({ support: "App: Support Dashboard", queue: "App: Intercom Queue", admin: "App: Support Admin", operator: "App: Billing Operator" }),
  };
  const teammates = new Map<string, QueueTeammate>([
    ["ada@example.test", { id: "11", name: "Ada", email: "ada@example.test", seated: true, away: false, bot: false }],
  ]);
  const directory = {
    down: false,
    async seatedTeammateByEmail(email: string) {
      if (directory.down) throw new Error("intercom down");
      return teammates.get(email.toLowerCase()) ?? null;
    },
  };
  const provider: { next: OidcRefreshResult; calls: Array<{ refresh: string; sub: string }> } = {
    next: { ok: true, identity: identity(), refreshToken: "rt-next" },
    calls: [],
  };
  const oidc = {
    refresh: async (refresh: string, sub: string) => {
      provider.calls.push({ refresh, sub });
      return provider.next;
    },
  } as unknown as OidcClient;
  const { db, rows } = fakeDb();
  const sessions = new QueueSessions(db, () => now);
  const audits: QueueRefusalAudit[] = [];
  const auth = new QueueAuth(settings, directory, sessions, (e) => audits.push(e), oidc, () => now);
  return { auth, state, teammates, directory, provider, rows, audits, advance: (ms: number) => (now += ms) };
}

async function signIn(auth: QueueAuth, who: OidcIdentity = identity()): Promise<string> {
  return auth.createSession(who, encryptSecret("rt-first"), { ip: "1.2.3.4", ua: "UA" });
}

test("admission: only the queue group opens the queue", () => {
  const { auth } = setup();
  assert.equal(auth.admits(identity()), true);
  assert.equal(auth.admits(identity({ groups: ["App: Support Dashboard"] })), false);
  assert.equal(auth.admits(identity({ groups: [] })), false);
  assert.equal(auth.enabled(), true);
  assert.equal(setup({ enabled: false }).auth.enabled(), false);
});

test("a session stores the subject and the email, only the hash of its token, and the refresh token encrypted", async () => {
  const { auth, rows } = setup();
  const cookie = await signIn(auth);
  assert.equal(rows.size, 1);
  const row = [...rows.values()][0];
  assert.equal(row.adminId, "42");
  assert.equal(row.adminName, "ada@example.test");
  assert.equal(row.email, "ada@example.test");
  assert.notEqual(row.id, cookie);
  assert.ok(String(row.refreshToken).startsWith("enc:"));
  assert.ok(!JSON.stringify(row).includes("rt-first"));
});

test("authenticate: the actor's adminId is the Intercom teammate with the same email", async () => {
  const { auth } = setup();
  const cookie = await signIn(auth);
  const actor = await auth.authenticate(cookie);
  assert.equal(actor?.adminId, "11");
  assert.equal(actor?.name, "ada@example.test");
});

test("authenticate: without a matching teammate, or with Intercom down, the adminId falls back to the subject", async () => {
  const { auth, teammates, directory } = setup();
  const cookie = await signIn(auth);
  teammates.clear();
  assert.equal((await auth.authenticate(cookie))?.adminId, "42");
  teammates.set("ada@example.test", { id: "11", name: "Ada", email: "ada@example.test", seated: true, away: false, bot: false });
  directory.down = true;
  assert.equal((await auth.authenticate(cookie))?.adminId, "42");
});

test("authenticate: a session of the former sign-in (no refresh token) is ended", async () => {
  const { auth, rows } = setup();
  const cookie = await auth.createSession(identity(), null, {});
  assert.equal(rows.size, 1);
  assert.equal(await auth.authenticate(cookie), null);
  assert.equal(rows.size, 0);
});

test("re-check: within five minutes the provider is not asked; after, it is, and the refresh token is rotated", async () => {
  const { auth, provider, advance, rows } = setup();
  const cookie = await signIn(auth);
  advance(4 * 60_000);
  assert.ok(await auth.authenticate(cookie));
  assert.equal(provider.calls.length, 0);
  advance(2 * 60_000);
  assert.ok(await auth.authenticate(cookie));
  assert.equal(provider.calls.length, 1);
  assert.deepEqual(provider.calls[0], { refresh: "rt-first", sub: "42" });
  const row = [...rows.values()][0];
  assert.ok(String(row.refreshToken).startsWith("enc:"));
  assert.ok((row.lastVerifiedAt as Date).getTime() > NOW);
});

test("re-check: leaving the group ends the session within the window", async () => {
  const { auth, provider, advance, rows } = setup();
  const cookie = await signIn(auth);
  advance(6 * 60_000);
  provider.next = { ok: true, identity: identity({ groups: ["App: Support Dashboard"] }), refreshToken: null };
  assert.equal(await auth.authenticate(cookie), null);
  assert.equal(rows.size, 0);
});

test("re-check: a refusal at the provider ends the session", async () => {
  const { auth, provider, advance, rows } = setup();
  const cookie = await signIn(auth);
  advance(6 * 60_000);
  provider.next = { ok: false, reason: "denied" };
  assert.equal(await auth.authenticate(cookie), null);
  assert.equal(rows.size, 0);
});

test("re-check: a provider that cannot be reached keeps the session for thirty minutes, then stops", async () => {
  const { auth, provider, advance } = setup();
  const cookie = await signIn(auth);
  provider.next = { ok: false, reason: "unavailable" };
  advance(10 * 60_000);
  assert.equal((await auth.authenticate(cookie))?.adminId, "11");
  advance(25 * 60_000);
  assert.equal(await auth.authenticate(cookie), null);
});

test("an epoch bump signs everyone out; switching the queue off rejects every cookie", async () => {
  const { auth, state } = setup();
  const cookie = await signIn(auth);
  state.enabled = false;
  assert.equal(await auth.authenticate(cookie), null);
  state.enabled = true;
  assert.ok(await auth.authenticate(cookie));
  state.epoch = 1;
  assert.equal(await auth.authenticate(cookie), null);
  assert.equal(await auth.authenticate("garbage"), null);
  assert.equal(await auth.authenticate(""), null);
});

test("logout deletes the session", async () => {
  const { auth, rows } = setup();
  const cookie = await signIn(auth);
  const actor = await auth.authenticate(cookie);
  await auth.logout(actor!);
  assert.equal(rows.size, 0);
  assert.equal(await auth.authenticate(cookie), null);
});

test("a refusal is audited with the subject and the email", () => {
  const { auth, audits } = setup();
  auth.auditRefusal({ reason: "not in the group", email: "x@example.test", sub: "7", ip: "9.9.9.9" });
  assert.deepEqual(audits, [{ reason: "not in the group", teammate: { id: "7", name: null, email: "x@example.test" }, ip: "9.9.9.9" }]);
});
