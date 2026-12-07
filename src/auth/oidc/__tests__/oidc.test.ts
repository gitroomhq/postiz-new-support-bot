process.env.STRIPE_SECRET_KEY ??= "sk_test_oidc_spec";
process.env.DATABASE_URL ??= "postgres://oidc-spec";
process.env.DISCORD_TOKEN ??= "oidc-spec-discord";

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { OidcClient, OidcError, pkcePair, type OidcFetch, type OidcSettings } from "../OidcClient";
import { WebSignIn, recheckWithProvider, safeReturn, httpsBase, FLOW_COOKIE, STEP_UP_WINDOW_MS, type SignInPort } from "../WebSignIn";
import type { OidcIdentity } from "../OidcClient";
import { encryptSecret } from "../../../util/crypto";

// The sign-in flow against a fake provider: discovery, JWKS, the token
// endpoint and the ID token checks, then the shared callback (state, flow
// cookie, group admission, confirmation). No network.

const ISSUER = "https://auth.example.com/application/o/bot/";
const CLIENT_ID = "bot-client-id";
const CLIENT_SECRET = "bot-client-secret-value";
const PUBLIC = "https://bot.example.com";
const NOW = 2_000_000_000_000;
const NOW_S = Math.floor(NOW / 1000);

const b64 = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const otherRsa = generateKeyPairSync("rsa", { modulusLength: 2048 });

function jwk(pub: KeyObject, kid: string, extra: Record<string, unknown> = {}) {
  return { ...pub.export({ format: "jwk" }), kid, use: "sig", ...extra };
}

type Alg = "RS256" | "ES256" | "none" | "HS256";

function sign(claims: Record<string, unknown>, opts: { alg?: Alg; kid?: string; key?: KeyObject } = {}): string {
  const alg = opts.alg ?? "RS256";
  const kid = opts.kid ?? (alg === "ES256" ? "e1" : "r1");
  const head = b64({ alg, typ: "JWT", kid });
  const body = b64(claims);
  const input = `${head}.${body}`;
  if (alg === "none") return `${input}.`;
  if (alg === "HS256") return `${input}.${createHmac("sha256", "shared").update(input).digest("base64url")}`;
  const signer = createSign("sha256");
  signer.update(input);
  const key = opts.key ?? (alg === "ES256" ? ec.privateKey : rsa.privateKey);
  const sig = alg === "ES256" ? signer.sign({ key, dsaEncoding: "ieee-p1363" }) : signer.sign(key);
  return `${input}.${sig.toString("base64url")}`;
}

interface Provider {
  fetchFn: OidcFetch;
  calls: Array<{ url: string; body: URLSearchParams | null }>;
  // The next token endpoint answer.
  token: (form: URLSearchParams) => { status: number; json?: unknown } | "throw";
  discovery: Record<string, unknown>;
  keys: unknown[];
  userinfo: { status: number; json?: unknown };
}

function provider(): Provider {
  const p: Provider = {
    calls: [],
    discovery: {
      issuer: ISSUER,
      authorization_endpoint: "https://auth.example.com/application/o/authorize/",
      token_endpoint: "https://auth.example.com/application/o/token/",
      jwks_uri: "https://auth.example.com/application/o/bot/jwks/",
      userinfo_endpoint: "https://auth.example.com/application/o/userinfo/",
    },
    keys: [jwk(rsa.publicKey, "r1"), jwk(ec.publicKey, "e1")],
    token: () => ({ status: 400, json: { error: "invalid_grant" } }),
    userinfo: { status: 200, json: {} },
    fetchFn: async () => new Response(null, { status: 500 }),
  };
  p.fetchFn = async (url, init) => {
    const body = typeof init.body === "string" ? new URLSearchParams(init.body) : null;
    p.calls.push({ url, body });
    const reply = (status: number, json?: unknown) => new Response(json === undefined ? null : JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } });
    if (url.endsWith("/.well-known/openid-configuration")) return reply(200, p.discovery);
    if (url === p.discovery.jwks_uri) return reply(200, { keys: p.keys });
    if (url === p.discovery.token_endpoint) {
      const r = p.token(body ?? new URLSearchParams());
      if (r === "throw") throw new Error("connect ECONNREFUSED");
      return reply(r.status, r.json);
    }
    if (url === p.discovery.userinfo_endpoint) return reply(p.userinfo.status, p.userinfo.json);
    return reply(404);
  };
  return p;
}

function settings(over: Partial<OidcSettings> = {}): OidcSettings {
  return {
    authentikIssuer: () => ISSUER,
    authentikClientId: () => CLIENT_ID,
    authentikClientSecret: () => CLIENT_SECRET,
    ...over,
  };
}

function claims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: "42",
    exp: NOW_S + 300,
    iat: NOW_S,
    auth_time: NOW_S,
    nonce: "n-1",
    email: "ada@example.com",
    email_verified: true,
    name: "Ada",
    groups: ["App: Support Dashboard"],
    ...over,
  };
}

function client(p: Provider, s: OidcSettings = settings()) {
  return new OidcClient(s, p.fetchFn, () => NOW);
}

async function exchange(c: OidcClient, p: Provider, idToken: string, nonce = "n-1") {
  p.token = () => ({ status: 200, json: { id_token: idToken, refresh_token: "rt-1", access_token: "at-1" } });
  return c.exchangeCode({ code: "code-1", verifier: "ver-1", redirectUri: `${PUBLIC}/auth/callback`, nonce });
}

async function refused(run: Promise<unknown>, reason?: string): Promise<OidcError> {
  try {
    await run;
  } catch (e) {
    assert.ok(e instanceof OidcError, `expected OidcError, got ${String(e)}`);
    if (reason) assert.equal(e.reason, reason);
    return e;
  }
  assert.fail("expected a refusal");
}

// ---- the authorization request ----

test("the authorization URL carries PKCE S256, state, nonce, scopes and an optional max_age", async () => {
  const p = provider();
  const c = client(p);
  const { verifier, challenge } = pkcePair();
  assert.equal(challenge, createHash("sha256").update(verifier).digest("base64url"));
  const url = new URL(await c.authorizeUrl({ state: "s1", nonce: "n1", challenge, redirectUri: `${PUBLIC}/auth/callback`, maxAgeSeconds: 270 }));
  assert.equal(url.origin + url.pathname, "https://auth.example.com/application/o/authorize/");
  const q = url.searchParams;
  assert.equal(q.get("response_type"), "code");
  assert.equal(q.get("client_id"), CLIENT_ID);
  assert.equal(q.get("redirect_uri"), `${PUBLIC}/auth/callback`);
  assert.equal(q.get("scope"), "openid email profile");
  assert.equal(q.get("code_challenge"), challenge);
  assert.equal(q.get("code_challenge_method"), "S256");
  assert.equal(q.get("state"), "s1");
  assert.equal(q.get("nonce"), "n1");
  assert.equal(q.get("max_age"), "270");
  const plain = new URL(await c.authorizeUrl({ state: "s", nonce: "n", challenge, redirectUri: `${PUBLIC}/auth/callback` }));
  assert.equal(plain.searchParams.has("max_age"), false);
});

test("discovery is refused when the document names another issuer or an endpoint on another host", async () => {
  const wrongIssuer = provider();
  wrongIssuer.discovery.issuer = "https://evil.example.net/";
  await refused(client(wrongIssuer).authorizeUrl({ state: "s", nonce: "n", challenge: "c", redirectUri: "x" }), "discovery");

  const wrongHost = provider();
  wrongHost.discovery.token_endpoint = "https://evil.example.net/token";
  await refused(client(wrongHost).authorizeUrl({ state: "s", nonce: "n", challenge: "c", redirectUri: "x" }), "discovery");

  const plainHttp = provider();
  await refused(client(plainHttp, settings({ authentikIssuer: () => "http://auth.example.com/application/o/bot/" })).authorizeUrl({ state: "s", nonce: "n", challenge: "c", redirectUri: "x" }), "discovery");
});

test("nothing is configured until issuer, client id and secret are all set", async () => {
  const p = provider();
  assert.equal(client(p).configured(), true);
  assert.equal(client(p, settings({ authentikClientSecret: () => null })).configured(), false);
  assert.equal(client(p, settings({ authentikIssuer: () => null })).configured(), false);
  await refused(client(p, settings({ authentikClientId: () => null })).authorizeUrl({ state: "s", nonce: "n", challenge: "c", redirectUri: "x" }), "not_configured");
});

// ---- the token exchange and the ID token checks ----

test("the code exchange sends the verifier and the client secret and returns the identity", async () => {
  const p = provider();
  const c = client(p);
  const out = await exchange(c, p, sign(claims()));
  const call = p.calls.find((x) => x.url === p.discovery.token_endpoint)!;
  assert.equal(call.body!.get("grant_type"), "authorization_code");
  assert.equal(call.body!.get("code"), "code-1");
  assert.equal(call.body!.get("code_verifier"), "ver-1");
  assert.equal(call.body!.get("client_id"), CLIENT_ID);
  assert.equal(call.body!.get("client_secret"), CLIENT_SECRET);
  assert.equal(call.body!.get("redirect_uri"), `${PUBLIC}/auth/callback`);
  assert.deepEqual(out.identity, {
    sub: "42",
    email: "ada@example.com",
    emailVerified: true,
    name: "Ada",
    groups: ["App: Support Dashboard"],
    authTime: NOW_S,
    authTimeClaim: true,
  });
  assert.equal(out.refreshToken, "rt-1");
});

test("RS256 and ES256 tokens verify against the JWKS", async () => {
  const p = provider();
  const c = client(p);
  assert.equal((await exchange(c, p, sign(claims(), { alg: "RS256" }))).identity.sub, "42");
  assert.equal((await exchange(c, p, sign(claims(), { alg: "ES256" }))).identity.sub, "42");
});

test("the JWKS is fetched again for a key id it does not know, at most once a minute", async () => {
  const p = provider();
  let now = NOW;
  const c = new OidcClient(settings(), p.fetchFn, () => now);
  await exchange(c, p, sign(claims()));
  const jwksCalls = () => p.calls.filter((x) => x.url === p.discovery.jwks_uri).length;
  assert.equal(jwksCalls(), 1);
  const rotated = generateKeyPairSync("rsa", { modulusLength: 2048 });
  p.keys = [jwk(rotated.publicKey, "r2")];
  const token = sign(claims(), { kid: "r2", key: rotated.privateKey });
  await refused(exchange(c, p, token), "id_token");
  assert.equal(jwksCalls(), 1, "no second fetch inside a minute");
  now += 61_000;
  const out = await exchange(c, p, sign(claims({ iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 300 }), { kid: "r2", key: rotated.privateKey }));
  assert.equal(out.identity.sub, "42");
  assert.equal(jwksCalls(), 2);
});

test("an ID token that fails any check is refused", async () => {
  const p = provider();
  const c = client(p);
  const cases: Array<[string, string, string]> = [
    ["issuer", sign(claims({ iss: "https://auth.example.com/other/" })), "issuer"],
    ["audience", sign(claims({ aud: "someone-else" })), "audience"],
    ["several audiences without azp", sign(claims({ aud: [CLIENT_ID, "other"] })), "audience"],
    ["nonce", sign(claims({ nonce: "replayed" })), "nonce"],
    ["expired", sign(claims({ exp: NOW_S - 120 })), "expired"],
    ["issued in the future", sign(claims({ iat: NOW_S + 3600, exp: NOW_S + 7200 })), "not_yet_valid"],
    ["no subject", sign(claims({ sub: "" })), "subject"],
    ["alg none", sign(claims(), { alg: "none" }), "algorithm"],
    ["HS256", sign(claims(), { alg: "HS256" }), "algorithm"],
    ["signed by another key", sign(claims(), { key: otherRsa.privateKey }), "signature"],
    ["unknown key id", sign(claims(), { kid: "missing" }), "key"],
    ["not a token", "abc.def", "malformed"],
  ];
  for (const [name, token, reason] of cases) {
    const e = await refused(exchange(c, p, token), "id_token");
    assert.match(e.message, new RegExp(reason), name);
  }
});

test("a tampered payload fails the signature", async () => {
  const p = provider();
  const c = client(p);
  const [h, , s] = sign(claims()).split(".");
  const forged = `${h}.${b64(claims({ sub: "1", groups: ["App: Support Admin"] }))}.${s}`;
  await refused(exchange(c, p, forged), "id_token");
});

test("the token endpoint answering badly is an error, not an identity", async () => {
  const p = provider();
  const c = client(p);
  p.token = () => ({ status: 400, json: { error: "invalid_grant" } });
  await refused(c.exchangeCode({ code: "c", verifier: "v", redirectUri: "r", nonce: "n-1" }), "token");
  p.token = () => ({ status: 200, json: { access_token: "only" } });
  await refused(c.exchangeCode({ code: "c", verifier: "v", redirectUri: "r", nonce: "n-1" }), "id_token");
  p.token = () => "throw";
  await refused(c.exchangeCode({ code: "c", verifier: "v", redirectUri: "r", nonce: "n-1" }), "token");
});

// ---- the five-minute check ----

test("refresh returns the new groups, ends on a refusal and reports an unreachable provider", async () => {
  const p = provider();
  const c = client(p);
  p.token = (form) => {
    assert.equal(form.get("grant_type"), "refresh_token");
    assert.equal(form.get("refresh_token"), "rt-1");
    return { status: 200, json: { id_token: sign(claims({ nonce: undefined, groups: ["App: Intercom Queue"] })), refresh_token: "rt-2" } };
  };
  const ok = await c.refresh("rt-1", "42");
  assert.ok(ok.ok);
  if (ok.ok) {
    assert.deepEqual(ok.identity.groups, ["App: Intercom Queue"]);
    assert.equal(ok.refreshToken, "rt-2");
  }

  p.token = () => ({ status: 200, json: { id_token: sign(claims({ sub: "43" })) } });
  assert.deepEqual(await c.refresh("rt-1", "42"), { ok: false, reason: "denied" });

  p.token = () => ({ status: 400, json: { error: "invalid_grant" } });
  assert.deepEqual(await c.refresh("rt-1", "42"), { ok: false, reason: "denied" });
  p.token = () => ({ status: 503 });
  assert.deepEqual(await c.refresh("rt-1", "42"), { ok: false, reason: "unavailable" });
  p.token = () => "throw";
  assert.deepEqual(await c.refresh("rt-1", "42"), { ok: false, reason: "unavailable" });
});

test("refresh falls back to userinfo when the response has no ID token", async () => {
  const p = provider();
  const c = client(p);
  p.token = () => ({ status: 200, json: { access_token: "at-2" } });
  p.userinfo = { status: 200, json: { sub: "42", email: "ada@example.com", email_verified: true, groups: ["App: Support Admin"] } };
  const r = await c.refresh("rt-1", "42");
  assert.ok(r.ok);
  if (r.ok) assert.deepEqual(r.identity.groups, ["App: Support Admin"]);
  p.userinfo = { status: 401 };
  assert.deepEqual(await c.refresh("rt-1", "42"), { ok: false, reason: "denied" });
  p.userinfo = { status: 502 };
  assert.deepEqual(await c.refresh("rt-1", "42"), { ok: false, reason: "unavailable" });
  p.userinfo = { status: 200, json: { sub: "someone-else" } };
  assert.deepEqual(await c.refresh("rt-1", "42"), { ok: false, reason: "denied" });
});

test("recheckWithProvider maps the outcomes a session cares about", async () => {
  const p = provider();
  const c = client(p);
  p.token = () => ({ status: 200, json: { id_token: sign(claims({ nonce: undefined })), refresh_token: "rt-9" } });
  const stored = encryptSecret("rt-1");
  const ok = await recheckWithProvider(c, stored, "42");
  assert.equal(ok.kind, "ok");
  if (ok.kind === "ok") assert.ok(ok.refreshToken && ok.refreshToken !== "rt-9", "the new refresh token is stored encrypted");

  assert.deepEqual(await recheckWithProvider(c, null, "42"), { kind: "ended" });
  assert.deepEqual(await recheckWithProvider(c, "", "42"), { kind: "ended" });
  p.token = () => ({ status: 400, json: {} });
  assert.deepEqual(await recheckWithProvider(c, stored, "42"), { kind: "ended" });
  p.token = () => "throw";
  assert.deepEqual(await recheckWithProvider(c, stored, "42"), { kind: "unavailable" });
});

test("re-checks of one session share one provider call", async () => {
  let calls = 0;
  const oidc = {
    refresh: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 10));
      return { ok: true, identity: { sub: "42", email: "ada@example.com", emailVerified: true, name: "Ada", groups: [], authTime: 0 }, refreshToken: "rt-2" };
    },
  } as unknown as OidcClient;
  const stored = encryptSecret("rt-1");
  const [a, b] = await Promise.all([
    recheckWithProvider(oidc, stored, "42", { key: "sess-1" }),
    recheckWithProvider(oidc, stored, "42", { key: "sess-1" }),
  ]);
  assert.equal(calls, 1);
  assert.equal(a.kind, "ok");
  assert.equal(b.kind, "ok");
  await recheckWithProvider(oidc, stored, "42", { key: "sess-1" });
  assert.equal(calls, 2, "a later re-check asks again");
  await Promise.all([recheckWithProvider(oidc, stored, "42", { key: "sess-2" }), recheckWithProvider(oidc, stored, "42", { key: "sess-3" })]);
  assert.equal(calls, 4, "other sessions are not held up");
});

test("a refusal with a rotated token in the row retries with it; a row that did not change ends the session", async () => {
  const used: string[] = [];
  const oidc = {
    refresh: async (rt: string) => {
      used.push(rt);
      return rt === "rt-new" ? { ok: true, identity: { sub: "42", email: "a@example.com", emailVerified: true, name: null, groups: [], authTime: 0 }, refreshToken: "rt-newer" } : { ok: false, reason: "denied" };
    },
  } as unknown as OidcClient;
  const old = encryptSecret("rt-old");
  const rotated = encryptSecret("rt-new");

  const kept = await recheckWithProvider(oidc, old, "42", { reread: async () => rotated });
  assert.equal(kept.kind, "ok");
  assert.deepEqual(used, ["rt-old", "rt-new"]);

  used.length = 0;
  assert.deepEqual(await recheckWithProvider(oidc, old, "42", { reread: async () => old }), { kind: "ended" });
  assert.deepEqual(await recheckWithProvider(oidc, old, "42", { reread: async () => null }), { kind: "ended" });
  assert.deepEqual(await recheckWithProvider(oidc, old, "42", { reread: async () => { throw new Error("db"); } }), { kind: "ended" });
  assert.equal(used.length, 3, "one provider call each, no retry");
});

// ---- helpers ----

test("safeReturn keeps a return path inside the page", () => {
  assert.equal(safeReturn("/support/customers?id=1", "/support"), "/support/customers?id=1");
  assert.equal(safeReturn("/support", "/support"), "/support");
  for (const bad of ["https://evil.example.net/support", "//evil.example.net", "/support/../panel", "/panel", "/supportx", "\\support", "/support//x", undefined, 5, "/" + "a".repeat(600)]) {
    assert.equal(safeReturn(bad, "/support"), "/support", String(bad));
  }
});

test("httpsBase accepts https and localhost only", () => {
  assert.equal(httpsBase("https://bot.example.com/some/path"), "https://bot.example.com");
  assert.equal(httpsBase("http://localhost:3000"), "http://localhost:3000");
  assert.equal(httpsBase("http://bot.example.com"), null);
  assert.equal(httpsBase(null), null);
  assert.equal(httpsBase("not a url"), null);
});

// ---- the shared sign-in ----

interface FakePort extends SignInPort {
  sessions: Array<{ identity: OidcIdentity; refresh: string | null }>;
  confirmed: string[];
  refusals: Array<{ reason: string; email: string | null; sub: string | null }>;
  on: boolean;
  allowed: string[];
  confirmOk: boolean;
}

function fakePort(app: "support" | "queue" | "panel" = "support"): FakePort {
  const port: FakePort = {
    app,
    basePath: `/${app}`,
    cookieName: `__Host-${app}`,
    cookieMaxAgeSeconds: 3600,
    sessions: [],
    confirmed: [],
    refusals: [],
    on: true,
    allowed: ["App: Support Dashboard"],
    confirmOk: true,
    enabled: () => port.on,
    admits: (identity) => identity.groups.some((g) => port.allowed.includes(g)),
    createSession: async (identity, refresh) => {
      port.sessions.push({ identity, refresh });
      return `token-${port.sessions.length}`;
    },
    confirmSession: async (cookie) => {
      port.confirmed.push(cookie);
      return port.confirmOk;
    },
    auditRefusal: (e) => port.refusals.push(e),
  };
  return port;
}

function flow(over: { base?: string | null; settings?: OidcSettings } = {}) {
  const p = provider();
  let now = NOW;
  const oidc = new OidcClient(over.settings ?? settings(), p.fetchFn, () => now);
  const web = new WebSignIn({ resolvedPublicBaseUrl: () => (over.base === undefined ? `${PUBLIC}/` : over.base) }, oidc, () => now);
  const port = fakePort();
  web.register(port);
  return { p, web, port, advance: (ms: number) => (now += ms) };
}

function cookieValue(setCookies: string[], name: string): string {
  const line = setCookies.find((c) => c.startsWith(`${name}=`));
  assert.ok(line, `no ${name} cookie`);
  return line.slice(name.length + 1).split(";")[0];
}

async function begin(f: ReturnType<typeof flow>, query: Record<string, unknown> = { app: "support" }) {
  const r = await f.web.start(query);
  assert.equal(r.status, 302);
  if (r.status !== 302) throw new Error("unreachable");
  const url = new URL(r.location);
  return { url, state: url.searchParams.get("state")!, nonce: url.searchParams.get("nonce")!, flow: cookieValue(r.setCookies, FLOW_COOKIE), setCookies: r.setCookies };
}

function answer(f: ReturnType<typeof flow>, nonce: string, over: Record<string, unknown> = {}) {
  f.p.token = () => ({ status: 200, json: { id_token: sign(claims({ nonce, iat: Math.floor(NOW / 1000), ...over })), refresh_token: "rt-flow" } });
}

test("start sends the person to the provider with a flow cookie and the exact redirect URI", async () => {
  const f = flow();
  const s = await begin(f);
  assert.equal(s.url.searchParams.get("redirect_uri"), `${PUBLIC}/auth/callback`);
  assert.equal(s.url.searchParams.get("code_challenge_method"), "S256");
  assert.ok(s.state.length >= 24 && s.nonce.length >= 24 && s.flow.length >= 24);
  const header = s.setCookies[0];
  assert.match(header, /^__Host-signin=/);
  for (const part of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax"]) assert.ok(header.includes(part), part);
  assert.equal(s.url.searchParams.has("max_age"), false);
});

test("start answers 404 for an unknown or switched-off page and points an unconfigured box to its page", async () => {
  const f = flow();
  assert.deepEqual(await f.web.start({ app: "nope" }), { status: 404 });
  assert.deepEqual(await f.web.start({}), { status: 404 });
  f.port.on = false;
  assert.deepEqual(await f.web.start({ app: "support" }), { status: 404 });
  f.port.on = true;

  const unset = flow({ settings: settings({ authentikClientSecret: () => null }) });
  const r = await unset.web.start({ app: "support" });
  assert.deepEqual(r, { status: 302, location: "/support?e=config", setCookies: [] });

  const noBase = flow({ base: "http://bot.example.com" });
  assert.equal(noBase.web.ready(), false);
  assert.deepEqual(await noBase.web.start({ app: "support" }), { status: 302, location: "/support?e=config", setCookies: [] });
});

test("a full sign-in creates the page's session and sets its cookie", async () => {
  const f = flow();
  const s = await begin(f, { app: "support", to: "/support/customers?id=7" });
  answer(f, s.nonce);
  const r = await f.web.callback({ code: "abc123", state: s.state }, { [FLOW_COOKIE]: s.flow }, { ip: "203.0.113.5" });
  assert.equal(r.status, 302);
  if (r.status !== 302) return;
  assert.equal(r.location, "/support/customers?id=7");
  assert.equal(f.port.sessions.length, 1);
  assert.equal(f.port.sessions[0].identity.email, "ada@example.com");
  assert.ok(f.port.sessions[0].refresh?.startsWith("enc:"), "the refresh token is handed over encrypted");
  assert.match(r.setCookies.find((c) => c.startsWith("__Host-support="))!, /^__Host-support=token-1; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600$/);
  assert.match(r.setCookies.find((c) => c.startsWith(`${FLOW_COOKIE}=`))!, /Max-Age=0/);
  const token = f.p.calls.filter((c) => c.url === f.p.discovery.token_endpoint).at(-1)!;
  assert.equal(token.body!.get("code_verifier")!.length >= 43, true);
});

test("the return path of a start outside the page is replaced by the page", async () => {
  const f = flow();
  const s = await begin(f, { app: "support", to: "https://evil.example.net/" });
  answer(f, s.nonce);
  const r = await f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: s.flow }, {});
  assert.equal(r.status === 302 && r.location, "/support");
});

test("state is single use", async () => {
  const f = flow();
  const s = await begin(f);
  answer(f, s.nonce);
  const first = await f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: s.flow }, {});
  assert.equal(first.status === 302 && first.location, "/support");
  const again = await f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: s.flow }, {});
  assert.equal(again.status === 302 && again.location, "/");
  assert.equal(f.port.sessions.length, 1);
});

test("a callback without the flow cookie, with another browser's cookie or after ten minutes is refused", async () => {
  const f = flow();
  let s = await begin(f);
  answer(f, s.nonce);
  const noCookie = await f.web.callback({ code: "abc", state: s.state }, {}, {});
  assert.equal(noCookie.status === 302 && noCookie.location, "/support?e=expired");

  s = await begin(f);
  answer(f, s.nonce);
  const wrong = await f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: "another-browsers-cookie-value" }, {});
  assert.equal(wrong.status === 302 && wrong.location, "/support?e=expired");

  s = await begin(f);
  answer(f, s.nonce);
  f.advance(10 * 60_000 + 1);
  const late = await f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: s.flow }, {});
  assert.equal(late.status === 302 && late.location, "/support?e=expired");

  const unknown = await f.web.callback({ code: "abc", state: "never-issued" }, { [FLOW_COOKIE]: "x" }, {});
  assert.equal(unknown.status === 302 && unknown.location, "/");
  assert.equal(f.port.sessions.length, 0);
});

test("a provider error, a missing or malformed code are refused without a session", async () => {
  const f = flow();
  let s = await begin(f);
  const denied = await f.web.callback({ error: "access_denied", state: s.state }, { [FLOW_COOKIE]: s.flow }, {});
  assert.equal(denied.status === 302 && denied.location, "/support?e=denied");
  s = await begin(f);
  const noCode = await f.web.callback({ state: s.state }, { [FLOW_COOKIE]: s.flow }, {});
  assert.equal(noCode.status === 302 && noCode.location, "/support?e=error");
  s = await begin(f);
  const odd = await f.web.callback({ code: "a b<script>", state: s.state }, { [FLOW_COOKIE]: s.flow }, {});
  assert.equal(odd.status === 302 && odd.location, "/support?e=error");
  assert.equal(f.port.sessions.length, 0);
});

test("a token the provider signs for another nonce is refused", async () => {
  const f = flow();
  const s = await begin(f);
  answer(f, "a-nonce-from-another-flow");
  const r = await f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: s.flow }, {});
  assert.equal(r.status === 302 && r.location, "/support?e=error");
  assert.equal(f.port.sessions.length, 0);
  assert.match(f.port.refusals[0].reason, /did not confirm/);
});

test("an account without a verified email is refused", async () => {
  const f = flow();
  for (const over of [{ email_verified: false }, { email: undefined }, { email_verified: undefined }]) {
    const s = await begin(f);
    answer(f, s.nonce, over);
    const r = await f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: s.flow }, {});
    assert.equal(r.status === 302 && r.location, "/support?e=unverified");
  }
  assert.equal(f.port.sessions.length, 0);
  assert.equal(f.port.refusals.length, 3);
});

test("a person outside the page's group is refused and the refusal is audited", async () => {
  const f = flow();
  const s = await begin(f);
  answer(f, s.nonce, { groups: ["App: Intercom Queue"] });
  const r = await f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: s.flow }, { ip: "203.0.113.9" });
  assert.equal(r.status === 302 && r.location, "/support?e=group");
  assert.equal(f.port.sessions.length, 0);
  assert.deepEqual(f.port.refusals, [{ reason: "The account is not in the group this page needs.", email: "ada@example.com", sub: "42", ip: "203.0.113.9" }]);
});

test("a switched-off page answers 404 at the callback", async () => {
  const f = flow();
  const s = await begin(f);
  answer(f, s.nonce);
  f.port.on = false;
  assert.deepEqual(await f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: s.flow }, {}), { status: 404 });
});

test("a confirmation needs a sign-in younger than the window and the page's own session", async () => {
  const f = flow();
  const confirm = async (over: Record<string, unknown>, cookies: Record<string, string>) => {
    const s = await begin(f, { app: "support", confirm: "1", to: "/support/actions" });
    assert.equal(s.url.searchParams.get("max_age"), String(Math.floor(STEP_UP_WINDOW_MS / 1000) - 30));
    answer(f, s.nonce, over);
    return f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: s.flow, ...cookies }, {});
  };

  const fresh = await confirm({ auth_time: NOW_S - 10 }, { "__Host-support": "live-cookie" });
  assert.equal(fresh.status === 302 && fresh.location, "/support/actions");
  assert.deepEqual(f.port.confirmed, ["live-cookie"]);
  assert.equal(f.port.sessions.length, 0, "a confirmation never mints a session");

  const stale = await confirm({ auth_time: NOW_S - 3600 }, { "__Host-support": "live-cookie" });
  assert.equal(stale.status === 302 && stale.location, "/support?e=stepup");

  const noClaim = await confirm({ auth_time: undefined }, { "__Host-support": "live-cookie" });
  assert.equal(noClaim.status === 302 && noClaim.location, "/support?e=stepup", "the issue time alone is no proof of a fresh login");

  const noSession = await confirm({ auth_time: NOW_S }, {});
  assert.equal(noSession.status === 302 && noSession.location, "/support?e=stepup");

  f.port.confirmOk = false;
  const mismatch = await confirm({ auth_time: NOW_S }, { "__Host-support": "someone-elses" });
  assert.equal(mismatch.status === 302 && mismatch.location, "/support?e=stepup");
  assert.equal(f.port.sessions.length, 0);
});

test("a page without a confirmation hook never starts one", async () => {
  const f = flow();
  const queue = fakePort("queue");
  delete queue.confirmSession;
  f.web.register(queue);
  const s = await begin(f, { app: "queue", confirm: "1" });
  assert.equal(s.url.searchParams.has("max_age"), false);
});

test("the flow cookie of one sign-in does not open another page's session", async () => {
  const f = flow();
  const panel = fakePort("panel");
  panel.allowed = ["App: Support Admin"];
  f.web.register(panel);
  const s = await begin(f, { app: "panel" });
  answer(f, s.nonce, { groups: ["App: Support Dashboard"] });
  const r = await f.web.callback({ code: "abc", state: s.state }, { [FLOW_COOKIE]: s.flow }, {});
  assert.equal(r.status === 302 && r.location, "/panel?e=group");
  assert.equal(f.port.sessions.length + panel.sessions.length, 0);
});
