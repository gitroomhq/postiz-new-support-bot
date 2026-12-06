import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type ChatInputCommandInteraction, type Client } from "discord.js";
import type { ApprovalStore, BillingApproval } from "../bot/billing/ApprovalStore";
import { changedFields, fieldPhrase, parseStoredDetails } from "../bot/billing/customerDetails";
import { log } from "../util/logger";
import { SUPPORT_BASE_PATH } from "./SupportAuth";
import type { SupportActionLog } from "./SupportStores";

const dLog = log.child("support:discord");

// The Discord half of the support dashboard: the /support command (a link to
// the page) and the DM that tells a requester what became of a request (while
// support actions need an admin's approval). A requester who signed in through
// the identity provider has no Discord account to tell.

export const SUPPORT_COMMAND = {
  name: "support",
  description: "Open the support dashboard (support/admin only)",
};

// Outcomes a requester is told about. WITHDRAWN is their own doing.
const TOLD_STATUSES = ["EXECUTED", "REJECTED", "REFUSED", "EXPIRED"];
const SWEEP_EVERY_MS = 10 * 60_000;
// An undelivered outcome DM is retried this long after the request closed.
const RETRY_WINDOW_MS = 3 * 24 * 60 * 60_000;

export interface SupportDiscordSettings {
  supportDashEnabled(): boolean;
  resolvedPublicBaseUrl(): string | null;
}

export class SupportDiscord {
  private client: Client | null = null;
  private activity: SupportActionLog | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private settings: SupportDiscordSettings,
    private approvals: ApprovalStore
  ) {}

  bindClient(client: Client): void {
    this.client = client;
  }

  bindActivity(activity: SupportActionLog): void {
    this.activity = activity;
  }

  async dm(discordUserId: string, text: string): Promise<boolean> {
    if (!this.client) return false;
    try {
      const user = await this.client.users.fetch(discordUserId);
      await user.send({ content: text });
      return true;
    } catch (e) {
      dLog.warn("support DM failed", { "discord.user_id": discordUserId, "error.message": e instanceof Error ? e.message : String(e) });
      return false;
    }
  }

  // ---- /support (the caller already checked support role or admin) ----

  async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.settings.supportDashEnabled()) {
      await interaction.reply({ content: "The support dashboard is switched off.", flags: 64 });
      return;
    }
    const url = this.pageUrl();
    if (!url) {
      await interaction.reply({ content: "The public URL is not set (`/config` → Billing → Webhooks).", flags: 64 });
      return;
    }
    await interaction.reply({
      content: "Sign in with your Postiz account.",
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel("Open support dashboard"))],
      flags: 64,
    });
  }

  // ---- outcome DMs ----

  // BillingActionService calls this when an admin closes an approval.
  onOutcome(approvalId: string): void {
    void this.approvals
      .get(approvalId)
      .then((row) => (row && row.origin === "support" && TOLD_STATUSES.includes(row.status) ? this.tell(row) : undefined))
      .catch((e) => dLog.warn("support outcome DM failed", { "error.message": e instanceof Error ? e.message : String(e) }));
  }

  // Expired requests have no event of their own, and a restart can drop a DM:
  // a slow sweep catches both.
  startSweep(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
    this.timer.unref?.();
    void this.sweep();
  }

  stopSweep(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async sweep(): Promise<void> {
    try {
      const rows = await this.approvals.listUnnotified("support", TOLD_STATUSES, new Date(Date.now() - RETRY_WINDOW_MS), 25);
      for (const row of rows) await this.tell(row);
    } catch (e) {
      dLog.warn("support outcome sweep failed", { "error.message": e instanceof Error ? e.message : String(e) });
    }
  }

  private async tell(row: BillingApproval): Promise<void> {
    if (!(await this.approvals.claimNotify(row.id))) return;
    // Only a Discord account can be told by DM.
    if (!/^\d{15,21}$/.test(row.requestedById)) return;
    const entry = await this.activity?.byApproval(row.id).catch(() => null);
    await this.activity?.settle(row.requestedById).catch(() => undefined);
    if (!(await this.dm(row.requestedById, outcomeMessage(row, this.pageUrl(), entry?.summary ?? null)))) await this.approvals.releaseNotify(row.id);
  }

  private pageUrl(): string | null {
    const base = this.settings.resolvedPublicBaseUrl();
    return base && /^https:\/\//.test(base) ? `${base}${SUPPORT_BASE_PATH}` : null;
  }
}

// `summary` is the activity row's line ("Refund $49.00, Visa 4242"); a detail
// change filed before the activity log names its fields instead.
export function outcomeMessage(row: BillingApproval, pageUrl: string | null, summary: string | null = null): string {
  const p = row.paramsJson && typeof row.paramsJson === "object" && !Array.isArray(row.paramsJson) ? (row.paramsJson as Record<string, unknown>) : {};
  const before = parseStoredDetails(p.before);
  const after = parseStoredDetails(p.after);
  const what = summary ? lowerFirst(summary) : before && after ? `change ${fieldPhrase(changedFields(before, after))}` : "change billing details";
  const who = (typeof p.customerName === "string" && p.customerName) || row.stripeCustomerId || "the customer";
  let line: string;
  switch (row.status) {
    case "EXECUTED":
      line = `**Approved:** ${row.reviewerName ?? "An admin"} approved your request for ${who} (${what}).`;
      break;
    case "REJECTED":
      line = `**Rejected:** ${row.reviewerName ?? "An admin"} rejected your request for ${who} (${what})${row.reviewNote ? `: ${row.reviewNote}` : "."}`;
      break;
    case "REFUSED":
      line = `**Not applied:** ${who} changed since you asked (${row.errorText ?? "details changed"}). File a new request if it is still needed.`;
      break;
    default:
      line = `**Expired:** your request for ${who} (${what}) got no decision within 7 days.`;
  }
  const link = pageUrl && row.stripeCustomerId ? `\n${pageUrl}/customer/${row.stripeCustomerId}` : "";
  return `${line}${link}`;
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}
