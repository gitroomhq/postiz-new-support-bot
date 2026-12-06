import type { SupportAction, SupportLookup } from "../../generated/prisma/client";
import { ActionResult, SaveResult, Section } from "../renderer/contract";
import { AdminHubContext, ActionRequest, HubModule, SaveRequest } from "./types";

// Support Dashboard hub (config group): the /support page. Kill switch, the
// approval switch, signing everyone out, and the logs of what each teammate did and which customer they opened.

const PAGE_SIZE = 10;

export function makeSupportHub(deps: {
  liveSessions: () => Promise<number>;
  signOutAll: () => Promise<number>;
  listLookups: (offset: number, limit: number) => Promise<{ rows: SupportLookup[]; total: number }>;
  listActions: (offset: number, limit: number) => Promise<{ rows: SupportAction[]; total: number }>;
  pageUrl: () => string | null;
}): HubModule {
  return {
    hub: "support",
    group: "config",
    title: "Support Dashboard",

    async buildSections(ctx, opts): Promise<Section[]> {
      const s = ctx.settings;
      const logOffset = offsetFor(opts.cursor, "log");
      const actOffset = offsetFor(opts.cursor, "act");
      const [live, lookups, actions] = await Promise.all([
        deps.liveSessions().catch(() => null),
        deps.listLookups(logOffset, PAGE_SIZE),
        deps.listActions(actOffset, PAGE_SIZE),
      ]);
      return [
        {
          key: "support",
          title: "Support dashboard",
          fields: [
            { type: "toggle", key: "supportDashEnabled", label: "Enabled", value: s.supportDashEnabled(), help: "Off: every /support route answers 404 and /support in Discord refuses." },
            {
              type: "toggle",
              key: "supportDashApproval",
              label: "Needs admin approval",
              value: s.supportDashApproval(),
              help: "On: refunds, cancellations and detail changes from /support wait in /billing → Approvals. Off: they run at once. Either way the level in /config → Billing → Intercom Actions must be approval or all.",
            },
            { type: "static", key: "supportPage", label: "Page", value: deps.pageUrl() ?? "Needs an https public URL" },
            { type: "static", key: "supportLive", label: "Signed in", value: live == null ? "Unknown" : `${live} session(s)` },
          ],
          actions: [
            {
              key: "support_sign_out_all",
              label: "Sign everyone out",
              style: "danger",
              dangerous: true,
              summary: "Ends every support dashboard session now.",
            },
          ],
        },
        {
          key: "supportActions",
          title: "Activity",
          fields: [
            {
              type: "list",
              key: "supportActionList",
              label: "Actions",
              columns: ["When", "Teammate", "Customer", "Action", "Status"],
              rows: actions.rows.map((r) => ({
                id: r.id,
                cells: [
                  stamp(r.createdAt),
                  r.actorName,
                  r.customerName ? `${r.customerName} (${r.customerId})` : r.customerId,
                  r.reason ? `${r.summary}: ${r.reason}` : r.summary,
                  [STATUS_LABEL[r.status] ?? r.status, r.outcome].filter(Boolean).join(", "),
                ],
                rowActions: [],
              })),
              ...pager("act", actOffset, actions.total),
            },
          ],
        },
        {
          key: "supportLookups",
          title: "Lookup log",
          description: "Kept 180 days.",
          fields: [
            {
              type: "list",
              key: "supportLookupList",
              label: "Lookups",
              columns: ["When", "Teammate", "Customer", "Found by"],
              rows: lookups.rows.map((r) => ({
                id: r.id,
                cells: [stamp(r.createdAt), r.actorName, r.customerName ? `${r.customerName} (${r.customerId})` : r.customerId, VIA_LABEL[r.via] ?? r.via],
                rowActions: [],
              })),
              ...pager("log", logOffset, lookups.total),
            },
          ],
        },
      ];
    },

    async save(ctx: AdminHubContext, req: SaveRequest): Promise<SaveResult> {
      if (req.field === "supportDashEnabled") {
        const on = req.value === true;
        await ctx.settings.updateSupportDash({ supportDashEnabled: on });
        await ctx.audit(`support dashboard ${on ? "enabled" : "disabled"}`);
        return { ok: true };
      }
      if (req.field === "supportDashApproval") {
        const on = req.value === true;
        await ctx.settings.updateSupportDash({ supportDashApproval: on });
        await ctx.audit(`support dashboard: admin approval ${on ? "required" : "not required"}`);
        return { ok: true };
      }
      return { ok: false, error: "Unknown field." };
    },

    async action(ctx: AdminHubContext, req: ActionRequest): Promise<ActionResult> {
      if (req.key === "support_sign_out_all") {
        if (req.confirmWord !== "CONFIRM") return { ok: false, error: "Type CONFIRM to sign everyone out." };
        const n = await deps.signOutAll();
        await ctx.audit(`support dashboard: everyone signed out (${n} session(s))`);
        return { ok: true, text: `Everyone is signed out (${n} session(s) ended).` };
      }
      return { ok: false, error: "Unknown action." };
    },
  };
}

const VIA_LABEL: Record<string, string> = {
  email: "Email",
  customer: "Customer ID",
  postiz: "Postiz",
  card: "Card",
  reference: "Bank reference",
  recent: "Recently opened",
  link: "Link",
};

const STATUS_LABEL: Record<string, string> = {
  done: "Done",
  failed: "Failed",
  queued: "Waiting for approval",
  rejected: "Rejected",
  refused: "Not applied",
  expired: "Expired",
  withdrawn: "Withdrawn",
};

function offsetFor(cursor: string | undefined, list: string): number {
  const m = /^([a-z]+):(\d{1,6})$/.exec(cursor ?? "");
  return m && m[1] === list ? Number(m[2]) : 0;
}

function pager(list: string, offset: number, total: number): { nextCursor?: string | null; prevCursor?: string | null } {
  if (total <= PAGE_SIZE) return {};
  return {
    nextCursor: offset + PAGE_SIZE < total ? `${list}:${offset + PAGE_SIZE}` : null,
    prevCursor: offset > 0 ? `${list}:${Math.max(0, offset - PAGE_SIZE)}` : null,
  };
}

function stamp(d: Date): string {
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}
