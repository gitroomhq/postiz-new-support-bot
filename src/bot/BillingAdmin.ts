import {
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type UserSelectMenuInteraction,
} from "discord.js";
import { BotConfig } from "../config";
import { StripeClient } from "./StripeClient";
import { SessionStore } from "../auth/SessionStore";
import { SettingsStore } from "../config/SettingsStore";
import { AuditLogger } from "./AuditLogger";
import { embed as makeEmbed, COLORS } from "../util/embeds";
import {
  popNav,
  type AdminGateInteraction,
  type Panel,
  type RouteEntry,
  type RouteMatch,
  type TargetAction,
} from "./billing/types";
import { buildHubPanel, buildRootPanel, isTargetAction } from "./billing/ui";
import { SessionManager } from "./billing/SessionManager";
import { PriceBook } from "./billing/PriceBook";
import { AdminAudit } from "./billing/AdminAudit";
import { TargetResolver } from "./billing/TargetResolver";
import type { HubContext } from "./billing/hubs/HubContext";
import type { PostizIdentityService } from "../postiz/PostizIdentityService";
import { CardsHub } from "./billing/hubs/CardsHub";
import { CustomersHub } from "./billing/hubs/CustomersHub";
import { ChargesHub } from "./billing/hubs/ChargesHub";
import { SubscriptionsHub } from "./billing/hubs/SubscriptionsHub";
import { PromosHub } from "./billing/hubs/PromosHub";
import { InvoicesHub } from "./billing/hubs/InvoicesHub";
import { PaymentsHub } from "./billing/hubs/PaymentsHub";
import { BusinessHub } from "./billing/hubs/BusinessHub";
import { DisputesHub } from "./billing/hubs/DisputesHub";
import { ApprovalsHub } from "./billing/hubs/ApprovalsHub";
import type { ApprovalStore } from "./billing/ApprovalStore";
import type { BillingActionService } from "./billing/actions/BillingActionService";
import type { DisputeStore } from "./billing/DisputeStore";
import type { DisputeEvidenceService } from "./billing/DisputeEvidenceService";
import type { BlockStore } from "./billing/BlockStore";
import type { BlockService } from "./billing/BlockService";
import type { EvidencePackBuilder } from "./billing/evidence/EvidencePackBuilder";
import type { AutoResolveStore } from "./billing/AutoResolveStore";
import type { BillingQolStore } from "./billing/BillingQolStore";
import type { CachedRatioEngine } from "./billing/disputeRatio";
import { isHomeAdmin } from "./homeGuild";

// Dispute-console + QoL dependencies handed through to the hubs.
export interface BillingAdminExtras {
  disputeStore: DisputeStore;
  disputeEvidence: DisputeEvidenceService;
  blockStore: BlockStore;
  blockService: BlockService;
  qolStore: BillingQolStore;
  ratio: CachedRatioEngine;
  evidencePack: EvidencePackBuilder;
  autoResolveStore?: AutoResolveStore | null;
  autoResolve?: {
    executeNow(rowId: string): Promise<{ executed: number; blocked: number; failed: number; superseded: number }>;
  } | null;
  approvalStore: ApprovalStore;
  billingActions: BillingActionService;
}

type Handler<I> = (interaction: I) => Promise<void>;

// Exact ids win; otherwise the longest matching registered prefix wins; this
// reproduces the specificity of the old hand-ordered if/else-if chains.
class RouteTable<I> {
  private exact = new Map<string, Handler<I>>();
  private prefixes: Array<{ id: string; handler: Handler<I> }> = [];

  add(id: string, match: RouteMatch, handler: Handler<I>): void {
    if (match === "exact") {
      this.exact.set(id, handler);
    } else {
      this.prefixes.push({ id, handler });
      this.prefixes.sort((a, b) => b.id.length - a.id.length);
    }
  }

  find(id: string): Handler<I> | null {
    const exact = this.exact.get(id);
    if (exact) return exact;
    for (const entry of this.prefixes) {
      if (id.startsWith(entry.id)) return entry.handler;
    }
    return null;
  }
}

// Admin-only /billing panel: Stripe investigation and actions from Discord.
// This class is a thin facade: it owns the admin gate, the route registry and
// root navigation; every flow lives in a hub under ./billing/hubs.
export class BillingAdmin {
  private sessions = new SessionManager();
  private priceBook: PriceBook;
  private ctx!: HubContext;
  private audit: AdminAudit;
  private targets: TargetResolver;
  private cards: CardsHub;
  private customers: CustomersHub;
  private charges: ChargesHub;
  private subs: SubscriptionsHub;
  private promos: PromosHub;
  private invoices: InvoicesHub;
  private payments: PaymentsHub;
  private business: BusinessHub;
  private disputes: DisputesHub;
  private approvals: ApprovalsHub;

  private buttonRoutes = new RouteTable<ButtonInteraction>();
  private selectRoutes = new RouteTable<StringSelectMenuInteraction>();
  private userSelectRoutes = new RouteTable<UserSelectMenuInteraction>();
  private modalRoutes = new RouteTable<ModalSubmitInteraction>();

  constructor(
    private config: BotConfig,
    private stripeClient: StripeClient,
    private sessionStore: SessionStore,
    private settingsStore: SettingsStore,
    auditLogger: AuditLogger,
    extras: BillingAdminExtras
  ) {
    this.priceBook = new PriceBook(stripeClient);
    this.audit = new AdminAudit(settingsStore, auditLogger);
    const ctx: HubContext = {
      config: this.config,
      stripe: this.stripeClient,
      sessions: this.sessions,
      priceBook: this.priceBook,
      audit: this.audit,
      sessionStore: this.sessionStore,
      settingsStore: this.settingsStore,
      disputeStore: extras.disputeStore,
      disputeEvidence: extras.disputeEvidence,
      blockStore: extras.blockStore,
      blockService: extras.blockService,
      qolStore: extras.qolStore,
      ratio: extras.ratio,
      evidencePack: extras.evidencePack,
      autoResolveStore: extras.autoResolveStore ?? null,
      autoResolve: extras.autoResolve ?? null,
      approvalStore: extras.approvalStore,
      billingActions: extras.billingActions,
    };

    // Held so the platform lookup can be attached later: it is constructed
    // after this panel, and every hub shares this one object by reference.
    this.ctx = ctx;

    this.targets = new TargetResolver(ctx);
    this.cards = new CardsHub(ctx);
    this.customers = new CustomersHub(ctx);
    this.charges = new ChargesHub(ctx);
    this.subs = new SubscriptionsHub(ctx);
    this.promos = new PromosHub(ctx);
    this.invoices = new InvoicesHub(ctx);
    this.payments = new PaymentsHub(ctx);
    this.business = new BusinessHub(ctx);
    this.disputes = new DisputesHub(ctx);
    this.approvals = new ApprovalsHub(ctx);

    // The resolver dispatches a resolved customer to the owning hub's renderer.
    this.targets.bindHandlers({
      renderCards: (i, token) => this.cards.renderCards(i, token),
      renderOverview: (i, token) => this.customers.renderOverview(i, token),
      renderListPage: (i, token, page) => this.charges.renderListPage(i, token, page),
      renderFraud: (i, token) => this.charges.renderFraud(i, token),
      startDiscount: (i, token) => this.subs.startDiscount(i, token),
      startChangePlan: (i, token) => this.subs.startChangePlan(i, token),
      startCreateSub: (i, token) => this.subs.startCreateSub(i, token),
      renderEditCustomer: (i, token, notice) => this.customers.renderEditCustomer(i, token, notice),
      buildCustomerDeleteConfirm: (token, customer) => this.customers.buildCustomerDeleteConfirm(token, customer),
      buildLinkPanel: (token, notice) => this.customers.buildLinkPanel(token, notice),
    });

    // Jump-to-ID / bookmark board landing points owned by other hubs.
    this.disputes.bindHandlers({
      renderCustomerOverview: (i, token) => this.customers.renderOverview(i, token),
      renderChargeDetail: (i, token, page, notice) => this.charges.renderChargeDetail(i, token, page, notice),
    });

    const sources: { routes: RouteEntry[] }[] = [
      this.targets,
      this.cards,
      this.customers,
      this.charges,
      this.subs,
      this.promos,
      this.invoices,
      this.payments,
      this.business,
      this.disputes,
      this.approvals,
      { routes: this.facadeRoutes() },
    ];
    for (const source of sources) {
      for (const route of source.routes) this.register(route);
    }
  }

  private register(route: RouteEntry): void {
    switch (route.kind) {
      case "button":
        this.buttonRoutes.add(route.id, route.match, route.handler);
        return;
      case "select":
        this.selectRoutes.add(route.id, route.match, route.handler);
        return;
      case "userSelect":
        this.userSelectRoutes.add(route.id, route.match, route.handler);
        return;
      case "modal":
        this.modalRoutes.add(route.id, route.match, route.handler);
        return;
    }
  }

  // Root navigation stays with the facade: the root panel, the hub panels and
  // the billadmin_open: fan-out into the hubs' entry flows.
  private facadeRoutes(): RouteEntry[] {
    return [
      {
        kind: "button",
        id: "billadmin_root",
        match: "exact",
        handler: async (interaction) => {
          await interaction.update(this.buildRootPanel());
        },
      },
      {
        kind: "button",
        id: "billadmin_hub:",
        match: "prefix",
        handler: async (interaction) => {
          await interaction.update(buildHubPanel(interaction.customId.split(":")[1], this.stripeClient));
        },
      },
      {
        kind: "button",
        id: "billadmin_open:",
        match: "prefix",
        handler: async (interaction) => {
          const [, action, origin] = interaction.customId.split(":");
          await this.handleOpen(interaction, action, origin);
        },
      },
      // Universal origin-aware Back: pop the previous panel's re-render id off
      // the session's nav stack and re-invoke that panel's own button route.
      {
        kind: "button",
        id: "billadmin_nav_back:",
        match: "prefix",
        handler: (interaction) => this.handleNavBack(interaction),
      },
    ];
  }

  // Pops the nav stack and re-renders the previous panel by dispatching its
  // re-render custom-id through the normal button route table. An empty stack
  // falls back to the session's hub panel (originHub) or the root panel.
  private async handleNavBack(interaction: ButtonInteraction): Promise<void> {
    const token = interaction.customId.split(":")[1];
    const session = await this.sessions.getOwnedSession(token, interaction);
    if (!session) return;

    const target =
      popNav(session) ?? (session.originHub ? `billadmin_hub:${session.originHub}` : "billadmin_root");
    const handler = this.buttonRoutes.find(target);
    if (!handler) {
      await interaction.update(this.buildRootPanel());
      return;
    }
    // Re-invoke the previous panel's route with this interaction. The route
    // parses interaction.customId for its token/page, so swap it to the target
    // id first. navSkipPush stops routes that double as navigation entries
    // (e.g. billadmin_sub_list) from re-growing the stack during this render.
    interaction.customId = target;
    session.navSkipPush = true;
    try {
      await handler(interaction);
    } finally {
      session.navSkipPush = false;
    }
  }

  // /config → Billing → "Plan Allowlist": renders the plan-settings panel that
  // used to live in the /billing Subscriptions hub. All its billadmin_ routes
  // (recount, allowlist select) keep working; only the entry point moved.
  // Admin gating is /config's; this is not reachable via billadmin_ ids.
  async openPlanSettings(interaction: ButtonInteraction): Promise<void> {
    await this.subs.openPlanSettings(interaction);
  }

  // ---- entry points (routed from DiscordBot by the billadmin_ prefix) ----

  async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!(await this.requireAdmin(interaction))) return;
    await interaction.reply({ ...this.buildRootPanel(), flags: 64 });
  }

  async handleButton(interaction: ButtonInteraction): Promise<void> {
    if (!(await this.requireAdmin(interaction))) return;
    const handler = this.buttonRoutes.find(interaction.customId);
    if (handler) {
      await handler(interaction);
      return;
    }
    await this.replyUnknownComponent(interaction);
  }

  async handleSelectMenu(interaction: StringSelectMenuInteraction): Promise<void> {
    if (!(await this.requireAdmin(interaction))) return;
    const handler = this.selectRoutes.find(interaction.customId);
    if (handler) {
      await handler(interaction);
      return;
    }
    await this.replyUnknownComponent(interaction);
  }

  async handleUserSelect(interaction: UserSelectMenuInteraction): Promise<void> {
    if (!(await this.requireAdmin(interaction))) return;
    const handler = this.userSelectRoutes.find(interaction.customId);
    if (handler) {
      await handler(interaction);
      return;
    }
    await this.replyUnknownComponent(interaction);
  }

  async handleModal(interaction: ModalSubmitInteraction): Promise<void> {
    if (!(await this.requireAdmin(interaction))) return;
    const handler = this.modalRoutes.find(interaction.customId);
    if (handler) {
      await handler(interaction);
      return;
    }
    await this.replyUnknownComponent(interaction);
  }

  // Late-bound: the platform lookup is constructed after this panel. Every hub
  // and the target resolver share the one context object, so assigning here
  // reaches all of them at once.
  setPostizIdentity(service: PostizIdentityService): void {
    this.ctx.postizIdentity = service;
  }

  // ---- root dispatch ----

  buildRootPanel(): Panel {
    return buildRootPanel(this.stripeClient);
  }

  private async handleOpen(interaction: ButtonInteraction, action: string, origin?: string): Promise<void> {
    if (isTargetAction(action) || action === "link") {
      await interaction.update(this.targets.buildTargetPanel(action as TargetAction | "link", undefined, origin));
      return;
    }
    switch (action) {
      case "usersbycard":
      case "chargesbycard":
        await interaction.showModal(this.cards.buildFingerprintModal(action));
        return;
      case "cardsbylast4":
        await interaction.showModal(this.cards.buildLast4Modal());
        return;
      case "findamount":
        await interaction.showModal(this.cards.buildFindAmountModal());
        return;
      case "findname":
        await interaction.showModal(this.cards.buildFindNameModal());
        return;
      case "refund":
        await interaction.showModal(this.charges.buildRefundModal());
        return;
      case "cancelsub":
        await interaction.showModal(this.subs.buildCancelModal());
        return;
      case "createcust":
        await interaction.showModal(this.customers.buildCreateCustomerModal());
        return;
      case "promo":
        await interaction.update(this.promos.buildPromoHubPanel());
        return;
    }
  }

  // Catch-all for stale panels: any billadmin_ component whose id no longer
  // matches a route (older bot builds fell through silently here).
  private async replyUnknownComponent(
    interaction: ButtonInteraction | StringSelectMenuInteraction | UserSelectMenuInteraction | ModalSubmitInteraction
  ): Promise<void> {
    if (!interaction.customId.startsWith("billadmin_")) return;
    await interaction
      .reply({
        embeds: [makeEmbed("This button is from an older version of the panel. Run /billing again.", COLORS.warn)],
        flags: 64,
      })
      .catch(() => undefined);
  }

  private async requireAdmin(interaction: AdminGateInteraction): Promise<boolean> {
    // An Administrator of the home server, in it: another server's
    // Administrators and DMs are refused.
    if (isHomeAdmin(interaction)) return true;
    await interaction
      .reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 })
      .catch(() => undefined);
    return false;
  }
}
