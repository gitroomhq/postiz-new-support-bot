import { test, after } from "node:test";
import assert from "node:assert/strict";
import express, { type Express } from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { CallbackServer } from "../CallbackServer";
import { AdminPanel } from "../../adminpanel/AdminPanel";
import type { MountedPanelRoute } from "../panelMount";

// Route ORDER on the merged admin surface. Express matches in registration
// order and the dashboard mounts with spaWildcard, so every assertion here
// fails silently in production if the order slips: a redirect registered after
// the mount it shadows is simply never reached, and /panel/*splat swallows
// /panel/config and serves the wrong shell behind the right URL.
//
// The shells are stubbed: this is about which handler answers, not what it
// renders.

function shell(name: string): MountedPanelRoute {
  return {
    page: async (token, cookie) => ({
      html: `<!doctype html><title>${name}</title><p>token=${token || "-"} cookie=${cookie || "-"}</p>`,
      nonce: "N",
    }),
    api: async (endpoint, sessionId) => ({ status: 200, json: { shell: name, endpoint, sessionId } }),
  };
}

const server = new CallbackServer(
  { server: { port: 0 } } as never,
  {} as never,
  undefined,
  undefined,
  undefined,
  undefined,
  shell("admin"),
  shell("dashboard"),
  undefined
);
// The express app is private only to discourage reaching past the class; a
// route-ordering test has no other way to see the routing table.
const app = (server as unknown as { app: Express }).app;

let http: Server | undefined;
let base = "";

async function start(): Promise<void> {
  if (http) return;
  const s = app.listen(0, "127.0.0.1");
  http = s;
  await new Promise<void>((resolve) => s.once("listening", resolve));
  base = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

after(() => {
  http?.close();
});

test("/billing redirects to the merged panel, query string intact", async () => {
  await start();
  const res = await fetch(`${base}/billing`, { redirect: "manual" });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/panel");

  const deep = await fetch(`${base}/billing?t=abc&x=1`, { redirect: "manual" });
  assert.equal(deep.status, 302);
  assert.equal(deep.headers.get("location"), "/panel?t=abc&x=1");
});

test("/admin/panel always redirects to /panel/config and drops the query string", async () => {
  await start();
  for (const path of ["/admin/panel", "/admin/panel?t=", "/admin/panel?t=linktoken"]) {
    const res = await fetch(`${base}${path}`, { redirect: "manual" });
    assert.equal(res.status, 302, path);
    assert.equal(res.headers.get("location"), "/panel/config", path);
  }
});

test("/panel/config serves the admin shell, not the dashboard wildcard", async () => {
  await start();
  const res = await fetch(`${base}/panel/config`, { redirect: "manual" });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<title>admin<\/title>/);
});

test("/panel/config reads the DASHBOARD cookie, which is what makes one login cover both", async () => {
  await start();
  const res = await fetch(`${base}/panel/config`, {
    headers: { Cookie: "__Host-billing=dash-session; __Host-acpanel=native" },
  });
  assert.match(await res.text(), /cookie=dash-session/);

  const api = await fetch(`${base}/panel/config/api/activation-status`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Panel-Request": "1", Cookie: "__Host-billing=dash-session" },
    body: "{}",
  });
  assert.deepEqual(await api.json(), { shell: "admin", endpoint: "activation-status", sessionId: "dash-session" });
});

test("/panel and its deep links still reach the dashboard", async () => {
  await start();
  const root = await fetch(`${base}/panel`);
  assert.match(await root.text(), /<title>dashboard<\/title>/);
  const deep = await fetch(`${base}/panel/customers/cus_123`);
  assert.match(await deep.text(), /<title>dashboard<\/title>/);
});

// The wiring, end to end, with a REAL AdminPanel behind the mount. The stub
// above proves the routing; this proves the arguments survive the trip, which
// is what actually broke: DiscordBot handed CallbackServer a forwarding object
// literal that named only `token`, so the cookie and the mount path were
// dropped and every visit rendered the standalone "link expired" page.
const realPanel = new AdminPanel({} as never, {} as never, [], () => "guild-1");
realPanel.bindSharedAuth({
  authenticate: async (cookie) => (cookie === "dash-session" ? { actor: { id: "42", name: "Ada", isAdmin: true } } : null),
});

const realServer = new CallbackServer(
  { server: { port: 0 } } as never,
  {} as never,
  undefined,
  undefined,
  undefined,
  undefined,
  realPanel,
  shell("dashboard"),
  undefined
);
const realApp = (realServer as unknown as { app: Express }).app;

test("a dashboard cookie opens the real config panel, rendered for the mount it was served from", async () => {
  const s = realApp.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => s.once("listening", resolve));
  const at = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  try {
    const res = await fetch(`${at}/panel/config`, { headers: { Cookie: "__Host-billing=dash-session" } });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /<title>Admin panel<\/title>/);
    // Posting anywhere else would authenticate against the other mount's cookie.
    assert.match(html, /"\/panel\/config\/api\/"/);
    assert.match(html, /Back to dashboard/);

    // And without the cookie it says how to get back in, rather than telling a
    // logged-in operator to go re-run a Discord command.
    const out = await fetch(`${at}/panel/config`);
    assert.equal(out.status, 401);
    assert.match(await out.text(), /Open \/panel to sign in again/);
  } finally {
    s.close();
  }
});

// The Intercom Queue mounts with spaWildcard too, and the shared sign-in routes
// (/auth/*) must be registered ahead of every page mount.
const signInStub = {
  start: async (query: Record<string, unknown>) => ({
    status: 302 as const,
    location: `https://auth.example.com/authorize?app=${String(query.app)}&to=${String(query.to)}&confirm=${String(query.confirm)}`,
    setCookies: ["__Host-signin=flow; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600"],
  }),
  callback: async (query: Record<string, unknown>, cookies: Record<string, string>) => ({
    status: 302 as const,
    location: `/queue?code=${String(query.code)}&flow=${cookies["__Host-signin"]}`,
    setCookies: [
      "__Host-signin=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
      "__Host-queue=session1; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600",
    ],
  }),
};
const queueServer = new CallbackServer(
  { server: { port: 0 } } as never,
  {} as never,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  shell("queue"),
  undefined,
  signInStub as never
);
const queueApp = (queueServer as unknown as { app: Express }).app;

test("/auth/* reach the shared sign-in, not the /queue shell; /queue deep links get the shell", async () => {
  const s = queueApp.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => s.once("listening", resolve));
  const at = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  try {
    const start = await fetch(`${at}/auth/start?app=queue&to=/queue/inbox&confirm=1`, { redirect: "manual" });
    assert.equal(start.status, 200);
    assert.equal(start.headers.get("location"), null);
    assert.match(await start.text(), /<meta http-equiv="refresh" content="0;url=https:\/\/auth.example.com\/authorize\?app=queue&amp;to=\/queue\/inbox&amp;confirm=1">/);
    assert.match(start.headers.get("set-cookie") ?? "", /__Host-signin=flow/);
    assert.equal(start.headers.get("referrer-policy"), "no-referrer");

    const cb = await fetch(`${at}/auth/callback?code=abc&state=s`, {
      redirect: "manual",
      headers: { Cookie: "__Host-signin=flow1; __Host-queue=other" },
    });
    assert.equal(cb.status, 200);
    assert.equal(cb.headers.get("location"), null);
    assert.match(await cb.text(), /content="0;url=\/queue\?code=abc&amp;flow=flow1"/);
    assert.equal(cb.headers.getSetCookie().length, 2);
    assert.match(cb.headers.get("set-cookie") ?? "", /__Host-signin=;/);

    const gone = await fetch(`${at}/queue/oauth/start`);
    assert.match(await gone.text(), /<title>queue<\/title>/, "the old route is only a SPA path now");

    const root = await fetch(`${at}/queue`);
    assert.match(await root.text(), /<title>queue<\/title>/);
    const deep = await fetch(`${at}/queue/inbox/123?f_view=random`);
    assert.match(await deep.text(), /<title>queue<\/title>/);

    const api = await fetch(`${at}/queue/api/status`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Panel-Request": "1", Cookie: "__Host-queue=sess1; __Host-billing=dash" },
      body: "{}",
    });
    assert.deepEqual(await api.json(), { shell: "queue", endpoint: "status", sessionId: "sess1" });
  } finally {
    s.close();
  }
});

test("without a bound sign-in /auth/* answer 404", async () => {
  const s = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => s.once("listening", resolve));
  const at = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  try {
    assert.equal((await fetch(`${at}/auth/start?app=support`, { redirect: "manual" })).status, 404);
    assert.equal((await fetch(`${at}/auth/callback?code=a&state=b`, { redirect: "manual" })).status, 404);
  } finally {
    s.close();
  }
});

test("sign-in navigation survives a proxy replacing Location on every response", async () => {
  const edge = express();
  edge.use((_req, res, next) => {
    res.setHeader("Location", "https://postiz.com/api/success");
    next();
  });
  edge.use(queueApp);
  const s = edge.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => s.once("listening", resolve));
  const at = `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
  try {
    for (const [path, destination] of [
      ["/auth/start?app=queue&to=/queue&confirm=0", "https://auth.example.com/authorize?app=queue&amp;to=/queue&amp;confirm=0"],
      ["/auth/callback?code=abc&state=s", "/queue?code=abc&amp;flow=nonce1"],
    ]) {
      const response = await fetch(`${at}${path}`, { redirect: "manual", headers: { Cookie: "__Host-signin=nonce1" } });
      assert.equal(response.status, 200, "a 200 ignores the proxy's Location header");
      assert.equal(response.headers.get("location"), "https://postiz.com/api/success");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      const html = await response.text();
      assert.ok(html.includes(`content="0;url=${destination}"`));
      assert.ok(html.includes(`href="${destination}"`), "manual continuation uses the same destination");
      assert.ok(!html.includes("postiz.com/api/success"));
      const nonce = /<style nonce="([^"]+)">/.exec(html)?.[1];
      assert.ok(nonce);
      assert.ok(response.headers.get("content-security-policy")?.includes(`style-src 'nonce-${nonce}'`));
      assert.ok(response.headers.getSetCookie().length > 0);
    }
  } finally {
    s.close();
  }
});
