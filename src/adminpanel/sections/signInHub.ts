import { ActionResult, Section, SaveResult } from "../renderer/contract";
import { AdminHubContext, HubModule, NEEDS_STEP_UP, SaveRequest, asBool, asString } from "./types";
import { CALLBACK_PATH, httpsBase } from "../../auth/oidc/WebSignIn";

// Sign-in hub (config group): the identity provider every web page signs in
// through (OpenID Connect), the groups that open each page, and the /panel
// kill switch and emergency levers. The provider's own settings live here and
// in Discord /config, so a box with no working sign-in can still be set up.

const CLIENT_ID_RE = /^[A-Za-z0-9._~-]{8,200}$/;
const CLIENT_SECRET_RE = /^[^\s]{8,500}$/;

const GROUP_FIELDS = {
  authentikGroupSupport: { label: "Support dashboard group", help: "Opens /support." },
  authentikGroupQueue: { label: "Intercom Queue group", help: "Opens /queue." },
  authentikGroupAdmin: { label: "Admin group", help: "Opens /panel in full, the web /config and approvals." },
  authentikGroupOperator: { label: "Billing operator group", help: "Opens /panel read-only, with actions at their configured level." },
} as const;
type GroupField = keyof typeof GROUP_FIELDS;

export function makeSignInHub(): HubModule {
  return {
    hub: "signin",
    group: "config",
    title: "Sign-in",

    async buildSections(ctx): Promise<Section[]> {
      const s = ctx.settings;
      const base = httpsBase(s.resolvedPublicBaseUrl());
      const groups = s.authentikGroups();
      const provider: Section = {
        key: "provider",
        title: "Identity provider",
        description:
          "Every web page signs in through one OpenID Connect provider (authorization code with PKCE, confidential client). " +
          "Until all three values are set, the pages say they are not set up. Discord slash commands are not affected.",
        ...(s.authentikConfigured() && base ? {} : { notice: { kind: "warn" as const, text: "Sign-in is not set up: issuer, client ID, client secret and an https public URL are needed." } }),
        fields: [
          {
            type: "text",
            key: "authentikIssuer",
            label: "Issuer URL",
            value: s.authentikIssuer() ?? "",
            maxLength: 300,
            help: "The provider's issuer, exactly as its discovery document names it.",
          },
          { type: "text", key: "authentikClientId", label: "Client ID", value: s.authentikClientId() ?? "", maxLength: 200 },
          {
            type: "text",
            key: "authentikClientSecret",
            label: "Client secret",
            value: "",
            secret: true,
            secretState: s.secretState("authentikClientSecret"),
            help: "Write-only. Blank = keep; type 'none' to clear.",
          },
          {
            type: "static",
            key: "authentikRedirect",
            label: "Redirect URI",
            value: base ? `${base}${CALLBACK_PATH}` : "Needs an https public URL",
            help: "Register exactly this URI at the provider.",
          },
        ],
      };
      const groupSection: Section = {
        key: "groups",
        title: "Groups",
        description: "A person's groups at the provider decide which page opens, checked again every 5 minutes: leaving a group ends the session.",
        fields: (Object.keys(GROUP_FIELDS) as GroupField[]).map((key) => ({
          type: "text" as const,
          key,
          label: GROUP_FIELDS[key].label,
          value: groups[groupKey(key)],
          maxLength: 100,
          help: GROUP_FIELDS[key].help,
        })),
      };
      const dashboard: Section = {
        key: "state",
        title: "Billing dashboard (/panel)",
        description: "While disabled, the /panel routes answer 404.",
        fields: [
          {
            type: "toggle",
            key: "dashboardEnabled",
            label: "Enable the web dashboard",
            value: s.dashboardEnabled(),
            help: "Re-enabling always happens here. A dashboard session can disable but never enable.",
          },
        ],
        actions: [
          {
            key: "dash_revoke",
            label: "Sign everyone out of /panel",
            style: "danger",
            dangerous: true,
            summary: "Bumps the dashboard epoch: every live /panel session ends immediately.",
          },
          {
            key: "dash_lockdown",
            label: "LOCKDOWN dashboard",
            style: "danger",
            dangerous: true,
            summary: "Disables the dashboard and ends every session: the surface goes dark instantly. Re-enable it afterwards with the toggle above.",
          },
        ],
      };
      return [provider, groupSection, dashboard];
    },

    async save(ctx: AdminHubContext, req: SaveRequest): Promise<SaveResult> {
      const s = ctx.settings;
      if (req.field !== "dashboardEnabled" && !ctx.stepUpFresh()) return NEEDS_STEP_UP;
      switch (req.field) {
        case "dashboardEnabled": {
          const on = asBool(req.value);
          await s.updateDashboardEnabled(on);
          await ctx.audit(`dashboard ${on ? "enabled" : "disabled"}`);
          return { ok: true };
        }
        case "authentikIssuer": {
          const val = asString(req.value).trim();
          if (val) {
            let ok = false;
            try {
              ok = new URL(val).protocol === "https:";
            } catch {
              ok = false;
            }
            if (!ok) return { ok: false, fieldErrors: { authentikIssuer: "Must be an https:// URL." } };
          }
          await s.updateAuthentik({ authentikIssuer: val || null });
          await ctx.audit(val ? "set sign-in issuer" : "cleared sign-in issuer");
          return { ok: true };
        }
        case "authentikClientId": {
          const val = asString(req.value).trim();
          if (val && !CLIENT_ID_RE.test(val)) return { ok: false, fieldErrors: { authentikClientId: "Letters, digits and . _ ~ - only." } };
          await s.updateAuthentik({ authentikClientId: val || null });
          await ctx.audit(val ? "set sign-in client id" : "cleared sign-in client id");
          return { ok: true };
        }
        case "authentikClientSecret": {
          const val = asString(req.value).trim();
          if (!val) return { ok: true }; // blank = keep
          if (val !== "none" && !CLIENT_SECRET_RE.test(val)) return { ok: false, fieldErrors: { authentikClientSecret: "That does not look like a client secret." } };
          await s.updateAuthentik({ authentikClientSecret: val === "none" ? null : val });
          await ctx.audit(val === "none" ? "cleared sign-in client secret" : "updated sign-in client secret");
          return { ok: true };
        }
        default: {
          if (req.field && req.field in GROUP_FIELDS) {
            const val = asString(req.value).trim();
            if (!val || val.length > 100) return { ok: false, fieldErrors: { [req.field]: "A group name, up to 100 characters." } };
            await s.updateAuthentik({ [req.field]: val });
            await ctx.audit(`set ${req.field} → ${val}`);
            return { ok: true };
          }
          return { ok: false, error: "Unknown field." };
        }
      }
    },

    async action(ctx: AdminHubContext, req): Promise<ActionResult> {
      const s = ctx.settings;
      switch (req.key) {
        case "dash_revoke": {
          const epoch = await s.bumpDashboardEpoch();
          await ctx.audit(`dashboard sessions revoked (epoch ${epoch})`);
          return { ok: true, text: `Signed out. Dashboard epoch is now ${epoch}.` };
        }
        case "dash_lockdown": {
          await s.updateDashboardEnabled(false);
          const epoch = await s.bumpDashboardEpoch();
          await ctx.audit(`dashboard LOCKDOWN (disabled + epoch ${epoch})`);
          return { ok: true, text: "Dashboard locked down: disabled and every session ended." };
        }
        default:
          return { ok: false, error: "Unknown action." };
      }
    },
  };
}

function groupKey(field: GroupField): "support" | "queue" | "admin" | "operator" {
  return field === "authentikGroupSupport" ? "support" : field === "authentikGroupQueue" ? "queue" : field === "authentikGroupAdmin" ? "admin" : "operator";
}
