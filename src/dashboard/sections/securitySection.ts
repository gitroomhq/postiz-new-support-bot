import { DashboardDbSessions } from "../auth/DashboardDbSessions";
import { DashboardAudit } from "../auth/DashboardAudit";
import { ActionResult, Block, Cell } from "../renderer/contract";
import { DashboardCtx, DashboardSectionModule, SectionPage, str } from "./types";

// Security page (#/security): the person's own sessions and the recent
// activity feed. Everything here is OWNER-SCOPED (the acting person's rows
// only) and reduce-only where it touches global state: the web can sign
// everyone out (epoch bump) but can never enable or restore anything (those
// levers live in /config → Sign-in).

export function makeSecuritySection(deps: { sessions: DashboardDbSessions; audit: DashboardAudit }): DashboardSectionModule {
  return {
    nav: [{ key: "security", label: "Security", page: "security", group: "Operate" }],

    ownsPage(page: string): boolean {
      return page === "security";
    },

    async buildPage(ctx: DashboardCtx): Promise<SectionPage | null> {
      return securityPage(ctx);
    },

    async action(ctx: DashboardCtx, req): Promise<ActionResult> {
      const p = req.params ?? {};
      switch (req.key) {
        case "section:security.revoke_session": {
          const idHash = str(p.idHash, 80);
          const ok = await deps.sessions.revokeByIdHash(ctx.actor.id, idHash);
          if (!ok) return { ok: false, error: "Session not found." };
          await recordAudit(deps.audit, ctx, "session.revoked", "Session revoked from the Security page");
          return { ok: true, text: "Session revoked." };
        }
        case "section:security.signout_everywhere": {
          // Reduce-only global lever: ends every dashboard session (incl.
          // this one) by bumping the epoch. Re-entry = fresh sign-in.
          const epoch = await ctx.settings.bumpDashboardEpoch();
          await recordAudit(deps.audit, ctx, "session.signout_everywhere", `Epoch bumped to ${epoch}`);
          return { ok: true, text: "Signed out everywhere. Sign in again." };
        }
        default:
          return { ok: false, error: "Unknown action." };
      }
    },
  };

  async function securityPage(ctx: DashboardCtx): Promise<SectionPage> {
    const [sessions, events] = await Promise.all([
      deps.sessions.listForUser(ctx.actor.id, ctx.settings.dashboardEpoch()),
      deps.audit.recent(15, ctx.actor.id),
    ]);
    const blocks: Block[] = [];
    const rail: Block[] = [];

    blocks.push({ type: "header", title: "Security", badges: [{ kind: "ok", text: `signed in as ${ctx.actor.role}` }] });

    rail.push({
      type: "kv",
      title: "Emergency levers",
      rows: [
        { label: "Sign out everywhere", cell: { t: "text", v: "Ends every dashboard session, including this one." } },
        { label: "Lockdown", cell: { t: "text", v: "Disabling the dashboard lives in /config → Sign-in. The web can only reduce its own access." } },
      ],
      actions: [
        {
          key: "section:security.signout_everywhere",
          label: "Sign out everywhere",
          style: "danger",
          dangerous: true,
          summary: "Bumps the dashboard epoch: every session dies. You sign in again afterwards.",
        },
      ],
    });

    blocks.push({
      type: "table",
      key: "sessions",
      title: "Sessions",
      columns: [
        { key: "device", label: "Device" },
        { key: "role", label: "Role" },
        { key: "ip", label: "IP (first → last)" },
        { key: "seen", label: "Last seen" },
      ],
      rows: sessions.map((s) => {
        const current = s.idHash === ctx.security.sessionIdHash;
        return {
          id: s.idHash,
          cells: [
            { t: "text", v: shortUa(s.uaFirst), sub: current ? "this session" : undefined },
            { t: "badge", b: { kind: "info", text: s.role || "admin" } },
            { t: "text", v: `${s.ipFirst ?? "?"}${s.ipLast && s.ipLast !== s.ipFirst ? ` → ${s.ipLast}` : ""}` },
            isoDate(s.lastSeenAt),
          ] as Cell[],
          actions: current
            ? []
            : [{ key: "section:security.revoke_session", label: "Revoke", style: "danger" as const, params: { idHash: s.idHash } }],
        };
      }),
      empty: "No live sessions.",
      notice: "Sessions: 7 days idle / 30 days maximum, and they end within minutes of leaving the group. Revoking a session signs that device out immediately.",
    });

    blocks.push({
      type: "timeline",
      title: "Recent activity",
      items: events.map((e) => ({
        label: `${e.action} · ${e.summary}`,
        iso: e.at.toISOString(),
        text: e.ip ? `from ${e.ip}` : undefined,
        kind: e.outcome === "ok" ? ("info" as const) : ("error" as const),
      })),
    });

    return { title: "Security", crumbs: [{ label: "Security" }], blocks, rail };
  }
}

async function recordAudit(audit: DashboardAudit, ctx: DashboardCtx, action: string, summary: string): Promise<void> {
  await audit.record({
    actorId: ctx.actor.id,
    actorName: ctx.actor.name,
    kind: "auth",
    action,
    summary,
    outcome: "ok",
    sessionIdHash: ctx.security.sessionIdHash,
  });
  await ctx.audit(summary);
}

function isoDate(d: Date): Cell {
  const iso = d.toISOString();
  return { t: "date", v: iso.slice(0, 16).replace("T", " "), iso };
}

function shortUa(ua: string | null): string {
  if (!ua) return "unknown device";
  if (/iPhone|iPad/.test(ua)) return "iOS device";
  if (/Android/.test(ua)) return "Android device";
  if (/Macintosh/.test(ua)) return /Safari/.test(ua) && !/Chrome/.test(ua) ? "Mac · Safari" : "Mac";
  if (/Windows/.test(ua)) return "Windows";
  if (/Linux/.test(ua)) return "Linux";
  return ua.slice(0, 40);
}
