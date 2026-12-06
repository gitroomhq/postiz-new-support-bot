import { test } from "node:test";
import assert from "node:assert/strict";
import { AdminPanel } from "../AdminPanel";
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
