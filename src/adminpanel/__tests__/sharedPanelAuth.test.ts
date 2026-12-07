import { test } from "node:test";
import assert from "node:assert/strict";
process.env.STRIPE_SECRET_KEY ??= "sk_test_shared_panel_auth_spec";
process.env.DATABASE_URL ??= "postgres://shared-panel-auth-spec";
process.env.DISCORD_TOKEN ??= "shared-panel-auth-spec-discord";

import { AdminPanel } from "../AdminPanel";
import { makeInfraHub } from "../sections/infraHub";
import { makeMaintenanceHub } from "../sections/maintenanceHub";
import { makeSignInHub } from "../sections/signInHub";
import { DashboardAuth } from "../../dashboard/DashboardAuth";
import { renderAdminShell } from "../adminPanelHtml";
import { AreaMenus } from "../../auth/oidc/areas";

// The configuration panel has no session of its own: it reads the dashboard's.
// That bridge is a security boundary, so these assert what it refuses.

function panelWith(auth: { actor: { id: string; name: string; isAdmin: boolean } } | null) {
  const panel = new AdminPanel({} as never, {} as never, [], () => "guild-1");
  panel.bindSharedAuth({ authenticate: async () => auth });
  return panel;
}

test("shared login: an admin dashboard session opens the config panel", async () => {
  const panel = panelWith({ actor: { id: "42", name: "ada@example.test", isAdmin: true } });
  const res = (await panel.api("activation-status", "cookie", {})) as { status: number; json: Record<string, unknown> };
  assert.equal(res.status, 200);
  assert.equal(res.json.state, "active");
  assert.equal(res.json.adminName, "ada@example.test");
});

test("shared login: an operator dashboard session (not an admin) is refused", async () => {
  // Operators have read-only roles at the configured level. They must not reach
  // /config, which can change refund caps, dispute automation and the sign-in.
  const panel = panelWith({ actor: { id: "7", name: "Viewer", isAdmin: false } });
  const res = (await panel.api("activation-status", "cookie", {})) as { json: Record<string, unknown> };
  assert.equal(res.json.state, "expired");
  const view = (await panel.api("view", "cookie", { hub: "signin" })) as { json: Record<string, unknown> };
  assert.equal(view.json.state, "expired");
});

test("shared login: no dashboard session means no access, and an unbound bridge behaves the same", async () => {
  const none = (await panelWith(null).api("activation-status", "cookie", {})) as { json: Record<string, unknown> };
  assert.equal(none.json.state, "expired");

  const unbound = new AdminPanel({} as never, {} as never, [], () => "guild-1");
  const res = (await unbound.api("activation-status", "cookie", {})) as { json: Record<string, unknown> };
  assert.equal(res.json.state, "expired");
  const noCookie = (await panelWith({ actor: { id: "42", name: "Ada", isAdmin: true } }).api("activation-status", "", {})) as { json: Record<string, unknown> };
  assert.equal(noCookie.json.state, "expired");
});

test("shared login: a failing session lookup is a closed door, not an error", async () => {
  const panel = new AdminPanel({} as never, {} as never, [], () => "guild-1");
  panel.bindSharedAuth({
    authenticate: async () => {
      throw new Error("database down");
    },
  });
  const res = (await panel.api("activation-status", "cookie", {})) as { json: Record<string, unknown> };
  assert.equal(res.json.state, "expired");
});

test("the shell: an admin session is served it, rendered for the mount it came from", async () => {
  const panel = panelWith({ actor: { id: "42", name: "Ada", isAdmin: true } });
  const res = (await panel.page("", "dash-session", { basePath: "/panel/config" })) as { html: string };
  assert.ok(res.html, "the shell is served");
  // The shell must post back to the mount it came from: that mount reads the
  // dashboard cookie, so another api path would look expired.
  assert.match(res.html, /"\/panel\/config\/api\/"/);
  assert.match(res.html, /Back to dashboard/);
});

test("the shell: an operator or no session is refused it", async () => {
  const operator = (await panelWith({ actor: { id: "7", name: "Viewer", isAdmin: false } }).page("", "dash-session", { basePath: "/panel/config" })) as { status: number };
  assert.equal(operator.status, 401);
  const none = (await panelWith(null).page("", "dash-session", { basePath: "/panel/config" })) as { status: number };
  assert.equal(none.status, 401);
});

test("the shell without a back link renders only for a standalone page", () => {
  const html = renderAdminShell({ nonce: "N", apiBase: "/panel/config" });
  assert.match(html, /"\/panel\/config\/api\/"/);
  assert.ok(!/Back to dashboard/.test(html), "no back link unless one is given");
});

test("the status answer carries the area menu of an admin with several areas", async () => {
  const panel = new AdminPanel({} as never, {} as never, [], () => "guild-1", undefined, new AreaMenus(async () => 2));
  panel.bindSharedAuth({ authenticate: async () => ({ actor: { id: "42", name: "Ada", isAdmin: true, areas: ["queue", "panel", "config"] } }) });
  const res = (await panel.api("activation-status", "cookie", {})) as { json: { areas: { current: string; items: Array<{ key: string; count?: number }> } } };
  assert.equal(res.json.areas.current, "config");
  assert.deepEqual(res.json.areas.items.map((i) => i.key), ["queue", "panel", "config"]);
  assert.equal(res.json.areas.items[0].count, 2);
});

// ---- fresh sign-in for dangerous changes ----

function hubPanel(fresh: boolean) {
  const calls: string[] = [];
  const settings = {
    updateAuthentik: async () => void calls.push("updateAuthentik"),
    updateDashboardEnabled: async () => void calls.push("updateDashboardEnabled"),
  };
  const modules = [
    makeInfraHub({
      vaultReconfigure: async () => "ok",
      vaultMigrate: async () => (calls.push("migrate"), "migrated"),
      vaultReverse: async () => (calls.push("reverse"), "reversed"),
      setTemporalEnabled: async () => undefined,
    }),
    makeMaintenanceHub({ resetBridgeData: async () => (calls.push("reset"), "reset"), runSlaNow: async () => "ran" }),
    makeSignInHub(),
  ];
  const panel = new AdminPanel(settings as never, {} as never, modules, () => "guild-1");
  panel.bindSharedAuth({ authenticate: async () => ({ actor: { id: "42", name: "Ada", isAdmin: true }, stepUpFresh: () => fresh }) });
  return { panel, calls };
}

type Json = Record<string, unknown>;
const act = async (panel: AdminPanel, hub: string, key: string) =>
  (await panel.api("action", "cookie", { hub, key, confirmWord: "CONFIRM" })).json as Json;
const save = async (panel: AdminPanel, field: string, value: unknown) =>
  (await panel.api("save", "cookie", { hub: "signin", section: "provider", field, value })).json as Json;

test("a stale sign-in is sent to confirm before a vault migration, a reverse or a bridge reset", async () => {
  const { panel, calls } = hubPanel(false);
  for (const [hub, key] of [["infra", "vault_migrate"], ["infra", "vault_reverse"], ["maintenance", "reset_bridge"]]) {
    const res = await act(panel, hub, key);
    assert.equal(res.ok, false);
    assert.equal(res.needsStepUp, true, `${key} asks for a fresh sign-in`);
  }
  assert.deepEqual(calls, [], "nothing ran");
});

test("a fresh sign-in still needs the typed word, then the action runs", async () => {
  const { panel, calls } = hubPanel(true);
  const noWord = (await panel.api("action", "cookie", { hub: "infra", key: "vault_migrate" })).json as Json;
  assert.equal(noWord.ok, false);
  assert.equal(noWord.needsStepUp, undefined);
  for (const [hub, key] of [["infra", "vault_migrate"], ["infra", "vault_reverse"], ["maintenance", "reset_bridge"]]) {
    assert.equal((await act(panel, hub, key)).ok, true);
  }
  assert.deepEqual(calls, ["migrate", "reverse", "reset"]);
});

test("the sign-in settings need a fresh sign-in, the dashboard switch does not", async () => {
  const stale = hubPanel(false);
  for (const field of ["authentikIssuer", "authentikClientId", "authentikClientSecret", "authentikGroupSupport"]) {
    const res = await save(stale.panel, field, "https://auth.example.test");
    assert.equal(res.needsStepUp, true, `${field} is held back`);
  }
  assert.ok(!stale.calls.includes("updateAuthentik"));
  const sw = await save(stale.panel, "dashboardEnabled", false);
  assert.equal(sw.ok, true);

  const fresh = hubPanel(true);
  const res = await save(fresh.panel, "authentikIssuer", "https://auth.example.test");
  assert.equal(res.ok, true);
  assert.deepEqual(fresh.calls, ["updateAuthentik"]);
});

test("a bridge that reports nothing about freshness counts as stale", async () => {
  const { panel } = hubPanel(true);
  panel.bindSharedAuth({ authenticate: async () => ({ actor: { id: "42", name: "Ada", isAdmin: true } }) });
  assert.equal((await act(panel, "infra", "vault_migrate")).needsStepUp, true);
});

test("the shell sends a held-back change through the provider and back", () => {
  const html = renderAdminShell({ nonce: "N", apiBase: "/panel/config" });
  assert.match(html, /needsStepUp/);
  assert.match(html, /\/auth\/start\?app=panel&confirm=1&to=/);
});

test("the dashboard switch off closes the config panel too", async () => {
  let reads = 0;
  const settings = { dashboardEnabled: () => false, dashboardEpoch: () => 0, authentikGroups: () => ({}) };
  const sessions = { get: async () => (reads++, null) };
  const auth = new DashboardAuth(settings as never, sessions as never, {} as never, {} as never);
  assert.equal(await auth.authenticate("cookie"), null);
  assert.equal(reads, 0, "a switched-off dashboard reads no session");
  const panel = new AdminPanel({} as never, {} as never, [], () => "guild-1");
  panel.bindSharedAuth({ authenticate: (cookie) => auth.authenticate(cookie) });
  assert.equal(((await panel.api("activation-status", "cookie", {})).json as Json).state, "expired");
  assert.equal(((await panel.page("", "cookie", { basePath: "/panel/config" })) as { status: number }).status, 401);
});
