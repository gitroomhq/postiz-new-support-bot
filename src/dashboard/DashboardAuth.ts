import { areasForGroups, packAreas, unpackAreas, type AreaKey } from "../auth/oidc/areas";
import { SettingsStore, DashboardAdminRole } from "../config/SettingsStore";
import type { OidcClient, OidcIdentity } from "../auth/oidc/OidcClient";
import { RECHECK_EVERY_MS, RECHECK_GRACE_MS, STEP_UP_WINDOW_MS, recheckWithProvider, type SignInMeta, type SignInPort } from "../auth/oidc/WebSignIn";
import { DashboardDbSessions, ABSOLUTE_TTL_MS } from "./auth/DashboardDbSessions";
import { DashboardAudit } from "./auth/DashboardAudit";
import { log } from "../util/logger";

const authLog = log.child("dashboard:auth");

// The auth seam between transport (Dashboard.ts) and the concrete auth model.
// Section modules only ever see a DashboardActor.

export interface DashboardActor {
  id: string; // sign-in subject at the identity provider
  name: string; // the verified email
  role: DashboardAdminRole;
  isAdmin: boolean; // role === "admin", re-resolved from the person's groups at each check
  areas: AreaKey[]; // the dashboard areas their groups open
}

export interface DashboardAuthResult {
  actor: DashboardActor;
  sessionIdHash: string;
  authMethod: "authentik";
  // Did the person sign in at the provider within the window? Sensitive
  // actions ask for a fresh confirmation when not.
  stepUpFresh(windowMs?: number): boolean;
  // End this session (the topbar "End session" button).
  logout(): Promise<void>;
}

export interface DashboardAuthProvider {
  // POST /panel/api/*: cookie → subject; null = 401/expired.
  authenticate(cookie: string, meta?: { ip?: string }): Promise<DashboardAuthResult | null>;
}

export const DASHBOARD_COOKIE = "__Host-billing";
export const DASHBOARD_BASE_PATH = "/panel";

// The role a person's groups give: the admin group wins over the operator group.
export function dashboardRole(groups: readonly string[], names: { admin: string; operator: string }): DashboardAdminRole | null {
  if (groups.includes(names.admin)) return "admin";
  if (groups.includes(names.operator)) return "operator";
  return null;
}

export class DashboardAuth implements DashboardAuthProvider, SignInPort {
  readonly app = "panel" as const;
  readonly basePath = DASHBOARD_BASE_PATH;
  readonly cookieName = DASHBOARD_COOKIE;
  readonly cookieMaxAgeSeconds = Math.floor(ABSOLUTE_TTL_MS / 1000);

  constructor(
    private settings: SettingsStore,
    private sessions: DashboardDbSessions,
    private audit: DashboardAudit,
    private oidc: OidcClient,
    private now: () => number = Date.now
  ) {}

  enabled(): boolean {
    return this.settings.dashboardEnabled();
  }

  admits(identity: OidcIdentity): boolean {
    return dashboardRole(identity.groups, this.settings.authentikGroups()) !== null;
  }

  auditRefusal(event: { reason: string; email: string | null; sub: string | null; ip?: string }): void {
    void this.audit
      .record({
        actorId: event.sub ?? "unknown",
        actorName: event.email ?? "unknown",
        kind: "auth",
        action: "login.refused",
        summary: event.reason,
        outcome: "denied",
        ip: event.ip,
      })
      .catch(() => undefined);
  }

  async createSession(identity: OidcIdentity, refreshToken: string | null, meta: SignInMeta): Promise<string> {
    const role = dashboardRole(identity.groups, this.settings.authentikGroups()) ?? "operator";
    const token = await this.sessions.create({
      subject: identity.sub,
      name: identity.email ?? identity.sub,
      email: identity.email ?? "",
      areas: packAreas(areasForGroups(identity.groups, this.settings.authentikGroups())),
      role,
      refreshToken,
      authAt: new Date(identity.authTime * 1000),
      epoch: this.settings.dashboardEpoch(),
      ip: meta.ip,
      ua: meta.ua,
    });
    await this.audit
      .record({ actorId: identity.sub, actorName: identity.email ?? identity.sub, kind: "auth", action: "login.authentik", summary: `Signed in as ${role}`, outcome: "ok", ip: meta.ip })
      .catch(() => undefined);
    return token;
  }

  // A fresh sign-in at the provider for the session behind `cookie`.
  async confirmSession(cookie: string, identity: OidcIdentity): Promise<boolean> {
    const session = await this.sessions.get(cookie, this.settings.dashboardEpoch());
    if (!session || session.subject !== identity.sub) return false;
    await this.sessions.markConfirmed(session.idHash, new Date(identity.authTime * 1000));
    await this.audit
      .record({ actorId: identity.sub, actorName: identity.email ?? identity.sub, kind: "auth", action: "login.confirmed", summary: "Confirmed sign-in for a sensitive action", outcome: "ok" })
      .catch(() => undefined);
    return true;
  }

  // ---- per-request session auth ----

  async authenticate(cookie: string, meta?: { ip?: string }): Promise<DashboardAuthResult | null> {
    if (!cookie || !this.settings.dashboardEnabled()) return null;
    const session = await this.sessions.get(cookie, this.settings.dashboardEpoch(), meta);
    if (!session) return null;
    if (!session.refreshToken) {
      await this.sessions.delete(session.idHash);
      return null;
    }
    let role: DashboardAdminRole | null = session.role === "operator" ? "operator" : session.role === "admin" ? "admin" : null;
    let name = session.email || session.name;
    let areas = unpackAreas(session.areas);
    const age = this.now() - session.lastVerifiedAt.getTime();
    if (age > RECHECK_EVERY_MS || !role) {
      const check = await recheckWithProvider(this.oidc, session.refreshToken, session.subject, {
        key: session.idHash,
        reread: async () => (await this.sessions.get(cookie, this.settings.dashboardEpoch()))?.refreshToken ?? null,
      });
      if (check.kind === "unavailable" && role) {
        if (age > RECHECK_GRACE_MS) return null;
      } else if (check.kind !== "ok") {
        await this.sessions.delete(session.idHash);
        return null;
      } else {
        const fresh = dashboardRole(check.identity.groups, this.settings.authentikGroups());
        if (!fresh) {
          await this.sessions.deleteForUser(session.subject);
          authLog.info("dashboard sessions ended: no longer allowed", { "auth.sub": session.subject });
          return null;
        }
        role = fresh;
        name = check.identity.email ?? name;
        areas = areasForGroups(check.identity.groups, this.settings.authentikGroups());
        await this.sessions.markVerified(session.idHash, { name, email: check.identity.email ?? "", areas: packAreas(areas), role, refreshToken: check.refreshToken });
      }
    }
    if (!role) return null;
    const authAt = session.authAt;
    return {
      actor: { id: session.subject, name, role, isAdmin: role === "admin", areas },
      sessionIdHash: session.idHash,
      authMethod: "authentik",
      stepUpFresh: (windowMs = STEP_UP_WINDOW_MS) => authAt != null && this.now() - authAt.getTime() < windowMs,
      logout: async () => {
        await this.sessions.delete(session.idHash);
      },
    };
  }
}
