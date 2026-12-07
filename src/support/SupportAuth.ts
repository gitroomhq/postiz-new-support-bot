import { areasForGroups, packAreas, unpackAreas, type AreaKey } from "../auth/oidc/areas";
import type { AuthentikGroups } from "../config/SettingsStore";
import { log } from "../util/logger";
import type { OidcClient, OidcIdentity } from "../auth/oidc/OidcClient";
import { RECHECK_EVERY_MS, RECHECK_GRACE_MS, recheckWithProvider, type SignInMeta, type SignInPort } from "../auth/oidc/WebSignIn";
import { SUPPORT_ABSOLUTE_TTL_MS, type SupportSessions } from "./SupportSessions";

const authLog = log.child("support:auth");

// The support dashboard's sign-in is the shared web sign-in (authentik): the
// person's group at the provider opens the page. This class owns what is
// specific to /support: the session, and the re-check every few minutes that
// ends it when the group is gone.

export const SUPPORT_COOKIE = "__Host-support";
export const SUPPORT_BASE_PATH = "/support";

export interface SupportActor {
  id: string; // sign-in subject at the identity provider
  name: string; // the verified email
  areas: AreaKey[]; // the dashboard areas their groups open
  sessionIdHash: string;
}

export interface SupportAuthSettings {
  supportDashEnabled(): boolean;
  supportDashEpoch(): number;
  authentikGroups(): AuthentikGroups;
}

export class SupportAuth implements SignInPort {
  readonly app = "support" as const;
  readonly basePath = SUPPORT_BASE_PATH;
  readonly cookieName = SUPPORT_COOKIE;
  readonly cookieMaxAgeSeconds = Math.floor(SUPPORT_ABSOLUTE_TTL_MS / 1000);

  constructor(
    private settings: SupportAuthSettings,
    private sessions: SupportSessions,
    private oidc: OidcClient,
    private now: () => number = Date.now
  ) {}

  enabled(): boolean {
    return this.settings.supportDashEnabled();
  }

  admits(identity: OidcIdentity): boolean {
    return identity.groups.includes(this.settings.authentikGroups().support);
  }

  async createSession(identity: OidcIdentity, refreshToken: string | null, meta: SignInMeta): Promise<string> {
    return this.sessions.create({
      subject: identity.sub,
      name: identity.email ?? identity.sub,
      email: identity.email ?? "",
      areas: packAreas(areasForGroups(identity.groups, this.settings.authentikGroups())),
      refreshToken,
      epoch: this.settings.supportDashEpoch(),
      ip: meta.ip,
      ua: meta.ua,
    });
  }

  // ---- per request ----

  // The signed-in person, asked about at the provider every few minutes: a
  // person who left the group loses the session (while the provider is
  // unreachable a session keeps working for 30 minutes).
  async authenticate(cookie: string, meta?: { ip?: string }): Promise<SupportActor | null> {
    if (!cookie || !this.settings.supportDashEnabled()) return null;
    const session = await this.sessions.get(cookie, this.settings.supportDashEpoch(), meta);
    if (!session) return null;
    if (!session.refreshToken) {
      await this.sessions.delete(session.idHash);
      return null;
    }
    const age = this.now() - session.lastVerifiedAt.getTime();
    let name = session.email || session.name;
    let areas = unpackAreas(session.areas);
    if (age > RECHECK_EVERY_MS) {
      const check = await recheckWithProvider(this.oidc, session.refreshToken, session.subject, {
        key: session.idHash,
        reread: async () => (await this.sessions.get(cookie, this.settings.supportDashEpoch()))?.refreshToken ?? null,
      });
      if (check.kind === "unavailable") {
        if (age > RECHECK_GRACE_MS) return null;
        return { id: session.subject, name, areas, sessionIdHash: session.idHash };
      }
      if (check.kind === "ended" || !this.admits(check.identity)) {
        await this.sessions.deleteForUser(session.subject);
        authLog.info("support sessions ended: no longer allowed", { "auth.sub": session.subject });
        return null;
      }
      name = check.identity.email ?? name;
      areas = areasForGroups(check.identity.groups, this.settings.authentikGroups());
      await this.sessions.markVerified(session.idHash, { name, email: check.identity.email ?? "", areas: packAreas(areas), refreshToken: check.refreshToken });
    }
    return { id: session.subject, name, areas, sessionIdHash: session.idHash };
  }

  async logout(actor: SupportActor): Promise<void> {
    await this.sessions.delete(actor.sessionIdHash);
  }
}
