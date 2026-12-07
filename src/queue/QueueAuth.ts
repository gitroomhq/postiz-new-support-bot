import { areasForGroups, packAreas, unpackAreas, type AreaKey } from "../auth/oidc/areas";
import type { AuthentikGroups } from "../config/SettingsStore";
import { log } from "../util/logger";
import type { OidcClient, OidcIdentity } from "../auth/oidc/OidcClient";
import { RECHECK_EVERY_MS, RECHECK_GRACE_MS, recheckWithProvider, type SignInMeta, type SignInPort } from "../auth/oidc/WebSignIn";
import type { QueueSessions } from "./QueueSessions";
import { QUEUE_ABSOLUTE_TTL_MS } from "./QueueSessions";
import type { QueueTeammate } from "./QueueData";

const authLog = log.child("queue:auth");

// The Intercom Queue signs in through the shared web sign-in (authentik): the
// person's group at the provider opens the page. The queue's data is read with
// the bridge's own Intercom token, and "Mine", the randomizer and the resolve
// marks use the Intercom teammate whose verified email matches the person's.
// Somebody without such a teammate still sees every scope but Mine.

export const QUEUE_COOKIE = "__Host-queue";
export const QUEUE_BASE_PATH = "/queue";

export interface QueueActor {
  // The Intercom teammate id when the person's email matches a seated teammate,
  // else their sign-in subject (it matches no ticket's assignee).
  adminId: string;
  name: string;
  areas: AreaKey[]; // the dashboard areas their groups open
  sessionIdHash: string;
}

export interface QueueAuthSettings {
  queueEnabled(): boolean;
  queueEpoch(): number;
  authentikGroups(): AuthentikGroups;
}

export interface QueueDirectoryView {
  seatedTeammateByEmail(email: string): Promise<QueueTeammate | null>;
}

export interface QueueRefusalAudit {
  reason: string;
  teammate?: { id: string | null; name: string | null; email: string | null };
  ip?: string;
}

export class QueueAuth implements SignInPort {
  readonly app = "queue" as const;
  readonly basePath = QUEUE_BASE_PATH;
  readonly cookieName = QUEUE_COOKIE;
  readonly cookieMaxAgeSeconds = Math.floor(QUEUE_ABSOLUTE_TTL_MS / 1000);

  constructor(
    private settings: QueueAuthSettings,
    private directory: QueueDirectoryView,
    private sessions: QueueSessions,
    private audit: (event: QueueRefusalAudit) => void,
    private oidc: OidcClient,
    private now: () => number = Date.now
  ) {}

  enabled(): boolean {
    return this.settings.queueEnabled();
  }

  admits(identity: OidcIdentity): boolean {
    return identity.groups.includes(this.settings.authentikGroups().queue);
  }

  auditRefusal(event: { reason: string; email: string | null; sub: string | null; ip?: string }): void {
    this.audit({ reason: event.reason, teammate: { id: event.sub, name: null, email: event.email }, ip: event.ip });
  }

  async createSession(identity: OidcIdentity, refreshToken: string | null, meta: SignInMeta): Promise<string> {
    return this.sessions.create({
      adminId: identity.sub,
      adminName: identity.email ?? identity.sub,
      email: identity.email ?? "",
      areas: packAreas(areasForGroups(identity.groups, this.settings.authentikGroups())),
      refreshToken,
      epoch: this.settings.queueEpoch(),
      ip: meta.ip,
      ua: meta.ua,
    });
  }

  // ---- per request ----

  // The signed-in person, asked about at the provider every few minutes: a
  // person who left the group loses the session (while the provider is
  // unreachable a session keeps working for 30 minutes).
  async authenticate(cookie: string, meta?: { ip?: string }): Promise<QueueActor | null> {
    if (!cookie || !this.settings.queueEnabled()) return null;
    const session = await this.sessions.get(cookie, this.settings.queueEpoch(), meta);
    if (!session) return null;
    if (!session.refreshToken) {
      await this.sessions.delete(session.idHash);
      return null;
    }
    const age = this.now() - session.lastVerifiedAt.getTime();
    let name = session.email || session.adminName;
    let email = session.email;
    let areas = unpackAreas(session.areas);
    if (age > RECHECK_EVERY_MS) {
      const check = await recheckWithProvider(this.oidc, session.refreshToken, session.adminId, {
        key: session.idHash,
        reread: async () => (await this.sessions.get(cookie, this.settings.queueEpoch()))?.refreshToken ?? null,
      });
      if (check.kind === "unavailable") {
        if (age > RECHECK_GRACE_MS) return null;
      } else if (check.kind === "ended" || !this.admits(check.identity)) {
        await this.sessions.delete(session.idHash);
        authLog.info("queue session ended: no longer allowed", { "auth.sub": session.adminId });
        return null;
      } else {
        email = check.identity.email ?? email;
        name = email || name;
        areas = areasForGroups(check.identity.groups, this.settings.authentikGroups());
        await this.sessions.markVerified(session.idHash, { name, email, areas: packAreas(areas), refreshToken: check.refreshToken });
      }
    }
    return { adminId: await this.intercomId(email, session.adminId), name, areas, sessionIdHash: session.idHash };
  }

  async logout(actor: QueueActor): Promise<void> {
    await this.sessions.delete(actor.sessionIdHash);
  }

  private async intercomId(email: string, fallback: string): Promise<string> {
    if (!email) return fallback;
    try {
      return (await this.directory.seatedTeammateByEmail(email))?.id ?? fallback;
    } catch {
      return fallback;
    }
  }
}
