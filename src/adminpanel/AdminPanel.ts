import type { AreaKey, AreaMenus } from "../auth/oidc/areas";
import { randomBytes } from "node:crypto";
import { SettingsStore } from "../config/SettingsStore";
import { GuildSnapshotProvider } from "./guildSnapshot";
import { renderAdminShell } from "./adminPanelHtml";
import { AdminActor, AdminHubContext, HubModule } from "./sections/types";
import { ActionResult, HubView, SaveResult } from "./renderer/contract";
import { PanelRequestMeta } from "../server/panelMount";
import { log } from "../util/logger";

const panelLog = log.child("adminpanel");

const RATE_LIMIT_PER_MIN = 120;
const RATE_WINDOW_MS = 60_000;

export type AdminAuditFn = (actor: AdminActor, change: string) => Promise<void>;

// The billing dashboard's session verifier, as much of it as this panel needs.
export interface SharedPanelAuth {
  authenticate(cookie: string): Promise<{ actor: { id: string; name: string; isAdmin: boolean; areas?: AreaKey[] }; stepUpFresh?: () => boolean } | null>;
}

interface AdminSession {
  id: string;
  name: string;
  areas: AreaKey[];
  stepUpFresh: () => boolean;
}

// The server half of the web /config: it lives inside the /panel surface and
// reads the dashboard's session, so one sign-in covers both. Only people in the
// admin group get in. Everything the page renders is decided here; the client
// is a dumb form renderer.
export class AdminPanel {
  private rate = new Map<string, number[]>();
  private modules = new Map<string, HubModule>();
  private shared: SharedPanelAuth | null = null;

  constructor(
    private settingsStore: SettingsStore,
    private guild: GuildSnapshotProvider,
    modules: HubModule[],
    // The one Discord server whose roles and channels the pickers list.
    private guildId: () => string,
    private audit?: AdminAuditFn,
    private areaMenus?: AreaMenus
  ) {
    for (const m of modules) this.modules.set(m.hub, m);
  }

  bindSharedAuth(auth: SharedPanelAuth): void {
    this.shared = auth;
  }

  private async session(cookie: string): Promise<AdminSession | null> {
    if (!this.shared || !cookie) return null;
    const auth = await this.shared.authenticate(cookie).catch(() => null);
    return auth && auth.actor.isAdmin
      ? { id: auth.actor.id, name: auth.actor.name, areas: auth.actor.areas ?? [], stepUpFresh: () => auth.stepUpFresh?.() === true }
      : null;
  }

  // GET /panel/config: the shell for a signed-in admin; without one, a pointer
  // back to the dashboard's sign-in.
  async page(
    _token: string,
    cookie = "",
    meta?: PanelRequestMeta
  ): Promise<{ html: string; nonce: string } | { status: number; message: string }> {
    if (!(await this.session(cookie))) {
      return { status: 401, message: "Your session has ended. Open /panel to sign in again, then choose Configuration." };
    }
    const nonce = randomBytes(16).toString("base64");
    return { html: renderAdminShell({ nonce, apiBase: meta?.basePath ?? "/panel/config", backHref: "/panel" }), nonce };
  }

  // POST /panel/config/api/:endpoint, cookie-authenticated (panelMount
  // already enforced the CSRF belts).
  async api(endpoint: string, sessionId: string, body: unknown): Promise<{ status: number; json: object }> {
    const session = await this.session(sessionId);
    if (!session) return { status: 200, json: { state: "expired", error: "expired" } };
    if (!this.allow(`api:${session.id}`)) return { status: 429, json: { error: "rate limited" } };
    const request = (body ?? {}) as Record<string, unknown>;
    if (typeof request !== "object" || Array.isArray(request)) return { status: 400, json: { error: "bad request" } };

    try {
      if (endpoint === "activation-status") {
        return { status: 200, json: { state: "active", adminName: session.name, group: "config", defaultHub: this.defaultHub("config"), areas: (await this.areaMenus?.forSession(session.areas, "config")) ?? null } };
      }

      switch (endpoint) {
        case "view": {
          const view = await this.buildView(session, this.str(request.hub), this.str(request.tab), this.str(request.scope), this.str(request.cursor).slice(0, 80));
          if (!view) return { status: 404, json: { error: "unknown hub" } };
          return { status: 200, json: view };
        }
        case "save": {
          const module = this.modules.get(this.str(request.hub));
          if (!module) return { status: 404, json: { ok: false, error: "unknown hub" } };
          const ctx = this.ctxFor(session);
          const result: SaveResult = await module.save(ctx, {
            section: this.str(request.section),
            field: request.field != null ? this.str(request.field) : undefined,
            value: request.value,
            fields: this.obj(request.fields),
            scope: request.scope != null ? this.str(request.scope) : undefined,
          });
          return { status: 200, json: result };
        }
        case "action": {
          const module = this.modules.get(this.str(request.hub));
          if (!module || !module.action) return { status: 404, json: { ok: false, error: "unknown action" } };
          const ctx = this.ctxFor(session);
          const result: ActionResult = await module.action(ctx, {
            key: this.str(request.key),
            params: this.obj(request.params),
            confirmWord: request.confirmWord != null ? this.str(request.confirmWord) : undefined,
            scope: request.scope != null ? this.str(request.scope) : undefined,
          });
          return { status: 200, json: result };
        }
        default:
          return { status: 404, json: { error: "unknown endpoint" } };
      }
    } catch (e) {
      // Raw errors stay in the logs; only a generic message reaches the client.
      panelLog.warn("admin panel api error", {
        "adminpanel.endpoint": endpoint,
        "error.message": e instanceof Error ? e.message : String(e),
      });
      return { status: 200, json: { ok: false, error: "Internal error. Check the bot logs." } };
    }
  }

  private async buildView(
    session: AdminSession,
    hub: string,
    tab?: string,
    scope?: string,
    cursor?: string
  ): Promise<HubView | null> {
    const module = this.modules.get(hub) ?? this.modules.get(this.defaultHub("config") ?? "");
    if (!module) return null;
    const ctx = this.ctxFor(session);
    const sections = await module.buildSections(ctx, { tab, scope, ...(cursor ? { cursor } : {}) });
    const scopeSel = module.buildScope ? await module.buildScope(ctx, { tab, scope }) : undefined;
    const tabs = [...this.modules.values()]
      .filter((m) => m.group === module.group)
      .map((m) => ({ key: m.hub, label: m.title }));
    return { hub: module.hub, title: module.title, group: module.group, tabs, activeTab: module.hub, scope: scopeSel, sections };
  }

  private defaultHub(group: string): string | undefined {
    for (const m of this.modules.values()) if (m.group === group) return m.hub;
    return undefined;
  }

  private ctxFor(session: AdminSession): AdminHubContext {
    const actor: AdminActor = { id: session.id, name: session.name, guildId: this.guildId() };
    return {
      settings: this.settingsStore,
      guild: this.guild,
      actor,
      stepUpFresh: session.stepUpFresh,
      audit: async (change: string) => {
        try {
          if (this.audit) await this.audit(actor, change);
          else panelLog.info("admin panel change", { "adminpanel.actor": actor.name, "adminpanel.change": change });
        } catch (e) {
          panelLog.warn("admin panel audit failed", { "error.message": e instanceof Error ? e.message : String(e) });
        }
      },
    };
  }

  private allow(key: string): boolean {
    const now = Date.now();
    const hits = (this.rate.get(key) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    if (hits.length >= RATE_LIMIT_PER_MIN) {
      this.rate.set(key, hits);
      return false;
    }
    hits.push(now);
    this.rate.set(key, hits);
    return true;
  }

  private str(v: unknown): string {
    return typeof v === "string" ? v : "";
  }
  private obj(v: unknown): Record<string, unknown> | undefined {
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  }
}
