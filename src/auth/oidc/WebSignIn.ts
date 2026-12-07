import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { log } from "../../util/logger";
import { metricCount } from "../../util/instrument";
import { encryptSecret, decryptSecret } from "../../util/crypto";
import { OidcClient, OidcError, pkcePair, type OidcIdentity } from "./OidcClient";

const authLog = log.child("signin");

// One sign-in for every web page of the bot. The person is sent to the identity
// provider and comes back to a single callback, which creates the session of
// the page they started from (each page keeps its own session table, cookie and
// limits). What a person may open is decided by their groups at the provider,
// checked again every few minutes while a session lives.

export type AuthApp = "support" | "queue" | "panel";

export const FLOW_COOKIE = "__Host-signin";
export const CALLBACK_PATH = "/auth/callback";
export const START_PATH = "/auth/start";

export const RECHECK_EVERY_MS = 5 * 60_000;
// The provider cannot be asked: a session keeps working this long past its last check.
export const RECHECK_GRACE_MS = 30 * 60_000;
// How recent a sign-in must be to count as a fresh confirmation, and the
// max_age a confirmation asks the provider for.
export const STEP_UP_WINDOW_MS = 5 * 60_000;

const STATE_TTL_MS = 10 * 60_000;
const MAX_PENDING = 500;

// Why a sign-in was turned away. The page maps the code to fixed text; nothing
// from the request is reflected back.
export type SignInRefusal = "denied" | "expired" | "config" | "error" | "unverified" | "group" | "stepup";

export interface SignInMeta {
  ip?: string;
  ua?: string;
}

export interface AdmitResult {
  ok: boolean;
}

// What a page contributes to the shared sign-in.
export interface SignInPort {
  app: AuthApp;
  basePath: string;
  cookieName: string;
  cookieMaxAgeSeconds: number;
  enabled(): boolean;
  // Does this person's group list let them into the page?
  admits(identity: OidcIdentity): boolean;
  // A new session; returns the raw cookie token.
  createSession(identity: OidcIdentity, refreshToken: string | null, meta: SignInMeta): Promise<string>;
  // A confirmation for the session behind `cookie`: true when it was recorded.
  confirmSession?(cookie: string, identity: OidcIdentity): Promise<boolean>;
  auditRefusal?(event: { reason: string; email: string | null; sub: string | null; ip?: string }): void;
}

export type SignInRedirect = { status: 302; location: string; setCookies: string[] } | { status: 404 };

interface Pending {
  app: AuthApp;
  nonce: string;
  verifier: string;
  flowHash: string;
  at: number;
  stepUp: boolean;
  to: string;
}

export interface SignInSettings {
  resolvedPublicBaseUrl(): string | null;
}

export class WebSignIn {
  private ports = new Map<AuthApp, SignInPort>();
  private pending = new Map<string, Pending>();

  constructor(
    private settings: SignInSettings,
    private oidc: OidcClient,
    private now: () => number = Date.now
  ) {}

  register(port: SignInPort): void {
    this.ports.set(port.app, port);
  }

  ready(): boolean {
    return this.oidc.configured() && this.publicBase() !== null;
  }

  callbackUrl(): string | null {
    const base = this.publicBase();
    return base ? `${base}${CALLBACK_PATH}` : null;
  }

  // ---- GET /auth/start?app=support&to=/support/customers&confirm=1 ----

  async start(query: { app?: unknown; to?: unknown; confirm?: unknown }): Promise<SignInRedirect> {
    const port = typeof query.app === "string" ? this.ports.get(query.app as AuthApp) : undefined;
    if (!port || !port.enabled()) return { status: 404 };
    const base = this.publicBase();
    if (!this.oidc.configured() || !base) return this.toPage(port, "config");
    const stepUp = query.confirm === "1" && !!port.confirmSession;
    const state = randomBytes(24).toString("base64url");
    const nonce = randomBytes(24).toString("base64url");
    const flow = randomBytes(24).toString("base64url");
    const { verifier, challenge } = pkcePair();
    this.prune();
    this.pending.set(state, {
      app: port.app,
      nonce,
      verifier,
      flowHash: sha256(flow),
      at: this.now(),
      stepUp,
      to: safeReturn(query.to, port.basePath),
    });
    let location: string;
    try {
      location = await this.oidc.authorizeUrl({
        state,
        nonce,
        challenge,
        redirectUri: `${base}${CALLBACK_PATH}`,
        ...(stepUp ? { maxAgeSeconds: Math.floor(STEP_UP_WINDOW_MS / 1000) - 30 } : {}),
      });
    } catch (e) {
      this.pending.delete(state);
      authLog.warn("sign-in start failed", { "error.message": e instanceof Error ? e.message : String(e) });
      return this.toPage(port, "error");
    }
    return {
      status: 302,
      location,
      setCookies: [`${FLOW_COOKIE}=${flow}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${STATE_TTL_MS / 1000}`],
    };
  }

  // ---- GET /auth/callback ----

  async callback(
    query: { code?: unknown; state?: unknown; error?: unknown },
    cookies: Record<string, string>,
    meta: SignInMeta
  ): Promise<SignInRedirect> {
    const clear = `${FLOW_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
    const state = typeof query.state === "string" ? query.state : "";
    const pending = state ? this.pending.get(state) : undefined;
    if (state) this.pending.delete(state); // single use, whatever happens next
    const port = pending ? this.ports.get(pending.app) : undefined;
    const refuse = (reason: SignInRefusal, audit?: { reason: string; identity?: OidcIdentity }): SignInRedirect => {
      metricCount("web.signin", 1, { outcome: reason, app: pending?.app ?? "unknown" });
      if (audit && port?.auditRefusal) {
        port.auditRefusal({ reason: audit.reason, email: audit.identity?.email ?? null, sub: audit.identity?.sub ?? null, ip: meta.ip });
      }
      if (!port) return { status: 302, location: "/", setCookies: [clear] };
      const r = this.toPage(port, reason);
      return r.status === 302 ? { ...r, setCookies: [clear] } : r;
    };

    if (!pending || !port || this.now() - pending.at > STATE_TTL_MS || !cookies[FLOW_COOKIE] || !ctEqual(sha256(cookies[FLOW_COOKIE]), pending.flowHash)) {
      return refuse("expired", { reason: "The sign-in link was expired, already used, or opened in another browser." });
    }
    if (!port.enabled()) return { status: 404 };
    if (typeof query.error === "string" && query.error) return refuse("denied");
    const code = typeof query.code === "string" ? query.code : "";
    if (!code || code.length > 2048 || !/^[A-Za-z0-9._~+/=-]+$/.test(code)) {
      return refuse("error", { reason: "The provider returned no usable authorization code." });
    }
    const base = this.publicBase();
    if (!this.oidc.configured() || !base) return refuse("config");

    let tokens;
    try {
      tokens = await this.oidc.exchangeCode({ code, verifier: pending.verifier, redirectUri: `${base}${CALLBACK_PATH}`, nonce: pending.nonce });
    } catch (e) {
      authLog.warn("sign-in exchange failed", { "error.message": e instanceof Error ? e.message : String(e) });
      const detail = e instanceof OidcError ? e.reason : "error";
      return refuse("error", { reason: `The provider did not confirm the sign-in (${detail}).` });
    }
    const identity = tokens.identity;
    if (!identity.email || !identity.emailVerified) {
      return refuse("unverified", { reason: "The account's email address is missing or not verified.", identity });
    }
    if (!port.admits(identity)) {
      return refuse("group", { reason: "The account is not in the group this page needs.", identity });
    }

    if (pending.stepUp) {
      const fresh = identity.authTimeClaim === true && this.now() - identity.authTime * 1000 < STEP_UP_WINDOW_MS;
      const cookie = cookies[port.cookieName] ?? "";
      if (!fresh || !cookie || !(await port.confirmSession!(cookie, identity))) {
        return refuse("stepup", { reason: "The confirmation did not match the signed-in session.", identity });
      }
      metricCount("web.signin", 1, { outcome: "confirmed", app: port.app });
      return { status: 302, location: pending.to, setCookies: [clear] };
    }

    const token = await port.createSession(identity, tokens.refreshToken ? encryptSecret(tokens.refreshToken) : null, meta);
    metricCount("web.signin", 1, { outcome: "ok", app: port.app });
    authLog.info("web sign-in", { "auth.app": port.app, "auth.sub": identity.sub });
    return {
      status: 302,
      location: pending.to,
      setCookies: [clear, `${port.cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${port.cookieMaxAgeSeconds}`],
    };
  }

  // ---- internals ----

  private toPage(port: SignInPort, reason: SignInRefusal): SignInRedirect {
    return { status: 302, location: `${port.basePath}?e=${reason}`, setCookies: [] };
  }

  private publicBase(): string | null {
    return httpsBase(this.settings.resolvedPublicBaseUrl());
  }

  private prune(): void {
    const cutoff = this.now() - STATE_TTL_MS;
    for (const [state, p] of this.pending) if (p.at < cutoff) this.pending.delete(state);
    while (this.pending.size >= MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
  }
}

// ---- shared per-request re-check ----

export type Recheck =
  | { kind: "ok"; identity: OidcIdentity; refreshToken: string | null }
  | { kind: "ended" }
  | { kind: "unavailable" };

export interface RecheckOptions {
  // The session's id hash. Re-checks of one session share one provider call:
  // refresh tokens rotate, so a second parallel use would be refused and end
  // a session that is fine.
  key?: string;
  // The refresh token the session row holds now (stored form; null when the
  // row is gone). Read after a refusal: a parallel request in another process
  // may have stored the rotated token meanwhile.
  reread?: () => Promise<string | null>;
}

const inFlight = new Map<string, Promise<Recheck>>();

// Asks the provider about a signed-in person with the refresh token their
// session holds (stored encrypted).
export function recheckWithProvider(oidc: OidcClient, storedRefresh: string | null, sub: string, opts: RecheckOptions = {}): Promise<Recheck> {
  const { key } = opts;
  if (!key) return recheckOnce(oidc, storedRefresh, sub, opts);
  const running = inFlight.get(key);
  if (running) return running;
  const p = recheckOnce(oidc, storedRefresh, sub, opts).finally(() => {
    if (inFlight.get(key) === p) inFlight.delete(key);
  });
  inFlight.set(key, p);
  return p;
}

async function recheckOnce(oidc: OidcClient, storedRefresh: string | null, sub: string, opts: RecheckOptions): Promise<Recheck> {
  let used = storedRefresh;
  for (let attempt = 0; attempt < 2; attempt++) {
    const refresh = used ? decryptSecret(used) : null;
    if (!refresh) return { kind: "ended" };
    const r = await oidc.refresh(refresh, sub);
    if (r.ok) return { kind: "ok", identity: r.identity, refreshToken: r.refreshToken ? encryptSecret(r.refreshToken) : null };
    if (r.reason !== "denied") return { kind: "unavailable" };
    const current = attempt === 0 && opts.reread ? await opts.reread().catch(() => null) : null;
    if (!current || current === used) return { kind: "ended" };
    used = current;
  }
  return { kind: "ended" };
}

// Only a path inside the page's own prefix: no scheme, no host, no backslash.
export function safeReturn(raw: unknown, basePath: string): string {
  if (typeof raw !== "string" || raw.length > 500) return basePath;
  if (!/^\/[A-Za-z0-9/_\-.?=&%#:~+,@]*$/.test(raw) || raw.includes("//") || raw.includes("..")) return basePath;
  if (raw !== basePath && !raw.startsWith(`${basePath}/`) && !raw.startsWith(`${basePath}?`) && !raw.startsWith(`${basePath}#`)) return basePath;
  return raw;
}

// The public origin when it is https (localhost allowed for development).
export function httpsBase(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    if (u.protocol !== "https:" && !local) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function ctEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}
