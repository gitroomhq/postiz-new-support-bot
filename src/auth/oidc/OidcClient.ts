import { createHash, randomBytes } from "node:crypto";
import { log } from "../../util/logger";
import { JwtError, peekKeyId, verifyIdToken, type Claims, type Jwk } from "./jwt";

const oidcLog = log.child("oidc");

// The bot's OpenID Connect client for the identity provider that signs the web
// pages in: authorization code with PKCE, a confidential client, the ID token
// verified (issuer, audience, signature from the JWKS, nonce, expiry) before
// anything in it is believed. Nothing here touches a session: callers get an
// identity back and decide what it may do.

export const OIDC_SCOPE = "openid email profile";

export interface OidcSettings {
  authentikIssuer(): string | null;
  authentikClientId(): string | null;
  authentikClientSecret(): string | null;
}

export interface OidcIdentity {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  groups: string[];
  // Seconds since the epoch when the person last proved who they are to the
  // provider (the auth_time claim, else the token's issue time).
  authTime: number;
  // True when the provider stated auth_time itself (the issue time is no proof of a fresh login).
  authTimeClaim?: boolean;
}

export interface OidcTokens {
  identity: OidcIdentity;
  refreshToken: string | null;
}

export type OidcRefreshResult =
  | { ok: true; identity: OidcIdentity; refreshToken: string | null }
  // The provider answered and refused: the session must end.
  | { ok: false; reason: "denied" }
  // The provider could not be asked: the caller decides how long to carry on.
  | { ok: false; reason: "unavailable" };

export type OidcFetch = (url: string, init: RequestInit) => Promise<Response>;

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
}

const HTTP_TIMEOUT_MS = 10_000;
const DISCOVERY_TTL_MS = 60 * 60_000;
const JWKS_TTL_MS = 10 * 60_000;
const JWKS_MIN_REFETCH_MS = 60_000;

export class OidcError extends Error {
  constructor(
    readonly reason: "not_configured" | "discovery" | "token" | "id_token" | "identity",
    detail?: string
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "OidcError";
  }
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function trimSlash(s: string): string {
  return s.replace(/\/+$/, "");
}

export class OidcClient {
  private discovery: { value: Discovery; at: number; issuer: string } | null = null;
  private jwks: { keys: Jwk[]; at: number; uri: string; lastFetchAt: number } | null = null;

  constructor(
    private settings: OidcSettings,
    private fetchFn: OidcFetch = (url, init) => fetch(url, init),
    private now: () => number = Date.now
  ) {}

  configured(): boolean {
    return !!(this.settings.authentikIssuer() && this.settings.authentikClientId() && this.settings.authentikClientSecret());
  }

  async authorizeUrl(input: { state: string; nonce: string; challenge: string; redirectUri: string; maxAgeSeconds?: number }): Promise<string> {
    const clientId = this.settings.authentikClientId();
    if (!clientId) throw new OidcError("not_configured");
    const d = await this.getDiscovery();
    const url = new URL(d.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", input.redirectUri);
    url.searchParams.set("scope", OIDC_SCOPE);
    url.searchParams.set("state", input.state);
    url.searchParams.set("nonce", input.nonce);
    url.searchParams.set("code_challenge", input.challenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (input.maxAgeSeconds !== undefined) url.searchParams.set("max_age", String(input.maxAgeSeconds));
    return url.toString();
  }

  async exchangeCode(input: { code: string; verifier: string; redirectUri: string; nonce: string }): Promise<OidcTokens> {
    const d = await this.getDiscovery();
    const body = await this.tokenRequest(d, {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.verifier,
    });
    if (!body.ok) throw new OidcError("token", body.reason);
    const idToken = typeof body.json.id_token === "string" ? body.json.id_token : "";
    if (!idToken) throw new OidcError("id_token", "no id_token in the token response");
    const claims = await this.verify(idToken, input.nonce);
    return { identity: identityFrom(claims), refreshToken: typeof body.json.refresh_token === "string" ? body.json.refresh_token : null };
  }

  // Asks the provider again about a signed-in person: a changed group list
  // arrives in the new ID token, a removed person or revoked grant arrives as
  // a refusal.
  async refresh(refreshToken: string, expectedSub: string): Promise<OidcRefreshResult> {
    let d: Discovery;
    try {
      d = await this.getDiscovery();
    } catch (e) {
      oidcLog.warn("oidc discovery failed on refresh", { "error.message": e instanceof Error ? e.message : String(e) });
      return { ok: false, reason: "unavailable" };
    }
    const res = await this.tokenRequest(d, { grant_type: "refresh_token", refresh_token: refreshToken });
    if (!res.ok) return { ok: false, reason: res.reason };
    const idToken = typeof res.json.id_token === "string" ? res.json.id_token : "";
    const next = typeof res.json.refresh_token === "string" ? res.json.refresh_token : refreshToken;
    try {
      if (idToken) {
        const identity = identityFrom(await this.verify(idToken, undefined));
        if (identity.sub !== expectedSub) return { ok: false, reason: "denied" };
        return { ok: true, identity, refreshToken: next };
      }
      const access = typeof res.json.access_token === "string" ? res.json.access_token : "";
      if (!access || !d.userinfo_endpoint) return { ok: false, reason: "denied" };
      const info = await this.fetchFn(d.userinfo_endpoint, {
        method: "GET",
        headers: { Authorization: `Bearer ${access}`, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (info.status === 401 || info.status === 403) return { ok: false, reason: "denied" };
      if (!info.ok) return { ok: false, reason: "unavailable" };
      const claims = (await info.json().catch(() => null)) as Claims | null;
      if (!claims || claims.sub !== expectedSub) return { ok: false, reason: "denied" };
      return { ok: true, identity: identityFrom(claims), refreshToken: next };
    } catch (e) {
      if (e instanceof JwtError || e instanceof OidcError) {
        oidcLog.warn("oidc refresh response refused", { "error.message": e.message });
        return { ok: false, reason: e instanceof OidcError && e.reason === "discovery" ? "unavailable" : "denied" };
      }
      return { ok: false, reason: "unavailable" };
    }
  }

  // ---- internals ----

  private async tokenRequest(
    d: Discovery,
    form: Record<string, string>
  ): Promise<{ ok: true; json: Record<string, unknown> } | { ok: false; reason: "denied" | "unavailable" }> {
    const clientId = this.settings.authentikClientId();
    const clientSecret = this.settings.authentikClientSecret();
    if (!clientId || !clientSecret) throw new OidcError("not_configured");
    let res: Response;
    try {
      res = await this.fetchFn(d.token_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({ ...form, client_id: clientId, client_secret: clientSecret }).toString(),
        redirect: "error",
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, reason: "unavailable" };
    }
    if (res.status >= 500 || res.status === 429) return { ok: false, reason: "unavailable" };
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (!res.ok || !json) return { ok: false, reason: "denied" };
    return { ok: true, json };
  }

  private async verify(idToken: string, nonce: string | undefined): Promise<Claims> {
    const d = await this.getDiscovery();
    const clientId = this.settings.authentikClientId();
    if (!clientId) throw new OidcError("not_configured");
    const checks = { issuer: d.issuer, audience: clientId, nonce, now: this.now() };
    const kid = peekKeyId(idToken);
    let keys = await this.getKeys(d, false);
    if (kid && !keys.some((k) => k.kid === kid)) keys = await this.getKeys(d, true);
    try {
      return verifyIdToken(idToken, keys, checks);
    } catch (e) {
      if (e instanceof JwtError) throw new OidcError("id_token", e.reason);
      throw e;
    }
  }

  private async getKeys(d: Discovery, force: boolean): Promise<Jwk[]> {
    const now = this.now();
    const c = this.jwks;
    if (c && c.uri === d.jwks_uri && !force && now - c.at < JWKS_TTL_MS) return c.keys;
    if (c && c.uri === d.jwks_uri && force && now - c.lastFetchAt < JWKS_MIN_REFETCH_MS) return c.keys;
    const res = await this.fetchFn(d.jwks_uri, { method: "GET", headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    if (!res.ok) throw new OidcError("discovery", `jwks ${res.status}`);
    const json = (await res.json().catch(() => null)) as { keys?: unknown } | null;
    const keys = Array.isArray(json?.keys) ? (json!.keys as Jwk[]).filter((k) => k && typeof k === "object") : [];
    this.jwks = { keys, at: now, uri: d.jwks_uri, lastFetchAt: now };
    return keys;
  }

  private async getDiscovery(): Promise<Discovery> {
    const issuer = this.settings.authentikIssuer();
    if (!issuer) throw new OidcError("not_configured");
    const now = this.now();
    if (this.discovery && this.discovery.issuer === issuer && now - this.discovery.at < DISCOVERY_TTL_MS) return this.discovery.value;
    let base: URL;
    try {
      base = new URL(issuer);
    } catch {
      throw new OidcError("discovery", "the issuer is not a URL");
    }
    if (base.protocol !== "https:") throw new OidcError("discovery", "the issuer must be https");
    const res = await this.fetchFn(`${trimSlash(issuer)}/.well-known/openid-configuration`, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    }).catch((e) => {
      throw new OidcError("discovery", e instanceof Error ? e.message : String(e));
    });
    if (!res.ok) throw new OidcError("discovery", `status ${res.status}`);
    const doc = (await res.json().catch(() => null)) as Partial<Discovery> | null;
    if (!doc || typeof doc.issuer !== "string" || trimSlash(doc.issuer) !== trimSlash(issuer)) throw new OidcError("discovery", "the issuer in the document differs from the configured one");
    for (const key of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
      const v = doc[key];
      if (typeof v !== "string" || !sameHttpsHost(v, base)) throw new OidcError("discovery", `${key} is not on the issuer's host`);
    }
    if (doc.userinfo_endpoint !== undefined && (typeof doc.userinfo_endpoint !== "string" || !sameHttpsHost(doc.userinfo_endpoint, base))) {
      throw new OidcError("discovery", "userinfo_endpoint is not on the issuer's host");
    }
    const value = doc as Discovery;
    this.discovery = { value, at: now, issuer };
    return value;
  }
}

function sameHttpsHost(raw: string, base: URL): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.host === base.host;
  } catch {
    return false;
  }
}

export function identityFrom(claims: Claims): OidcIdentity {
  const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
  const groups = Array.isArray(claims.groups) ? claims.groups.filter((g): g is string => typeof g === "string").slice(0, 200) : [];
  const authTime = typeof claims.auth_time === "number" ? claims.auth_time : typeof claims.iat === "number" ? claims.iat : 0;
  return {
    sub: String(claims.sub),
    email: str(claims.email, 200),
    emailVerified: claims.email_verified === true,
    name: str(claims.name, 200) ?? str(claims.preferred_username, 200),
    groups,
    authTime,
    authTimeClaim: typeof claims.auth_time === "number",
  };
}
