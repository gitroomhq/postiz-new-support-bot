import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { Express } from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { CallbackServer } from "../CallbackServer";
import { OAuthManager } from "../../auth/OAuthManager";
import type { SessionStore } from "../../auth/SessionStore";
import type { BotConfig } from "../../config";

// The Postiz link: the OAuth state is bound to the Discord user who pressed
// Start Here, so a link opened in someone else's browser must store nothing
// until that Discord user types the code the browser shows.

const config = {
  server: { port: 0 },
  postiz: { clientId: "cid", clientSecret: "secret", apiUrl: "https://api.postiz.test", frontendUrl: "https://app.postiz.test" },
} as unknown as BotConfig;

function fakeSessions() {
  const pending = new Map<string, { discordUserId: string; channelId: string; interactionToken: string | null; createdAt: Date }>();
  const stored: Array<{ discordUserId: string; accessToken: string; postizUserId?: string; stripeCustomerId?: string }> = [];
  const store = {
    addPendingAuth: async (state: string, discordUserId: string, channelId: string, interactionToken?: string) => {
      pending.set(state, { discordUserId, channelId, interactionToken: interactionToken ?? null, createdAt: new Date() });
    },
    peekPendingAuth: async (state: string) => {
      const p = pending.get(state);
      return p ? { discordUserId: p.discordUserId } : null;
    },
    consumePendingAuth: async (state: string) => {
      const p = pending.get(state) ?? null;
      pending.delete(state);
      return p;
    },
    setSession: async (discordUserId: string, accessToken: string, postizUserId?: string, stripeCustomerId?: string) => {
      stored.push({ discordUserId, accessToken, postizUserId, stripeCustomerId });
    },
  } as unknown as SessionStore;
  return { store, stored };
}

const realFetch = globalThis.fetch;
const exchanged: string[] = [];
globalThis.fetch = (async (_url: string, init?: { body?: string }) => {
  const body = JSON.parse(init?.body ?? "{}") as { code?: string };
  exchanged.push(body.code ?? "");
  return new Response(JSON.stringify({ access_token: "tok-victim", id: "usr_victim", cus: "cus_victim" }), { status: 200 });
}) as typeof fetch;

function stateOf(url: string): string {
  return new URL(url).searchParams.get("state")!;
}

function server(oauth: OAuthManager, onLinkPending?: (id: string, token: string | null) => Promise<void>) {
  const s = new CallbackServer(config, oauth, onLinkPending);
  return (s as unknown as { app: Express }).app;
}

const servers: Server[] = [];
async function listen(app: Express): Promise<string> {
  const s = app.listen(0, "127.0.0.1");
  servers.push(s);
  await new Promise<void>((resolve) => s.once("listening", resolve));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

after(() => {
  for (const s of servers) s.close();
  globalThis.fetch = realFetch;
});

const sameOrigin = { "Content-Type": "application/json", "x-panel-request": "1", "Sec-Fetch-Site": "same-origin" };

test("a link finished in another browser stores nothing without the Discord-side code", async () => {
  const { store, stored } = fakeSessions();
  const oauth = new OAuthManager(config, store);
  const url = await oauth.generateAuthUrl("111", "chan", "itok", "attacker");
  const pending: string[] = [];
  const base = await listen(server(oauth, async (id) => void pending.push(id)));

  // The victim opens the attacker's link: the page names the attacker and exchanges nothing.
  const page = await realFetch(`${base}/callback?code=c1&state=${stateOf(url)}`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes("@attacker"));
  assert.equal(exchanged.includes("c1"), false);
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'nonce-/);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");

  // A cross-site POST is refused before the code is exchanged.
  const noHeader = await realFetch(`${base}/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code: "c1", state: stateOf(url) }),
  });
  assert.equal(noHeader.status, 403);
  const crossSite = await realFetch(`${base}/callback`, {
    method: "POST",
    headers: { ...sameOrigin, "Sec-Fetch-Site": "cross-site" },
    body: JSON.stringify({ code: "c1", state: stateOf(url) }),
  });
  assert.equal(crossSite.status, 403);
  const foreignOrigin = await realFetch(`${base}/callback`, {
    method: "POST",
    headers: { ...sameOrigin, Origin: "https://evil.test" },
    body: JSON.stringify({ code: "c1", state: stateOf(url) }),
  });
  assert.equal(foreignOrigin.status, 403);
  assert.equal(exchanged.includes("c1"), false);

  // The victim confirms: the code is exchanged, but nothing is stored.
  const confirm = await realFetch(`${base}/callback`, {
    method: "POST",
    headers: sameOrigin,
    body: JSON.stringify({ code: "c1", state: stateOf(url) }),
  });
  assert.equal(confirm.status, 200);
  const { linkCode } = (await confirm.json()) as { linkCode: string };
  assert.match(linkCode, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  assert.deepEqual(stored, []);
  assert.deepEqual(pending, ["111"]);

  // The attacker, without the code the victim's browser shows, cannot finish it.
  assert.equal(await oauth.completeLink("111", "AAAA-AAAA" === linkCode ? "BBBB-BBBB" : "AAAA-AAAA"), "mismatch");
  for (let i = 0; i < 3; i++) await oauth.completeLink("111", "0000-0000" === linkCode ? "1111-1111" : "0000-0000");
  assert.equal(await oauth.completeLink("111", "ZZZZ-ZZZZ" === linkCode ? "YYYY-YYYY" : "ZZZZ-ZZZZ"), "locked_out");
  assert.equal(await oauth.completeLink("111", linkCode), "none");
  assert.deepEqual(stored, []);

  // The state is single use: a replay of the confirm is refused.
  const replay = await realFetch(`${base}/callback`, {
    method: "POST",
    headers: sameOrigin,
    body: JSON.stringify({ code: "c1", state: stateOf(url) }),
  });
  assert.equal(replay.status, 400);
});

test("another Discord user cannot use a code meant for someone else", async () => {
  const { store, stored } = fakeSessions();
  const oauth = new OAuthManager(config, store);
  const url = await oauth.generateAuthUrl("111", "chan", "itok", "ada");
  const { linkCode } = await oauth.handleCallback("c2", stateOf(url));
  assert.equal(await oauth.completeLink("222", linkCode), "none");
  assert.deepEqual(stored, []);
});

test("the normal flow links the Postiz account to the Discord user who pressed Start Here", async () => {
  const { store, stored } = fakeSessions();
  const oauth = new OAuthManager(config, store);
  const url = await oauth.generateAuthUrl("333", "chan", "itok", "ada");
  const base = await listen(server(oauth));

  const page = await realFetch(`${base}/callback?code=c3&state=${stateOf(url)}`);
  assert.ok((await page.text()).includes("@ada"));
  const confirm = await realFetch(`${base}/callback`, {
    method: "POST",
    headers: sameOrigin,
    body: JSON.stringify({ code: "c3", state: stateOf(url) }),
  });
  const { linkCode } = (await confirm.json()) as { linkCode: string };
  assert.equal(oauth.hasPendingLink("333"), true);

  // Typed without the hyphen and in lower case.
  assert.equal(await oauth.completeLink("333", linkCode.replace("-", "").toLowerCase()), "linked");
  assert.deepEqual(stored, [{ discordUserId: "333", accessToken: "tok-victim", postizUserId: "usr_victim", stripeCustomerId: "cus_victim" }]);
  assert.equal(oauth.hasPendingLink("333"), false);
});

test("an unknown or expired state shows no page and a name is escaped", async () => {
  const { store } = fakeSessions();
  const oauth = new OAuthManager(config, store);
  const base = await listen(server(oauth));
  const unknown = await realFetch(`${base}/callback?code=c4&state=nope`);
  assert.equal(unknown.status, 400);

  const url = await oauth.generateAuthUrl("444", "chan", undefined, '<img src=x onerror="1">');
  const html = await (await realFetch(`${base}/callback?code=c4&state=${stateOf(url)}`)).text();
  assert.equal(html.includes("<img src=x"), false);
  assert.ok(html.includes("&lt;img src=x"));
});
