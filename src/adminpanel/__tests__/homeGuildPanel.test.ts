import { test } from "node:test";
import assert from "node:assert/strict";
import { PermissionFlagsBits } from "discord.js";
import { AdminPanel } from "../AdminPanel";
import { AdminPanelDiscord } from "../AdminPanelDiscord";
import { AdminPanelTokens, type AdminPanelTokenPayload } from "../AdminPanelTokens";
import { DEFAULT_HOME_GUILD_ID } from "../../bot/homeGuild";
import { SettingsStore } from "../../config/SettingsStore";

// The config panel changes Intercom, Sentry, refund guardrails and the
// dashboard allowlist. A link or session from another Discord server must
// not open it: refused at mint, at exchange and on every API call.

const HOME = DEFAULT_HOME_GUILD_ID;
const OTHER = "999999999999999999";

const settings = {
  adminPanelEpoch: () => 0,
  resolvedPublicBaseUrl: () => "https://bot.example.com",
  ensurePanelTokenSecret: async () => "s".repeat(64),
  panelTokenSecret: () => "s".repeat(64),
} as unknown as SettingsStore;

function payload(gid: string): AdminPanelTokenPayload {
  const now = Date.now();
  return { sub: "42", gid, an: "Mallory", panel: "config", adm: true, jti: "j", epo: 0, iat: now, exp: now + 60_000 };
}

function sessionsFake(sessionGuildId: string | null = null) {
  const created: string[] = [];
  return {
    created,
    store: {
      consumeJti: () => true,
      create: (input: { guildId: string }) => {
        created.push(input.guildId);
        return { sessionId: "sid" };
      },
      get: () =>
        sessionGuildId == null
          ? null
          : { discordUserId: "42", guildId: sessionGuildId, adminName: "Mallory", panel: "config", state: "active", activationCode: "" },
    },
  };
}

test("mint: a panel link is never minted for another server", async () => {
  const tokens = new AdminPanelTokens(settings);
  await assert.rejects(
    tokens.mint({ userId: "42", guildId: OTHER, adminName: "Mallory", panel: "config" }),
    /home server/
  );
  assert.ok(await tokens.mint({ userId: "42", guildId: HOME, adminName: "Ada", panel: "config" }));
});

test("exchange: a link whose gid is another server opens nothing", async () => {
  const sessions = sessionsFake();
  const panel = new AdminPanel(settings, { verify: () => payload(OTHER) } as never, sessions.store as never, {} as never, []);
  const res = (await panel.page("token")) as { status: number };
  assert.equal(res.status, 401);
  assert.deepEqual(sessions.created, [], "no session is created");

  const home = sessionsFake();
  const homePanel = new AdminPanel(settings, { verify: () => payload(HOME) } as never, home.store as never, {} as never, []);
  const ok = (await homePanel.page("token")) as { html?: string };
  assert.ok(ok.html);
  assert.deepEqual(home.created, [HOME]);
});

test("api: a session carrying another server's gid is treated as expired, on every endpoint", async () => {
  const panel = new AdminPanel(settings, {} as never, sessionsFake(OTHER).store as never, {} as never, []);
  for (const endpoint of ["activation-status", "view", "save", "action"]) {
    const res = (await panel.api(endpoint, "sid", {})) as { json: Record<string, unknown> };
    assert.equal(res.json.state, "expired", endpoint);
  }
  const shell = (await panel.page("", "sid")) as { status?: number };
  assert.equal(shell.status, 401);

  const home = new AdminPanel(settings, {} as never, sessionsFake(HOME).store as never, {} as never, []);
  const res = (await home.api("activation-status", "sid", {})) as { json: Record<string, unknown> };
  assert.equal(res.json.state, "active");
});

function interaction(guildId: string | null) {
  const replies: string[] = [];
  return {
    replies,
    guildId,
    memberPermissions: guildId ? { has: (p: bigint) => p === PermissionFlagsBits.Administrator } : null,
    user: { id: "42", username: "mallory", globalName: "Mallory" },
    reply: async (o: { content?: string }) => void replies.push(o.content ?? ""),
  };
}

test("/config → Open panel: another server's Administrator and a DM get no link, the home Administrator does", async () => {
  const minted: string[] = [];
  const tokens = {
    mint: async (input: { guildId: string }) => {
      minted.push(input.guildId);
      return "tok";
    },
  };
  const discord = new AdminPanelDiscord(settings, tokens as never, {} as never);
  for (const guildId of [OTHER, null]) {
    const i = interaction(guildId);
    await discord.openPanel(i as never, "config");
    assert.match(i.replies.join(), /Administrator permission required/);
  }
  assert.deepEqual(minted, []);

  const home = interaction(HOME);
  await discord.openPanel(home as never, "config");
  assert.deepEqual(minted, [HOME]);
  assert.match(home.replies.join(), /Configuration panel/);
});

test("adminpanel buttons: activate and the destructive-action code are refused to another server's Administrator", async () => {
  const discord = new AdminPanelDiscord(settings, {} as never, {} as never);
  for (const customId of ["adminpanel_activate", "adminpanel_revcode"]) {
    const i = { ...interaction(OTHER), customId };
    assert.equal(await discord.handleButton(i as never), true);
    assert.match(i.replies.join(), /Administrator permission required/);
  }
});

// A fake bot_settings row behind the two Prisma calls the revocation makes.
function settingsDb() {
  const row = { id: "global", guildLockAppliedAt: null as Date | null, dashboardEpoch: 3, adminPanelEpoch: 5 };
  const botSettings = {
    updateMany: async (args: { where: { guildLockAppliedAt: null } }) => {
      if (row.guildLockAppliedAt !== args.where.guildLockAppliedAt) return { count: 0 };
      row.guildLockAppliedAt = new Date();
      row.dashboardEpoch += 1;
      row.adminPanelEpoch += 1;
      return { count: 1 };
    },
    findUnique: async () => ({ ...row }),
  };
  return { row, prisma: { botSettings } };
}

test("first start of the locked version: every dashboard and panel session made before it ends, once", async () => {
  const db = settingsDb();
  const store = new SettingsStore(db.prisma as never);
  assert.equal(await store.applyGuildLockRevocation(), true);
  assert.equal(store.dashboardEpoch(), 4, "dashboard sessions and links carry epoch 3 and are refused");
  assert.equal(store.adminPanelEpoch(), 6);

  // Every later start (or a second process racing this one) bumps nothing.
  assert.equal(await store.applyGuildLockRevocation(), false);
  assert.equal(db.row.dashboardEpoch, 4);
  assert.equal(db.row.adminPanelEpoch, 6);
});
