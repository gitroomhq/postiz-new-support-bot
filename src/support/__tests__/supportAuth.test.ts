process.env.STRIPE_SECRET_KEY ??= "sk_test_support_auth_spec";
process.env.DATABASE_URL ??= "postgres://support-auth-spec";
process.env.DISCORD_TOKEN ??= "support-auth-spec-discord";

import { test } from "node:test";
import assert from "node:assert/strict";
import { SupportAuth, type SupportAuthSettings } from "../SupportAuth";
import { SupportSessions, type SupportSessionDb } from "../SupportSessions";
import type { OidcClient, OidcIdentity, OidcRefreshResult } from "../../auth/oidc/OidcClient";
import { encryptSecret } from "../../util/crypto";

// The support dashboard's side of the shared sign-in: the group that admits a
// person, the session the callback creates, and the five-minute re-check at
// the provider. The provider and the database are fakes.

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

function fakeSessionDb(): { db: SupportSessionDb; rows: Map<string, Row> } {
  const rows = new Map<string, Row>();
  const ss = {
    create: async ({ data }: { data: Row }) => (rows.set(data.id, { ...data }), data),
    findUnique: async ({ where }: { where: { id: string } }) => (rows.has(where.id) ? { ...rows.get(where.id)! } : null),
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(rows.get(where.id)!, data),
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
    findMany: async (args: { where?: Record<string, unknown>; take?: number }) =>
      [...rows.values()].filter((r) => matches(r, args.where)).slice(0, args.take ?? 1000).map((r) => ({ id: r.id })),
    count: async (args?: { where?: Record<string, unknown> }) => [...rows.values()].filter((r) => matches(r, args?.where)).length,
  };
  return { db: { supportSession: ss } as unknown as SupportSessionDb, rows };
}

const NOW = 2_000_000_000_000;

function identity(over: Partial<OidcIdentity> = {}): OidcIdentity {
  return { sub: "42", email: "ada@example.test", emailVerified: true, name: "Ada", groups: ["App: Support Dashboard"], authTime: NOW / 1000, ...over };
}

function setup(opts: { enabled?: boolean } = {}) {
  let now = NOW;
  const state = { enabled: opts.enabled ?? true, epoch: 0 };
  const settings: SupportAuthSettings = {
    supportDashEnabled: () => state.enabled,
    supportDashEpoch: () => state.epoch,
    authentikGroups: () => ({ support: "App: Support Dashboard", queue: "App: Intercom Queue", admin: "App: Support Admin", operator: "App: Billing Operator" }),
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
  const { db, rows } = fakeSessionDb();
  const sessions = new SupportSessions(db, () => now);
  const auth = new SupportAuth(settings, sessions, oidc, () => now);
  return { auth, state, provider, rows, advance: (ms: number) => (now += ms) };
}

async function signIn(auth: SupportAuth, who: OidcIdentity = identity()): Promise<string> {
  return auth.createSession(who, encryptSecret("rt-first"), { ip: "1.2.3.4", ua: "UA" });
}

test("admission: only the support group opens the dashboard", () => {
  const { auth } = setup();
  assert.equal(auth.admits(identity()), true);
  assert.equal(auth.admits(identity({ groups: ["App: Intercom Queue"] })), false);
  assert.equal(auth.admits(identity({ groups: ["App: Support Admin"] })), false);
  assert.equal(auth.enabled(), true);
  assert.equal(setup({ enabled: false }).auth.enabled(), false);
});

test("a session stores the subject and the email, only the hash of its token, and the refresh token encrypted", async () => {
  const { auth, rows } = setup();
  const cookie = await signIn(auth);
  assert.equal(rows.size, 1);
  const row = [...rows.values()][0];
  assert.equal(row.discordUserId, "42");
  assert.equal(row.name, "ada@example.test");
  assert.equal(row.email, "ada@example.test");
  assert.notEqual(row.id, cookie);
  assert.ok(String(row.refreshToken).startsWith("enc:"));
  assert.ok(!JSON.stringify(row).includes("rt-first"));
  assert.equal(row.areas, "support");
  assert.deepEqual(await auth.authenticate(cookie), { id: "42", name: "ada@example.test", areas: ["support"], sessionIdHash: row.id });
});

test("authenticate: a session of the former sign-in (no refresh token) is ended", async () => {
  const { auth, rows } = setup();
  const cookie = await auth.createSession(identity(), null, {});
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
  assert.deepEqual(provider.calls, [{ refresh: "rt-first", sub: "42" }]);
  const row = [...rows.values()][0];
  assert.ok(String(row.refreshToken).startsWith("enc:"));
  assert.ok((row.lastVerifiedAt as Date).getTime() > NOW);
});

test("re-check: leaving the group ends every session of the person", async () => {
  const { auth, provider, advance, rows } = setup();
  const first = await signIn(auth);
  const second = await signIn(auth);
  advance(6 * 60_000);
  provider.next = { ok: true, identity: identity({ groups: [] }), refreshToken: null };
  assert.equal(await auth.authenticate(first), null);
  assert.equal(await auth.authenticate(second), null);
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
  assert.equal((await auth.authenticate(cookie))?.id, "42");
  advance(25 * 60_000);
  assert.equal(await auth.authenticate(cookie), null);
});

test("an epoch bump signs everyone out; switching the dashboard off rejects every cookie", async () => {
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
