import { ActionResult, Section, SaveResult } from "../renderer/contract";
import { AdminHubContext, ActionRequest, HubModule, NEEDS_STEP_UP, SaveRequest } from "./types";

// Maintenance hub (intercom group): the safe operational tools + link revocation.
// Mirrors /intercom → Maintenance for the ops replicable without the Discord
// per-ticket batch orchestration (backfill/heal/resync/wipe stay in Discord for
// now). Destructive tools take a typed CONFIRM.

export function makeMaintenanceHub(deps: {
  resetBridgeData: () => Promise<string>;
  runSlaNow: () => Promise<string>;
}): HubModule {
  return {
    hub: "maintenance",
    group: "intercom",
    title: "Maintenance",

    async buildSections(): Promise<Section[]> {
      return [
        {
          key: "sweeps",
          title: "Run now",
          fields: [],
          actions: [
            { key: "run_sla", label: "Run SLA / customer-idle / assignment sweep now", style: "secondary" },
          ],
        },
        {
          key: "danger",
          title: "Destructive",
          fields: [],
          notice: { kind: "info", text: "Backfill / heal / resync / wipe remain in the Discord /intercom Maintenance hub for now." },
          actions: [
            { key: "reset_bridge", label: "Reset local bridge data", dangerous: true, summary: "Wipes local bridge links + message maps (does NOT touch Intercom)." },
          ],
        },
      ];
    },

    async save(): Promise<SaveResult> {
      return { ok: false, error: "No editable fields here." };
    },

    async action(ctx: AdminHubContext, req: ActionRequest): Promise<ActionResult> {
      switch (req.key) {
        case "run_sla":
          await ctx.audit("manual sla/customer-idle/assignment sweep");
          return { ok: true, text: await deps.runSlaNow() };
        case "reset_bridge": {
          if (req.confirmWord !== "CONFIRM") return { ok: false, error: "Type CONFIRM to proceed." };
          if (!ctx.stepUpFresh()) return NEEDS_STEP_UP;
          const text = await deps.resetBridgeData();
          await ctx.audit("reset local bridge data");
          return { ok: true, text };
        }
        default:
          return { ok: false, error: "Unknown action." };
      }
    },
  };
}
