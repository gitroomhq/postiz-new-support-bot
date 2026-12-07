import {
  Client,
  GatewayIntentBits,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  RoleSelectMenuBuilder,
  ChannelSelectMenuBuilder,
  EmbedBuilder,
  WebhookClient,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionFlagsBits,
  ChannelType,
  AuditLogEvent,
  REST,
  Routes,
  TextChannel,
  type Interaction,
  type Message,
  type PartialGuildMember,
  type PartialMessage,
  type ChatInputCommandInteraction,
  type ButtonInteraction,
  type AutocompleteInteraction,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type RoleSelectMenuInteraction,
  type ChannelSelectMenuInteraction,
  type Guild,
  type GuildMember,
  type ThreadChannel,
} from "discord.js";
import { BotConfig } from "../config";
import { embed as makeEmbed, COLORS } from "../util/embeds";
import {
  coerceConversationAttributeValue,
  formatStoredAttributeValue,
  resolveConversationAttribute,
} from "../intercom/conversationAttributeWrite";
import { SettingsStore, isUnicodeEmoji, ReminderTarget, type GlobalSecretColumn, type SecretState } from "../config/SettingsStore";
import type { SentryFeedbackStore } from "../sentry/SentryFeedbackStore";
import type { PostizClient } from "../postiz/PostizClient";
import type { PostizAccount } from "../postiz/PostizClient";
import type { PostizIdentityService } from "../postiz/PostizIdentityService";
import { IDENTITY_TAGS, type SentryFeedbackClient } from "../sentry/SentryFeedbackClient";
import { parseImportFloor } from "../sentry/feedbackFormat";
import { EscalationTier, StatusTag } from "../generated/prisma/client";
import { EscalationTierStore } from "../config/EscalationTierStore";
import { SessionStore } from "../auth/SessionStore";
import { OAuthManager } from "../auth/OAuthManager";
import { StripeClient } from "./StripeClient";
import { GitHubClient } from "./GitHubClient";
import { CategoryRegistry } from "./CategoryRegistry";
import { TicketStore, ReconcileChanges, TicketWithTag } from "./TicketStore";
import { StatusService, RECLOSE_DELAY_MS } from "./StatusService";
import { AuditLogger } from "./AuditLogger";
import { KnowledgeBaseScheduler } from "./KnowledgeBaseScheduler";
import { StripeWebhookHandler } from "./StripeWebhookHandler";
import { CallbackServer } from "../server/CallbackServer";
import { BillingCategory } from "../categories/BillingCategory";
import { BaseCategory, TicketContext } from "../categories/BaseCategory";
import { IntercomSyncService, BridgeSourceMessage, isIntercomExempt } from "../intercom/IntercomSyncService";
import { IntercomStore } from "../intercom/IntercomStore";
import { IntercomClient, IntercomHttpError } from "../intercom/IntercomClient";
import { INTERCOM_WEBHOOK_TOPICS, IntercomWebhookHandler } from "../intercom/IntercomWebhookHandler";
import { IntercomInboxApp } from "../intercom/IntercomInboxApp";
import { BillingAdmin } from "./BillingAdmin";
import { IntercomAdmin } from "./IntercomAdmin";
import { AdminPanel } from "../adminpanel/AdminPanel";
import { AdminPanelDiscord } from "../adminpanel/AdminPanelDiscord";
import { Dashboard } from "../dashboard/Dashboard";
import { RADAR_LISTS, type BlockService } from "./billing/BlockService";
import { backfillDisputeHistory } from "./billing/DisputeMonitor";
import type { DisputeStore } from "./billing/DisputeStore";
import type { MoneyOutBackfillScope, MoneyOutService } from "./billing/MoneyOutService";
import type { SubscriptionEventService } from "./billing/SubscriptionEventService";
import type { StripeSegmentResolver } from "./billing/StripeSegmentResolver";
import type { BlockKind } from "./billing/BlockStore";
import { TICKET_ATTR_CSAT, TICKET_ATTR_CSAT_COMMENT, TICKET_ATTR_THREAD } from "../intercom/IntercomEventExecutor";
import { CUSTOMER_REPLY_ACTOR } from "../intercom/replyState";
import {
  MAX_TICKET_BLOCK_ROLES,
  TICKET_BLOCKED_MESSAGE,
  TICKET_BLOCK_ACTOR,
  TICKET_BLOCK_CLOSE_NOTE,
  TICKET_BLOCK_UNVERIFIED_MESSAGE,
  TICKET_UNBLOCK_ACTOR,
  TICKET_UNBLOCK_REOPEN_NOTE,
  auditShowsBlockRoleAdded,
  blockTransition,
  isTicketBlocked,
  validateBlockRoleSelection,
} from "./ticketBlock";
import { IntercomMode, IntercomRegion } from "../config/SettingsStore";
import {
  buildActionLevelsPanel,
  buildActionDetailPanel,
  buildIntercomAdminsPanel,
  mergeAdminSelection,
} from "./configBillingActionsUi";
import {
  log,
  appRelease,
  sentryActive,
  reconfigureSentry,
  sendSentryTestEvent,
  SentryReconfigureResult,
} from "../util/logger";
import {
  withDiscordSpan,
  DiscordSpanCtx,
  normalizeCustomId,
  safe,
  wasCaptured,
  setAiRecordContent,
  metricCount,
} from "../util/instrument";
import { reconfigureInflux, pingInflux, influxActive } from "../metrics/InfluxWriter";
import { VaultService, VAULT_INTEGRATIONS, type VaultTestReport } from "../vault/VaultService";
import { envPin, type EnvPinnedField } from "../config/env";
import type { TemporalOpsBinding, TemporalProducers } from "../temporal/producers";
import { describeSaResult } from "../temporal/searchAttributes";
import { SINGLETONS } from "../temporal/types";
import { buildIdIsDegenerate } from "../temporal/buildId";
import { validateCertPair } from "../temporal/certs";
import { CALLBACK_PATH, httpsBase, type WebSignIn } from "../auth/oidc/WebSignIn";
import type { MountedPanelRoute } from "../server/panelMount";
import { SUPPORT_COMMAND, type SupportDiscord } from "../support/SupportDiscord";
import { VaultMigrator, COLUMN_LABELS, type MigrateItemResult, type MigrateReport } from "../vault/VaultMigrator";
import { EMAIL_COMMAND, EMAIL_PREFIX, EmailCommand } from "./EmailCommand";
import { TICKET_COMMAND, TICKET_PREFIX, TicketCommand } from "./TicketCommand";
import { StrandedRunRepair } from "../temporal/strandedRuns";
import type { EmailDeliverabilityService } from "../resend/EmailDeliverabilityService";
import type { ResendClient } from "../resend/ResendClient";
import type { DeliveryLogService } from "../resend/DeliveryLogService";

type TicketSearchFilters = {
  categoryId?: string;
  statusTagId?: string;
  closed?: boolean;
  customerIds?: string[];
  postizMatch?: { discordIds: string[]; userIds: string[]; orgIds: string[] };
  text?: string;
  createdAfter?: Date;
  createdBefore?: Date;
};

// /config customId prefixes whose flows moved into the /intercom command
// (Bridge/SLA/Automation/Maintenance hubs). Old ephemeral /config panels keep
// their live buttons: these answer with a pointer instead of dead-ending.
const MOVED_TO_INTERCOM = [
  "config_intercom_mode",
  "config_intercom_reset",
  "config_intercom_wipe",
  "config_intercom_backfill",
  "config_intercom_resync",
  "config_intercom_heal",
  "config_intercom_snooze",
  "config_intercom_inactivity",
  "config_inactivity_",
  "config_intercom_team",
  "config_intercom_types",
  "config_intercom_states",
  "config_intercom_attrs",
  "config_intercom_map_",
  "config_tag_reminder_",
];

export class DiscordBot {
  readonly client: Client;
  private rest: REST;

  // /search-tickets pagination state, keyed by the originating interaction id (the token
  // embedded in page-button customIds). Pruned by age so it can't grow unbounded.
  private searchSessions = new Map<
    string,
    { filters: TicketSearchFilters; ownerUserId: string; createdAt: number }
  >();

  // Bound late from index.ts (the Temporal stack is constructed after the bot).
  private temporalProducers: TemporalProducers | null = null;
  private temporalOps: TemporalOpsBinding | null = null;
  private adminPanel?: AdminPanel;
  private adminPanelDiscord?: AdminPanelDiscord;
  private dashboard?: Dashboard;
  private queuePanel?: MountedPanelRoute;
  private webSignIn?: WebSignIn;
  private supportPanel?: MountedPanelRoute;
  private supportDiscord?: SupportDiscord;
  // SLA manager, bound late from index.ts; hooks fire-and-forget on ticket
  // creation and customer replies.
  private slaService: {
    onTicketTrigger(threadId: string, reason: "created" | "customer_reply"): Promise<void>;
  } | null = null;
  private postizIdentity: PostizIdentityService | null = null;
  private postizClient: PostizClient | null = null;
  // Resend suppression tooling: the /config panel and the /email command.
  private emailDelivery: EmailDeliverabilityService | null = null;
  private resendClient: ResendClient | null = null;
  private deliveryLog: DeliveryLogService | null = null;
  private emailCommand = new EmailCommand(
    () => this.emailDelivery,
    () => this.postizIdentity,
    async (interaction) => (await this.requireSupportOrAdmin(interaction)) != null,
    () => this.deliveryLog,
    (interaction) => this.isAdmin(interaction)
  );
  // /ticket: the Intercom ticket behind a thread and its sync status. Every
  // dependency is a closure: the constructor's stores are not bound yet when
  // field initializers run, and Temporal arrives later still.
  private ticketCommand = new TicketCommand({
    authorize: async (interaction) => (await this.requireSupportOrAdmin(interaction)) != null,
    isAdmin: (interaction) => this.isAdmin(interaction),
    getTicket: (threadId) => this.ticketStore.getByThreadId(threadId),
    store: {
      getLink: (threadId) => this.intercomStore.getLink(threadId),
      getSyncFailure: (threadId) => this.intercomStore.getSyncFailure(threadId),
      clearSyncFailure: (threadId) => this.intercomStore.clearSyncFailure(threadId),
      hasBackfillClaim: (threadId) => this.intercomStore.hasBackfillClaim(threadId),
    },
    settings: {
      intercomMode: () => this.settingsStore.intercomMode(),
      intercomConfigured: () => this.settingsStore.intercomConfigured(),
      intercomRegion: () => this.settingsStore.intercomRegion(),
    },
    intercom: {
      getTicketRaw: (ticketId) => this.intercomClient.getTicketRaw(ticketId),
      getMe: () => this.intercomClient.getMe(),
    },
    temporal: () => this.temporalProducers,
    sync: {
      repairTicket: (ticket, messages, opts) => this.intercomSync.repairTicket(ticket, messages, opts),
      liftRefundTicket: (ticket, actorName, load) => this.intercomSync.liftRefundTicket(ticket, actorName, load),
    },
    threadMessages: (threadId) => this.threadMessagesOf(threadId),
    inboundHeal: (threadId, conversationId) => this.inboundHealOf(threadId, conversationId),
    repairStranded: (threadId) => this.strandedRepair.repairTicket(threadId),
    slaTrigger: (threadId) => void this.slaService?.onTicketTrigger(threadId, "created"),
    audit: (entry) => void this.audit.log(entry),
  });
  // Ticket and inbox workflows stranded on a task queue no worker polls:
  // reported on every worker start (reportStrandedRuns), repaired one ticket
  // at a time from /ticket.
  private strandedRepair = new StrandedRunRepair({
    temporal: () => this.temporalProducers,
    getTicket: (threadId) => this.ticketStore.getByThreadId(threadId),
    getLink: (threadId) => this.intercomStore.getLink(threadId),
    getLinkByConversationId: (conversationId) => this.intercomStore.getLinkByConversationId(conversationId),
    threadMessages: (threadId) => this.threadMessagesOf(threadId),
    repair: (ticket, messages) => this.intercomSync.repairTicket(ticket, messages, { releaseStaleClaim: false }),
    inboundHeal: (threadId, conversationId) => this.inboundHealOf(threadId, conversationId),
    audit: (entry) => void this.audit.log(entry),
  });
  private sentryFeedbackClient: SentryFeedbackClient | null = null;
  // Sentry feedback import ledger, bound late from index.ts; the /config
  // panel reads its counters.
  private sentryFeedback: SentryFeedbackStore | null = null;

  private discordLog = log.child("discord");

  constructor(
    private config: BotConfig,
    private settingsStore: SettingsStore,
    private ticketStore: TicketStore,
    private statusService: StatusService,
    private sessionStore: SessionStore,
    private oauthManager: OAuthManager,
    private githubClient: GitHubClient,
    private categoryRegistry: CategoryRegistry,
    private audit: AuditLogger,
    private tierStore: EscalationTierStore,
    private intercomSync: IntercomSyncService,
    private intercomStore: IntercomStore,
    private intercomClient: IntercomClient,
    private intercomWebhook: IntercomWebhookHandler,
    private billingAdmin: BillingAdmin,
    private kbScheduler: KnowledgeBaseScheduler,
    private stripeWebhook: StripeWebhookHandler,
    private intercomInboxApp?: IntercomInboxApp,
    // Vault secret storage (drives /config → Vault: panel, test, migrations).
    private vault?: {
      service: VaultService;
      migrator: VaultMigrator;
    },
    // Dispute console (drives /config → Billing → Disputes: Radar provisioning
    // + the one-time all-time dispute history backfill).
    private disputes?: {
      blockService: BlockService;
      stripeClient: StripeClient;
      disputeStore: DisputeStore;
      // Shared with the money-out ledger, so the history backfill's segment
      // lookups hit a warm cache instead of re-reading charges it already saw.
      segments?: StripeSegmentResolver;
    },
    // /intercom admin panel (bridge/SLA/automation/maintenance hubs).
    private intercomAdmin?: IntercomAdmin,
    // Money-out ledger (drives /config → Billing → Money Out: the enable
    // toggle and the one-time all-time balance-transaction backfill).
    private moneyOutService?: MoneyOutService,
    // Churn analytics (drives /config → Billing → Churn: the enable toggle,
    // the 30-day Stripe event replay and the plan-mix snapshot).
    private subscriptionEventService?: SubscriptionEventService
  ) {
    this.client = new Client({
      // MessageContent is privileged (enable it in the Dev Portal too): without it
      // message bodies/attachments of other users are empty, and the Intercom
      // mirror would push blanks.
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.MessageContent,
      ],
    });

    this.rest = new REST({ version: "10" }).setToken(config.discord.token);
    this.setupEventHandlers();
    // Hubs that need Discord surface (backfill/heal thread history, preflight
    // permission checks) get it late-bound; the client exists from here on.
    this.intercomAdmin?.bindDiscord({
      client: this.client,
      fetchAllThreadMessages: (t) => this.fetchAllThreadMessages(t),
    });
  }

  // Worker start (index.ts): post one audit entry listing stranded runs, if
  // any. Changes nothing. Never throws.
  async reportStrandedRuns(): Promise<void> {
    await this.strandedRepair.report();
  }

  private async threadMessagesOf(threadId: string): Promise<BridgeSourceMessage[] | null> {
    const channel = await this.client.channels.fetch(threadId).catch(() => null);
    return channel?.isThread() ? this.fetchAllThreadMessages(channel as ThreadChannel) : null;
  }

  private async inboundHealOf(threadId: string, conversationId: string): Promise<number> {
    if (this.settingsStore.intercomMode() !== "bi") return 0;
    const parts = await this.intercomClient.getConversationPartsSince(conversationId, 0);
    return this.intercomWebhook.relayHealedParts(threadId, parts);
  }

  // Wires the Temporal stack in after construction (index.ts builds it later)
  // and fans the producers out to the seams that live behind this class.
  bindTemporal(ops: TemporalOpsBinding): void {
    this.temporalProducers = ops.producers;
    this.temporalOps = ops;
    this.getBillingCategory().setTemporalProducers(ops.producers);
  }

  setSlaService(service: {
    onTicketTrigger(threadId: string, reason: "created" | "customer_reply"): Promise<void>;
  }): void {
    this.slaService = service;
  }

  setSentryFeedbackStore(store: SentryFeedbackStore): void {
    this.sentryFeedback = store;
  }

  setPostizIdentity(service: PostizIdentityService, client: PostizClient): void {
    this.postizIdentity = service;
    this.postizClient = client;
  }

  setEmailDelivery(service: EmailDeliverabilityService, client: ResendClient, deliveryLog: DeliveryLogService): void {
    this.emailDelivery = service;
    this.resendClient = client;
    this.deliveryLog = deliveryLog;
  }

  // Read-only Sentry access for the per-account error list.
  setSentryFeedbackClient(client: SentryFeedbackClient): void {
    this.sentryFeedbackClient = client;
  }

  // Resolves the ticket's Discord customer to a Postiz account and stamps it.
  // Silent by design: enrichment is an enhancement, and a support ticket that
  // opened correctly must not sprout an error because the platform was busy.
  private async enrichTicketIdentity(threadId: string, discordUserId: string): Promise<void> {
    const identity = this.postizIdentity;
    if (!identity) return;
    await identity.enrichTicket(this.ticketStore, threadId, discordUserId, (customerId) =>
      this.stripeCustomerEmail(customerId)
    );
  }

  // Email on a linked Stripe customer, used as the second rung of the identity
  // ladder when the Discord user never linked their Postiz account.
  private async stripeCustomerEmail(customerId: string): Promise<string | null> {
    try {
      // getCustomer already returns null for a deleted customer.
      const customer = await this.disputes?.stripeClient.getCustomer(customerId);
      return customer?.email ?? null;
    } catch {
      return null;
    }
  }

  // Late-bound from index.ts: the admin web-panel graph needs bot.client (created
  // in this constructor). Used by start() (CallbackServer route) and the
  // adminpanel_* interaction routing.
  bindAdminPanel(deps: { panel: AdminPanel; discord: AdminPanelDiscord }): void {
    this.adminPanel = deps.panel;
    this.adminPanelDiscord = deps.discord;
  }

  // Late-bound from index.ts: the Stripe dashboard (web). Used by start()
  // (CallbackServer route) and the dashpanel_* interaction routing.
  bindDashboard(deps: { panel: Dashboard }): void {
    this.dashboard = deps.panel;
  }

  // Late-bound from index.ts: the Intercom Queue (/queue). Used by start()
  // (CallbackServer route) only; its settings live in /intercom → Queue.
  bindQueue(route: MountedPanelRoute): void {
    this.queuePanel = route;
  }

  // The one server the bot serves (the admin panel's role and channel pickers).
  primaryGuildId(): string {
    return this.client.guilds.cache.first()?.id ?? "";
  }

  // Late-bound from index.ts: the sign-in every web page shares (/auth/*).
  bindSignIn(signIn: WebSignIn): void {
    this.webSignIn = signIn;
  }

  // Late-bound from index.ts: the support dashboard (/support). start() mounts
  // the panel; /support in Discord links to it.
  bindSupport(deps: { panel: MountedPanelRoute; discord: SupportDiscord }): void {
    this.supportPanel = deps.panel;
    this.supportDiscord = deps.discord;
  }

  private setupEventHandlers(): void {
    this.client.once("ready", () => {
      this.discordLog.info("bot ready", { "bot.tag": this.client.user?.tag ?? "" });
    });

    this.client.on("interactionCreate", (interaction) => {
      this.handleInteraction(interaction).catch((e) => this.reportHandlerError("interactionCreate", e));
    });

    // Reconcile ticket status with actions taken outside the bot's own UI.
    this.client.on("guildMemberRemove", (member) => {
      this.handleMemberLeave(member).catch((e) => this.reportHandlerError("guildMemberRemove", e));
    });

    // Ticket blocks: a block role added closes the member's open tickets, its
    // removal reopens the ones the block closed. An uncached member's update
    // arrives as guildMemberAvailable, with no earlier roles to compare.
    this.client.on("guildMemberUpdate", (oldMember, newMember) => {
      this.handleMemberBlockChange(oldMember, newMember).catch((e) => this.reportHandlerError("guildMemberUpdate", e));
    });

    this.client.on("guildMemberAvailable", (member) => {
      if (member.partial) return; // the GuildMember partial is off, so never in practice
      this.handleMemberBlockChange(null, member).catch((e) => this.reportHandlerError("guildMemberAvailable", e));
    });

    this.client.on("messageCreate", (message) => {
      this.handleMessage(message).catch((e) => this.reportHandlerError("messageCreate", e));
    });

    // Edits/deletes in ticket threads mirror to Intercom as appended
    // correction parts (Intercom has no part-edit API). A customer deleting a
    // leaked secret must not leave it silently frozen in the Intercom copy.
    this.client.on("messageUpdate", (_oldMessage, newMessage) => {
      this.handleMessageEdit(newMessage).catch((e) => this.reportHandlerError("messageUpdate", e));
    });

    this.client.on("messageDelete", (message) => {
      this.handleMessageDelete(message).catch((e) => this.reportHandlerError("messageDelete", e));
    });

    this.client.on("threadUpdate", (oldThread, newThread) => {
      this.handleThreadUpdate(oldThread, newThread).catch((e) => this.reportHandlerError("threadUpdate", e));
    });
  }

  // Outermost error boundary for Discord gateway handlers. Errors thrown inside
  // a withDiscordSpan wrapper were already captured there with full interaction
  // context: only log those; capture everything else.
  private reportHandlerError(event: string, e: unknown): void {
    if (wasCaptured(e)) {
      this.discordLog.warn("handler failed (captured in span)", {
        "discord.event": event,
        "error.message": e instanceof Error ? e.message : String(e),
      });
    } else {
      this.discordLog.error("handler crashed", e, { "discord.event": event });
    }
  }

  // A member left the guild: close out every open ticket they own.
  private async handleMemberLeave(member: GuildMember | PartialGuildMember): Promise<void> {
    const closingTag = this.settingsStore.closingTag();
    if (!closingTag) return;

    const tickets = await this.ticketStore.listOpenByCustomerId(member.id);
    if (tickets.length === 0) return;
    await withDiscordSpan(
      {
        op: "discord.event",
        name: "member.leave_cleanup",
        userId: member.id,
        guildId: member.guild?.id,
        attributes: { "tickets.count": tickets.length },
      },
      () => this.closeTicketsForLeaver(member, tickets, closingTag)
    );
  }

  private async closeTicketsForLeaver(
    member: GuildMember | PartialGuildMember,
    tickets: TicketWithTag[],
    closingTag: StatusTag
  ): Promise<void> {
    const MEMBER_LEFT_NOTE = "Closed automatically. The customer left the Discord server.";
    for (const ticket of tickets) {
      const channel = await this.client.channels.fetch(ticket.threadId).catch(() => null);
      if (channel?.isThread()) {
        await this.statusService.applyStatus(channel as ThreadChannel, ticket, closingTag, {
          actorName: "System (member left)",
          silent: true,
        });
      } else {
        // Thread is gone/unreachable: still reconcile the DB. This path bypasses
        // StatusService, so the Intercom push needs its own hook.
        await this.ticketStore.close(ticket.threadId).catch(() => {});
        safe(
          this.intercomSync.onStatusChanged(ticket.threadId, ticket.statusTag ?? null, closingTag, "System (member left)"),
          "intercom-sync",
          { "ticket.thread_id": ticket.threadId, "sync.event": "status_changed" }
        );
      }
      // WHY the close happened, for agents reading the Intercom inbox; the
      // thread itself stays silent (the customer is gone; no notice, no CSAT).
      safe(this.intercomSync.onTicketNote(ticket.threadId, MEMBER_LEFT_NOTE), "intercom-sync", {
        "ticket.thread_id": ticket.threadId,
        "sync.event": "member_left_note",
      });
    }
  }

  // ---- Ticket blocks ----

  // Getting a block role closes the member's open tickets, losing it reopens the
  // tickets the block closed. Only role changes count: picking a role in
  // /config closes nothing by itself.
  private async handleMemberBlockChange(
    before: GuildMember | PartialGuildMember | null,
    member: GuildMember
  ): Promise<void> {
    const blockRoleIds = this.settingsStore.ticketBlockRoleIds();
    if (blockRoleIds.length === 0 || member.user.bot) return;
    // Role ids are global, so a guild holding none of the block roles is not the
    // support server, and an "unblock" there must not reopen anything.
    if (!blockRoleIds.some((id) => member.guild.roles.cache.has(id))) return;

    const after = this.isMemberTicketBlocked(member, blockRoleIds);
    const prior = before && !before.partial ? this.isMemberTicketBlocked(before, blockRoleIds) : null;
    const roleJustAdded = prior === null && after ? await this.blockRoleJustAdded(member, blockRoleIds) : false;
    const transition = blockTransition(prior, after, roleJustAdded);
    if (transition === "none") return;

    if (transition === "block") {
      const closingTag = this.settingsStore.closingTag();
      if (!closingTag) return;
      const tickets = await this.ticketStore.listOpenByCustomerId(member.id);
      if (tickets.length === 0) return;
      await withDiscordSpan(
        {
          op: "discord.event",
          name: "member.ticket_block",
          userId: member.id,
          guildId: member.guild.id,
          attributes: { "tickets.count": tickets.length },
        },
        () => this.closeTicketsForBlocked(tickets, closingTag)
      );
      return;
    }

    const initialTag = this.settingsStore.initialTag();
    if (!initialTag) return;
    const tickets = await this.ticketStore.listBlockClosedByCustomerId(member.id);
    if (tickets.length === 0) return;
    await withDiscordSpan(
      {
        op: "discord.event",
        name: "member.ticket_unblock",
        userId: member.id,
        guildId: member.guild.id,
        attributes: { "tickets.count": tickets.length },
      },
      () => this.reopenTicketsForUnblocked(tickets, initialTag)
    );
  }

  private isMemberTicketBlocked(member: GuildMember, blockRoleIds: string[]): boolean {
    return isTicketBlocked(member.roles.cache.keys(), blockRoleIds, this.isStaffMember(member));
  }

  // An uncached member's update carries no earlier roles, so the audit log says
  // whether a block role was the change. Unreadable (no View Audit Log): treated
  // as not added, because closing tickets is the visible, disruptive side.
  private async blockRoleJustAdded(member: GuildMember, blockRoleIds: string[]): Promise<boolean> {
    // The audit entry can land a moment after the gateway event.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    try {
      const logs = await member.guild.fetchAuditLogs({ type: AuditLogEvent.MemberRoleUpdate, limit: 50 });
      return auditShowsBlockRoleAdded(logs.entries.values(), member.id, blockRoleIds, Date.now());
    } catch (error) {
      this.discordLog.warn("ticket block: could not read audit log, leaving open tickets alone", {
        "discord.user_id": member.id,
        "error.message": error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  // Same shape as the member-leave close: silent (no notice, no CSAT), with an
  // Intercom note saying why. Each ticket is stamped first (single-winner), so
  // lifting the block reopens exactly these.
  private async closeTicketsForBlocked(tickets: TicketWithTag[], closingTag: StatusTag): Promise<void> {
    for (const ticket of tickets) {
      if (!(await this.ticketStore.claimBlockClose(ticket.threadId))) continue;
      try {
        const channel = await this.client.channels.fetch(ticket.threadId).catch(() => null);
        if (channel?.isThread()) {
          await this.statusService.applyStatus(channel as ThreadChannel, ticket, closingTag, {
            actorName: TICKET_BLOCK_ACTOR,
            silent: true,
          });
        } else {
          // Thread is gone/unreachable: still reconcile the DB, with the Intercom
          // push StatusService would have made.
          await this.ticketStore.close(ticket.threadId);
          safe(
            this.intercomSync.onStatusChanged(ticket.threadId, ticket.statusTag ?? null, closingTag, TICKET_BLOCK_ACTOR),
            "intercom-sync",
            { "ticket.thread_id": ticket.threadId, "sync.event": "status_changed" }
          );
        }
      } catch (error) {
        await this.ticketStore.releaseBlockClose(ticket.threadId).catch(() => {});
        this.discordLog.error("ticket block close failed", error, { "ticket.thread_id": ticket.threadId });
        continue;
      }
      safe(this.intercomSync.onTicketNote(ticket.threadId, TICKET_BLOCK_CLOSE_NOTE), "intercom-sync", {
        "ticket.thread_id": ticket.threadId,
        "sync.event": "ticket_block_note",
      });
    }
  }

  // Reopens to the initial status, silently, with an Intercom note. A ticket
  // whose thread is gone can't be reopened: its stamp is just dropped.
  private async reopenTicketsForUnblocked(tickets: TicketWithTag[], initialTag: StatusTag): Promise<void> {
    for (const ticket of tickets) {
      if (!(await this.ticketStore.releaseBlockClose(ticket.threadId))) continue;
      const channel = await this.client.channels.fetch(ticket.threadId).catch(() => null);
      if (!channel?.isThread()) continue;
      await this.statusService.applyStatus(channel as ThreadChannel, ticket, initialTag, {
        actorName: TICKET_UNBLOCK_ACTOR,
        silent: true,
      });
      safe(this.intercomSync.onTicketNote(ticket.threadId, TICKET_UNBLOCK_REOPEN_NOTE), "intercom-sync", {
        "ticket.thread_id": ticket.threadId,
        "sync.event": "ticket_unblock_note",
      });
    }
  }

  // Reduces a discord.js message to the bridge shape (also used by the backfill
  // walker). Embed-only messages (historical AI answers, the "Your question"
  // embed) are flattened to text so they don't mirror as blanks. Mentions are
  // resolved to real names HERE: the renderer downstream only has generic
  // fallbacks (@user/@role/#channel).
  private toBridgeMessage(message: Message, member: GuildMember | null): BridgeSourceMessage {
    const embedText = message.embeds
      .map((e) => [e.title, e.description].filter(Boolean).join("\n"))
      .filter(Boolean)
      .join("\n\n");
    let content = message.content || embedText || "";
    content = content
      .replace(/<@!?(\d+)>/g, (m, id) => {
        const user = message.mentions.users.get(id);
        const mentionedMember = message.mentions.members?.get(id);
        return user ? `@${mentionedMember?.displayName ?? user.displayName ?? user.username}` : m;
      })
      .replace(/<@&(\d+)>/g, (m, id) => {
        const role = message.mentions.roles.get(id);
        return role ? `@${role.name}` : m;
      })
      .replace(/<#(\d+)>/g, (m, id) => {
        const channel = message.mentions.channels.get(id);
        return channel && "name" in channel && channel.name ? `#${channel.name}` : m;
      });
    return {
      discordMessageId: message.id,
      authorId: message.author.id,
      authorName: member?.displayName ?? message.author.displayName ?? message.author.username,
      authorIsBot: message.author.bot,
      content,
      attachments: message.attachments.map((a) => ({
        url: a.url,
        filename: a.name ?? "attachment",
        size: a.size,
      })),
      createdAt: message.createdAt,
    };
  }

  // Human messages in tracked ticket threads drive two things:
  // 1. the first support reply stamps firstResponseAt (response-time metrics),
  // 2. a customer reply to a Resolved ticket reopens it to the initial status.
  // Guards stay unspanned so ordinary server chatter costs nothing; only
  // messages that belong to a tracked ticket become transactions.
  private async handleMessage(message: Message): Promise<void> {
    if (message.author.bot) return;
    if (!message.channel.isThread()) return;

    const ticket = await this.ticketStore.getByThreadId(message.channelId);
    if (!ticket) return;

    await withDiscordSpan(
      {
        op: "discord.message",
        name: "ticket.message",
        userId: message.author.id,
        username: message.author.username,
        guildId: message.guildId,
        channelId: message.channelId,
        attributes: { "ticket.thread_id": ticket.threadId },
      },
      () => this.processTicketMessage(message, ticket)
    );
  }

  // Human edit in a tracked ticket thread → appended "✏️ edited" part in
  // Intercom. editedAt gate: Discord also fires messageUpdate for embed/link-
  // preview attachment with unchanged content; those carry no editedTimestamp.
  private async handleMessageEdit(newMessage: Message | PartialMessage): Promise<void> {
    const message = newMessage.partial ? await newMessage.fetch().catch(() => null) : newMessage;
    if (!message || message.author.bot) return;
    if (!message.editedAt) return;
    if (!message.channel.isThread()) return;
    const ticket = await this.ticketStore.getByThreadId(message.channelId);
    if (!ticket) return;

    const member = message.member ?? (await message.guild?.members.fetch(message.author.id).catch(() => null)) ?? null;
    const isStaff = !!member && this.isStaffMember(member);
    safe(
      this.intercomSync.onMessageEdited(ticket, this.toBridgeMessage(message, member), isStaff, message.editedAt.toISOString()),
      "intercom-sync",
      { "ticket.thread_id": ticket.threadId, "sync.event": "message_edited" }
    );
  }

  // Human delete in a tracked ticket thread → appended "🗑️ deleted" part.
  // Deleted messages can't be fetched; partials still carry id + channel; an
  // unknown author is safe because the executor only mirrors deletions of
  // messages its delivery ledger confirms were mirrored (bot messages never
  // carry their Discord id there).
  private async handleMessageDelete(message: Message | PartialMessage): Promise<void> {
    if (message.author?.bot) return;
    if (!message.channel.isThread()) return;
    const ticket = await this.ticketStore.getByThreadId(message.channelId);
    if (!ticket) return;

    const author = message.author
      ? {
          id: message.author.id,
          name: message.member?.displayName ?? message.author.displayName ?? message.author.username,
        }
      : null;
    safe(this.intercomSync.onMessageDeleted(ticket, message.id, author), "intercom-sync", {
      "ticket.thread_id": ticket.threadId,
      "sync.event": "message_deleted",
    });
  }

  private async processTicketMessage(message: Message, ticket: TicketWithTag): Promise<void> {
    // Mirror every human message to Intercom (before the early returns below:
    // chatter in closed tickets must mirror too). Fire-and-forget: an Intercom
    // problem never touches the Discord flow.
    const member = message.member ?? (await message.guild?.members.fetch(message.author.id).catch(() => null)) ?? null;
    const isStaff = !!member && this.isStaffMember(member);
    if (await this.isRefundFlipCandidate(ticket, message)) {
      // Discord-only refund ticket + the customer typed: flip it to mirrored
      // (ensure → context note → transcript → this message).
      safe(
        this.intercomSync
          .flipRefundTicket(ticket, this.toBridgeMessage(message, member), () =>
            this.fetchAllThreadMessages(message.channel as ThreadChannel)
          )
          .then((result) => {
            if (result === "flipped") {
              void this.audit.log({
                title: "🔀 Refund ticket flipped to Intercom",
                severity: "info",
                actor: "Automatic",
                threadId: ticket.threadId,
                fields: [{ name: "Trigger", value: "Customer sent a typed message", inline: false }],
              });
            }
          }),
        "intercom-sync",
        { "ticket.thread_id": ticket.threadId, "sync.event": "refund_flip" }
      );
    } else {
      safe(this.intercomSync.onHumanMessage(ticket, this.toBridgeMessage(message, member), isStaff), "intercom-sync", {
        "ticket.thread_id": ticket.threadId,
        "sync.event": "human_message",
      });
    }

    // Nudge the ticket workflow (re-close deadline push, retention
    // freshness) whenever Temporal is configured; a paused worker just
    // processes the parked signals on resume. The DB stamps below stay:
    // they are the rehydration source when a completed workflow restarts.
    if (this.temporalProducers?.routable()) {
      void this.temporalProducers
        .humanMessage(ticket.threadId, {
          atMs: message.createdTimestamp,
          isCustomer: message.author.id === ticket.customerId,
          isStaff,
        })
        .catch(() => {});
    }

    // SLA manager: customer messages re-run the rules (keyword rules, reopen
    // scenarios, and the refund exempt→mirrored flip: this same message
    // triggered the flip above, and the FIFO outbox delivers the "sla" event
    // after the flip's ensure).
    if (message.author.id === ticket.customerId) {
      void this.slaService?.onTicketTrigger(ticket.threadId, "customer_reply");
    }

    // Activity in a Closed ticket (staff can post into locked threads; posting un-archives
    // them): don't reopen, just re-close after 30 quiet minutes. Every message, customer
    // or support, pushes the deadline back.
    if (ticket.closed && ticket.statusTag?.closesThread) {
      await this.ticketStore.scheduleReclose(ticket.threadId, new Date(Date.now() + RECLOSE_DELAY_MS));
      return;
    }

    // Customer-responded state (bridged): the customer's message moves the Intercom
    // ticket into the configured state, a staff reply moves it back. Queued behind this
    // message's mirror; the base is the status BEFORE the reply flip below.
    const isCustomer = message.author.id === ticket.customerId;
    if (!ticket.closed && (isCustomer || isStaff)) {
      safe(
        this.intercomSync.onReplyState(
          ticket.threadId,
          isCustomer ? { kind: "customer", baseTagId: ticket.statusTagId } : { kind: "agent" }
        ),
        "intercom-sync",
        { "ticket.thread_id": ticket.threadId, "sync.event": "reply_state" }
      );
    }

    // The customer answered a Waiting-for-Customer ticket: move it back into the team's
    // active queue instead of idling until a reminder fires. Preferred destination is
    // the configured customer-reply target tag (default "Waiting for Developer", set via
    // /config → Tags); when none is configured (or it's unusable) fall back to the status
    // the ticket had before, and finally to the initial status.
    if (
      !ticket.closed &&
      ticket.statusTag?.reminderTarget === "CUSTOMER" &&
      !ticket.statusTag.closesThread &&
      message.author.id === ticket.customerId
    ) {
      const usable = (t: StatusTag | undefined): t is StatusTag =>
        !!t && !t.closesThread && t.reminderTarget !== "CUSTOMER";
      const replyTarget = this.settingsStore.customerReplyTarget();
      const prevTag = ticket.prevStatusTagId ? this.settingsStore.tagById(ticket.prevStatusTagId) : undefined;
      const target = usable(replyTarget) ? replyTarget : usable(prevTag) ? prevTag : this.settingsStore.initialTag();
      if (target && target.id !== ticket.statusTagId) {
        await this.statusService.applyStatus(message.channel as ThreadChannel, ticket, target, {
          actorName: CUSTOMER_REPLY_ACTOR,
        });
      }
    }
  }

  // Refund-flip trigger: the ticket's CUSTOMER (never staff: user decision),
  // a non-empty TYPED text (attachment-only doesn't count), an open
  // refund-shaped ticket, bridge enabled. Two true-branches: the normal
  // exempt→flip, and the crash-heal retrigger (exemption lifted but the
  // transcript enqueue never happened: process died between lift and
  // enqueue). The category/question check short-circuits everything else, so
  // the two DB probes only ever run inside that tiny crash-heal window.
  private async isRefundFlipCandidate(ticket: TicketWithTag, message: Message): Promise<boolean> {
    if (ticket.categoryId !== "billing" || ticket.question !== "Refund request") return false;
    if (ticket.closed) return false;
    if (!ticket.customerId || message.author.id !== ticket.customerId) return false;
    if (!message.content.trim()) return false;
    if (!this.intercomSync.enabled()) return false;
    if (isIntercomExempt(ticket)) return true;
    return (
      ticket.intercomExemptLiftedAt != null &&
      !(await this.intercomStore.getLink(ticket.threadId)) &&
      !(await this.intercomStore.hasBackfillClaim(ticket.threadId))
    );
  }

  // A thread was manually locked/archived in Discord: mirror it as a status change.
  private async handleThreadUpdate(oldThread: ThreadChannel, newThread: ThreadChannel): Promise<void> {
    if (newThread.parentId !== this.settingsStore.threadsChannelId()) return;

    const ticket = await this.ticketStore.getByThreadId(newThread.id);
    if (!ticket) return;

    // Only react to flags being newly set, not cleared (reopen is handled elsewhere).
    const newlyLocked = !oldThread.locked && newThread.locked;
    const newlyArchived = !oldThread.archived && newThread.archived;
    if (!newlyLocked && !newlyArchived) return;

    // Open or closed only (the resolved state is gone): any manual lock or
    // archive reconciles to the closing tag.
    const target = this.settingsStore.closingTag();
    if (!target) return;

    // Idempotency backstop: applyStatus persists the status BEFORE it locks/archives, so
    // the bot's own edits re-fire this event already at the target status: skip them.
    if (ticket.statusTagId === target.id) return;

    await withDiscordSpan(
      {
        op: "discord.event",
        name: "thread.manual_close",
        guildId: newThread.guildId,
        channelId: newThread.id,
        attributes: { "ticket.thread_id": ticket.threadId },
      },
      async () => {
        // Only act on actions a human performed. The audit log lets us ignore the bot's own
        // edits and Discord's inactivity auto-archive (which writes no audit entry).
        try {
          const logs = await newThread.guild.fetchAuditLogs({
            type: AuditLogEvent.ThreadUpdate,
            limit: 5,
          });
          const entry = logs.entries.find((e) => e.target?.id === newThread.id);
          if (!entry) return; // auto-archive / no record → not a manual action
          if (entry.executorId === this.client.user?.id) return; // the bot itself
        } catch (error) {
          // Missing "View Audit Log" permission (or transient failure): skip rather than
          // misfire on inactivity auto-archives.
          this.discordLog.warn("threadUpdate: could not read audit log, skipping status sync", {
            "ticket.thread_id": ticket.threadId,
            "error.message": error instanceof Error ? error.message : String(error),
          });
          return;
        }

        await this.statusService.applyStatus(newThread, ticket, target, {
          actorName: "Manual thread action",
        });
      }
    );
  }

  // Root span + isolation scope per interaction: every command, button, select
  // and modal becomes a transaction carrying the acting Discord user, with all
  // downstream work (prisma, fetch, gen_ai, Stripe MCP) nested underneath.
  private interactionSpanCtx(interaction: Interaction): DiscordSpanCtx {
    const base = {
      userId: interaction.user?.id,
      username: interaction.user?.username,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
    };
    if (interaction.isChatInputCommand()) {
      const sub = interaction.options.getSubcommand(false);
      return {
        ...base,
        op: "discord.command",
        name: `/${interaction.commandName}${sub ? ` ${sub}` : ""}`,
        attributes: { "discord.command": interaction.commandName, ...(sub ? { "discord.subcommand": sub } : {}) },
      };
    }
    if (interaction.isAutocomplete()) {
      return { ...base, op: "discord.autocomplete", name: `autocomplete /${interaction.commandName}` };
    }
    if (interaction.isButton()) {
      const id = normalizeCustomId(interaction.customId);
      return { ...base, op: "discord.button", name: `button ${id}`, attributes: { "discord.custom_id": id } };
    }
    if (interaction.isModalSubmit()) {
      const id = normalizeCustomId(interaction.customId);
      return { ...base, op: "discord.modal", name: `modal ${id}`, attributes: { "discord.custom_id": id } };
    }
    if (interaction.isAnySelectMenu()) {
      const id = normalizeCustomId(interaction.customId);
      return {
        ...base,
        op: "discord.select",
        name: `select ${id}`,
        attributes: { "discord.custom_id": id, "discord.values_count": interaction.values?.length ?? 0 },
      };
    }
    return { ...base, op: "discord.event", name: "interaction other" };
  }

  private async handleInteraction(interaction: Interaction): Promise<void> {
    await withDiscordSpan(this.interactionSpanCtx(interaction), async () => {
      if (interaction.isChatInputCommand()) {
        await this.handleCommand(interaction);
      } else if (interaction.isAutocomplete()) {
        await this.handleAutocomplete(interaction);
      } else if (interaction.isButton()) {
        await this.handleButton(interaction);
      } else if (interaction.isStringSelectMenu()) {
        await this.handleSelectMenu(interaction);
      } else if (interaction.isRoleSelectMenu()) {
        await this.handleRoleSelect(interaction);
      } else if (interaction.isChannelSelectMenu()) {
        await this.handleChannelSelect(interaction);
      } else if (interaction.isUserSelectMenu()) {
        // Only /billing uses user-select menus so far.
        if (interaction.customId.startsWith("billadmin_")) {
          await this.billingAdmin.handleUserSelect(interaction);
        }
      } else if (interaction.isModalSubmit()) {
        await this.handleModal(interaction);
      }
    });
  }

  // Agent ticket-management commands live in Intercom now (agent-rip); the
  // surviving commands are the customer entry point, admin config, and the
  // Stripe-side staff tooling Intercom doesn't cover.
  private async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (interaction.commandName === "setup") {
      await this.postSupportPanel(interaction);
    } else if (interaction.commandName === "config") {
      await this.handleConfigCommand(interaction);
    } else if (interaction.commandName === "search-tickets") {
      await this.handleSearchTicketsCommand(interaction);
    } else if (interaction.commandName === "charge") {
      await this.handleChargeCommand(interaction);
    } else if (interaction.commandName === "billing") {
      await this.billingAdmin.handleCommand(interaction);
    } else if (interaction.commandName === "intercom") {
      await this.intercomAdmin?.handleCommand(interaction);
    } else if (interaction.commandName === "debug-attribute") {
      await this.handleDebugAttributeCommand(interaction);
    } else if (interaction.commandName === "postiz") {
      await this.handlePostizCommand(interaction);
    } else if (interaction.commandName === "email") {
      await this.emailCommand.handleCommand(interaction);
    } else if (interaction.commandName === "ticket") {
      await this.ticketCommand.handleCommand(interaction);
    } else if (interaction.commandName === "support") {
      if (!(await this.requireSupportOrAdmin(interaction))) return;
      if (!this.supportDiscord) {
        await interaction.reply({ content: "The support dashboard is not available on this instance.", flags: 64 });
        return;
      }
      await this.supportDiscord.handleCommand(interaction);
    }
  }

  // ---- /postiz: account lookup + that account's recent Sentry errors ----
  //
  // Admin-only: a lookup exposes a customer's email, organization and plan,
  // and the error list exposes what they hit in the product. Assume the
  // invoker is hostile, so registration alone is not the gate.
  private async handlePostizCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.isAdmin(interaction)) {
      await interaction.reply({
        embeds: [makeEmbed("Administrator permission is required for /postiz.", COLORS.danger)],
        flags: 64,
      });
      return;
    }
    const identity = this.postizIdentity;
    if (!identity) {
      await interaction.reply({
        embeds: [makeEmbed("The Postiz lookup is not available on this instance.", COLORS.warn)],
        flags: 64,
      });
      return;
    }

    await interaction.deferReply({ flags: 64 });
    const query = (interaction.options.getString("query", true) ?? "").trim();

    let result;
    try {
      result = await identity.search(query);
    } catch (e) {
      // A refused query is operator input, so it is reported verbatim rather
      // than logged as a failure.
      await interaction.editReply({
        embeds: [makeEmbed(e instanceof Error ? e.message : String(e), COLORS.warn)],
      });
      return;
    }
    if (!result) {
      await interaction.editReply({
        embeds: [makeEmbed("The Postiz lookup is off or not configured. Set it up in /config → Integrations.", COLORS.warn)],
      });
      return;
    }
    if (result.accounts.length === 0) {
      await interaction.editReply({ embeds: [makeEmbed(`No Postiz account matches \`${query}\`.`, COLORS.neutral)] });
      return;
    }

    if (interaction.options.getSubcommand() === "errors") {
      await this.replyPostizErrors(interaction, result.accounts[0], result.accounts.length);
      return;
    }
    await this.replyPostizLookup(interaction, result, query);
  }

  private async replyPostizLookup(
    interaction: ChatInputCommandInteraction,
    result: { accounts: PostizAccount[]; capped: boolean; matched: number },
    query: string
  ): Promise<void> {
    // The platform's endpoint has no limit of its own, so the client caps the
    // list; say so rather than presenting a truncated list as complete.
    const shown = result.accounts.slice(0, 10);
    const lines = shown.map((a) => {
      const org = a.orgName ? `${a.orgName} (\`${a.orgId}\`)` : `\`${a.orgId}\``;
      return [
        `**${a.email ?? a.name ?? a.userId}**`,
        `user \`${a.userId}\` · ${a.role ?? "role unknown"}`,
        `org ${org} · plan ${a.tier ?? "none"}`,
      ].join("\n");
    });
    const more =
      result.matched > shown.length
        ? `\n\nShowing ${shown.length} of ${result.matched}${result.capped ? "+" : ""} matches. Narrow the search to see the rest.`
        : "";
    await interaction.editReply({
      embeds: [makeEmbed(`**Postiz accounts matching \`${query}\`**\n\n${lines.join("\n\n")}${more}`, COLORS.brand)],
    });
  }

  private async replyPostizErrors(
    interaction: ChatInputCommandInteraction,
    account: PostizAccount,
    matchCount: number
  ): Promise<void> {
    if (matchCount > 1) {
      await interaction.editReply({
        embeds: [
          makeEmbed(
            `That search matches ${matchCount} accounts. Narrow it to one before asking for errors.`,
            COLORS.warn
          ),
        ],
      });
      return;
    }
    const sentry = this.sentryFeedbackClient;
    if (!sentry || !this.settingsStore.sentryOrgSlug() || !this.settingsStore.sentryReadToken()) {
      await interaction.editReply({
        embeds: [makeEmbed("Sentry reads are not configured, so errors cannot be listed.", COLORS.warn)],
      });
      return;
    }

    const days = Math.min(Math.max(interaction.options.getInteger("days") ?? 7, 1), 30);
    const until = new Date();
    const since = new Date(until.getTime() - days * 24 * 60 * 60 * 1000);

    try {
      // The organization tag catches everyone in the org, which is usually
      // what a support question is really about; the user tag narrows it when
      // only that person is affected.
      const issues = await sentry.searchIssuesByIdentity({
        key: IDENTITY_TAGS.orgId,
        value: account.orgId,
        sinceIso: since.toISOString(),
        untilIso: until.toISOString(),
        limit: 10,
      });
      if (issues.length === 0) {
        await interaction.editReply({
          embeds: [
            makeEmbed(
              `No Sentry issues for organization \`${account.orgId}\` in the last ${days} day(s).`,
              COLORS.neutral
            ),
          ],
        });
        return;
      }
      const lines = issues.slice(0, 10).map((i) => {
        const title = (i.title ?? "untitled").slice(0, 120);
        const when = `<t:${Math.floor(new Date(i.firstSeen).getTime() / 1000)}:R>`;
        const link = i.permalink ? `[${i.shortId ?? "open"}](${i.permalink})` : (i.shortId ?? "");
        return `• ${title}\n  ${link} · first seen ${when}`;
      });
      await interaction.editReply({
        embeds: [
          makeEmbed(
            `**Recent Sentry issues · ${account.email ?? account.userId}**\norg \`${account.orgId}\` · last ${days} day(s)\n\n${lines.join("\n")}`,
            COLORS.brand
          ),
        ],
      });
    } catch (e) {
      log.child("postiz").warn("postiz errors lookup failed", {
        "postiz.org_id": account.orgId,
        "error.message": e instanceof Error ? e.message : String(e),
      });
      await interaction.editReply({
        embeds: [makeEmbed("Sentry did not answer. Try again in a moment.", COLORS.danger)],
      });
    }
  }

  // ---- /debug-attribute: write one conversation custom attribute straight
  // into Intercom, for debugging attribute-driven behaviour (SLA rules, ticket
  // mirrors) without waiting for the automation that normally sets it. ----

  private async handleDebugAttributeCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    // default_member_permissions only HIDES the command; a channel override can
    // still surface it, and this writes to production Intercom data.
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
      return;
    }

    const rawName = interaction.options.getString("name", true);
    const rawValue = interaction.options.getString("value", true);
    const explicitConversationId = interaction.options.getString("conversation_id")?.trim() || null;

    await interaction.deferReply({ flags: 64 });

    // Target: an explicit conversation id, else the one bridged to this thread.
    let conversationId = explicitConversationId;
    if (!conversationId) {
      const link = await this.intercomStore.getLink(interaction.channelId);
      if (!link) {
        await interaction.editReply({
          embeds: [
            makeEmbed(
              "This channel has no bridged Intercom conversation. Run it inside a ticket thread, or pass `conversation_id`.",
              COLORS.warn
            ),
          ],
        });
        return;
      }
      conversationId = link.conversationId;
    }

    try {
      const defs = await this.intercomClient.listConversationDataAttributesCached();
      const resolved = resolveConversationAttribute(defs, rawName);
      if (!resolved.ok) {
        await interaction.editReply({ embeds: [makeEmbed(resolved.error, COLORS.warn)] });
        return;
      }

      const coerced = coerceConversationAttributeValue(resolved.def.dataType, rawValue);
      if (!coerced.ok) {
        await interaction.editReply({
          embeds: [makeEmbed(`${coerced.error} \`${resolved.def.name}\` is a \`${resolved.def.dataType ?? "text"}\` attribute.`, COLORS.warn)],
        });
        return;
      }

      await this.intercomClient.setConversationAttributes(conversationId, { [resolved.def.name]: coerced.value });

      // Read back what Intercom actually stored: the PUT accepts values it then
      // coerces or drops, so echoing the input alone can lie.
      const facts = await this.intercomClient.getConversationSlaFacts(conversationId).catch(() => null);
      const stored = facts ? formatStoredAttributeValue(facts.customAttributes[resolved.def.name], resolved.def.dataType) : null;

      void this.audit.log({
        title: "🧪 Conversation attribute set",
        severity: "warn",
        actor: interaction.user.displayName,
        actorIconUrl: interaction.user.displayAvatarURL(),
        description: `Manual \`/debug-attribute\` write on conversation \`${conversationId}\`.`,
        fields: [
          { name: "Attribute", value: `${resolved.def.name} (${resolved.def.dataType ?? "text"})`, inline: true },
          { name: "Value", value: coerced.display, inline: true },
        ],
      });

      await interaction.editReply({
        embeds: [
          makeEmbed(
            [
              `Set **${resolved.def.name}** (\`${resolved.def.dataType ?? "text"}\`) on conversation \`${conversationId}\`.`,
              `**Sent:** ${coerced.display}`,
              `**Now stored:** ${stored ?? "_read-back failed; the write itself succeeded_"}`,
            ].join("\n"),
            COLORS.success
          ),
        ],
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.discordLog.error("debug-attribute write failed", e, { "intercom.conversation_id": conversationId });
      await interaction.editReply({ embeds: [makeEmbed(`Intercom rejected the write: ${message}`, COLORS.danger)] });
    }
  }

  // ---- /charge: staff resolution of guardrail-blocked self-service refunds ----

  private async handleChargeCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = await this.requireSupportOrAdmin(interaction);
    if (!member) return;

    const billing = this.getBillingCategory();
    if (interaction.options.getSubcommand() === "approve") {
      await billing.approveBlockedCharge(interaction, member);
    } else {
      await billing.denyBlockedCharge(interaction, member);
    }
  }

  // ---- /search-tickets (kept per user decision: cross-ticket lookup by
  // billing ids/text is still useful from Discord even with agents in
  // Intercom) ----

  // Live autocomplete for the status filter (runtime-configurable tags).
  private async handleAutocomplete(interaction: AutocompleteInteraction): Promise<void> {
    const focused = interaction.options.getFocused(true);
    if (interaction.commandName === "search-tickets" && focused.name === "status") {
      const query = focused.value.toLowerCase();
      const tags = this.settingsStore
        .tags()
        .filter((t) => !query || t.label.toLowerCase().includes(query))
        .slice(0, 25)
        .map((t) => ({ name: `${t.emoji} ${t.label}`, value: t.id }));
      await interaction.respond(tags).catch(() => {});
      return;
    }
    // /debug-attribute name: the live conversation-attribute definitions, so
    // the write can't miss on a typo. Archived ones are not offered.
    if (interaction.commandName === "debug-attribute" && focused.name === "name") {
      const query = focused.value.toLowerCase();
      const defs = await this.intercomClient.listConversationDataAttributesCached().catch(() => []);
      const options = defs
        .filter((d) => !d.archived && (!query || d.name.toLowerCase().includes(query)))
        .slice(0, 25)
        .map((d) => ({ name: `${d.name} (${d.dataType ?? "text"})`.slice(0, 100), value: d.name.slice(0, 100) }));
      await interaction.respond(options).catch(() => {});
      return;
    }
    await interaction.respond([]).catch(() => {});
  }

  private async handleSearchTicketsCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    const member = await this.requireSupportOrAdmin(interaction);
    if (!member) return;

    await interaction.deferReply({ flags: 64 });

    const type = interaction.options.getString("type");
    const statusTagId = interaction.options.getString("status");
    const state = interaction.options.getString("state");
    const user = interaction.options.getUser("user");
    const postizId = interaction.options.getString("postiz_id");
    const stripeId = interaction.options.getString("stripe_id");
    const text = interaction.options.getString("text");
    const openedAfterRaw = interaction.options.getString("opened_after");
    const openedBeforeRaw = interaction.options.getString("opened_before");

    // Date filters: YYYY-MM-DD, interpreted as UTC days; opened_before includes that whole day.
    const parseDay = (raw: string): Date | null => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
      const date = new Date(`${raw}T00:00:00Z`);
      return Number.isNaN(date.getTime()) ? null : date;
    };
    let createdAfter: Date | undefined;
    let createdBefore: Date | undefined;
    if (openedAfterRaw) {
      const parsed = parseDay(openedAfterRaw.trim());
      if (!parsed) {
        await interaction.editReply({ embeds: [makeEmbed("`opened_after` must be a valid date like `2026-06-15`.", COLORS.warn)] });
        return;
      }
      createdAfter = parsed;
    }
    if (openedBeforeRaw) {
      const parsed = parseDay(openedBeforeRaw.trim());
      if (!parsed) {
        await interaction.editReply({ embeds: [makeEmbed("`opened_before` must be a valid date like `2026-06-15`.", COLORS.warn)] });
        return;
      }
      createdBefore = new Date(parsed.getTime() + 24 * 60 * 60 * 1000);
    }

    // Resolve the identity filters (Discord user / Postiz id / Stripe id) into a single
    // customerId allow-list by intersecting each provided filter's set of Discord ids.
    const idConstraints: string[][] = [];
    if (user) idConstraints.push([user.id]);
    if (stripeId) idConstraints.push(await this.sessionStore.findDiscordIdsByStripeId(stripeId));

    let customerIds: string[] | undefined;
    if (idConstraints.length > 0) {
      customerIds = [...new Set(idConstraints.reduce((acc, ids) => acc.filter((id) => ids.includes(id))))];
    }

    // postiz_id accepts a Postiz user id, an organization id, or an email
    // address. The Discord-link path only knows people who linked their
    // account, so the identity stamped on the ticket is searched alongside it,
    // and an email is resolved through the platform first.
    let postizMatch: TicketSearchFilters["postizMatch"];
    if (postizId) {
      const term = postizId.trim();
      const userIds = new Set<string>();
      const orgIds = new Set<string>();
      // A bare id is usable as either without a lookup.
      userIds.add(term);
      orgIds.add(term);
      const account = await this.postizIdentity?.resolve(term).catch(() => null);
      if (account) {
        userIds.add(account.userId);
        orgIds.add(account.orgId);
      }
      postizMatch = {
        discordIds: await this.sessionStore.findDiscordIdsByPostizId(account?.userId ?? term),
        userIds: [...userIds],
        orgIds: [...orgIds],
      };
    }

    const filters: TicketSearchFilters = {
      categoryId: type ?? undefined,
      statusTagId: statusTagId ?? undefined,
      closed: state === "open" ? false : state === "closed" ? true : undefined,
      customerIds,
      postizMatch,
      text: text?.trim() || undefined,
      createdAfter,
      createdBefore,
    };

    const token = interaction.id;
    this.pruneSearchSessions();
    this.searchSessions.set(token, { filters, ownerUserId: interaction.user.id, createdAt: Date.now() });

    const { embed, components } = await this.buildSearchResult(filters, 0, token);
    await interaction.editReply({ embeds: [embed], components });
  }

  // Builds one page of results (shared by the command and the pagination buttons).
  private async buildSearchResult(
    filters: TicketSearchFilters,
    page: number,
    token: string
  ): Promise<{ embed: EmbedBuilder; components: ActionRowBuilder<ButtonBuilder>[] }> {
    const pageSize = 10;

    // An identity filter that resolved to nobody → no possible matches.
    if (filters.customerIds && filters.customerIds.length === 0) {
      return {
        embed: makeEmbed("No users match that Discord user / Stripe ID.", COLORS.warn),
        components: [],
      };
    }

    const { tickets, total } = await this.ticketStore.search(filters, page, pageSize);
    if (total === 0) {
      return { embed: makeEmbed("No tickets match those filters.", COLORS.neutral), components: [] };
    }

    const totalPages = Math.ceil(total / pageSize);

    // Resolve the Postiz/Stripe columns and category labels for just this page.
    const customerIds = tickets.map((t) => t.customerId).filter((id): id is string => !!id);
    const sessions = await this.sessionStore.listByDiscordIds(customerIds);
    const sessionByDiscordId = new Map(sessions.map((s) => [s.discordUserId, s]));
    const categoryLabels = new Map(this.categoryRegistry.getAll().map((c) => [c.id, c.label]));

    const lines = tickets.map((t) => {
      const status = t.statusTag ? `${t.statusTag.emoji} ${t.statusTag.label}` : "N/A";
      const category = t.categoryId ? categoryLabels.get(t.categoryId) ?? t.categoryId : "N/A";
      const who = t.customerId ? `<@${t.customerId}>` : t.customerDisplayName ?? "unknown user";
      const session = t.customerId ? sessionByDiscordId.get(t.customerId) : undefined;
      // The identity stamped on the ticket wins: it is resolved from the
      // platform, whereas the session only knows self-linked accounts.
      const postizId2 = t.postizUserId ?? session?.postizUserId;
      const postiz = postizId2 ? ` · Postiz \`${postizId2}\`${t.postizTier ? ` (${t.postizTier})` : ""}` : "";
      const stripe = session?.stripeCustomerId ? ` · Stripe \`${session.stripeCustomerId}\`` : "";
      const created = `<t:${Math.floor(t.createdAt.getTime() / 1000)}:R>`;
      const closedMark = t.closed ? " · 🔒 closed" : "";
      // With a free-text filter active, show what actually matched.
      const snippet =
        filters.text && t.question
          ? `\n> ${t.question.replace(/\s+/g, " ").slice(0, 80)}${t.question.length > 80 ? "…" : ""}`
          : "";
      return `${status} · <#${t.threadId}> · ${category}\n${who}${postiz}${stripe} · ${created}${closedMark}${snippet}`;
    });

    const embed = new EmbedBuilder()
      .setTitle(`Ticket search: ${total} result${total === 1 ? "" : "s"}`)
      .setDescription(lines.join("\n\n").slice(0, 4096))
      .setColor(COLORS.brand)
      .setFooter({ text: `Page ${page + 1}/${totalPages}` });

    const components: ActionRowBuilder<ButtonBuilder>[] = [];
    if (totalPages > 1) {
      const prev = new ButtonBuilder()
        .setCustomId(`search_page:${token}:${page - 1}`)
        .setLabel("◀ Prev")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page <= 0);
      const next = new ButtonBuilder()
        .setCustomId(`search_page:${token}:${page + 1}`)
        .setLabel("Next ▶")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(page >= totalPages - 1);
      components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(prev, next));
    }

    return { embed, components };
  }

  private async handleSearchPage(interaction: ButtonInteraction): Promise<void> {
    const member = await this.requireSupportOrAdmin(interaction);
    if (!member) return;

    const [, token, pageStr] = interaction.customId.split(":");
    const stored = this.searchSessions.get(token);
    if (!stored) {
      await interaction.reply({
        embeds: [makeEmbed("This search has expired. Run /search-tickets again.", COLORS.warn)],
        flags: 64,
      });
      return;
    }
    if (stored.ownerUserId !== interaction.user.id) {
      await interaction.reply({
        embeds: [makeEmbed("Only the person who ran this search can page through it.", COLORS.danger)],
        flags: 64,
      });
      return;
    }

    const page = Number.parseInt(pageStr, 10);
    await interaction.deferUpdate();
    const { embed, components } = await this.buildSearchResult(stored.filters, page, token);
    await interaction.editReply({ embeds: [embed], components });
  }

  private pruneSearchSessions(): void {
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [token, state] of this.searchSessions) {
      if (state.createdAt < cutoff) this.searchSessions.delete(token);
    }
  }

  private async postSupportPanel(interaction: ChatInputCommandInteraction): Promise<void> {
    // Runtime authz: default_member_permissions only hides the command; a
    // channel-level permission override can still expose it, and the invoker is
    // hostile. Re-check like every sibling command.
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
      return;
    }
    const embed = new EmbedBuilder()
      .setTitle("Postiz Support")
      .setDescription("Need help? Click the button below to get started.")
      .setColor(0x5865f2);

    const startButton = new ButtonBuilder()
      .setCustomId("start_here")
      .setLabel("Start Here")
      .setStyle(ButtonStyle.Primary);

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(startButton);

    await interaction.reply({ embeds: [embed], components: [row] });
  }

  // Old messages permanently carry components of retired agent features:
  // answer them with a notice instead of Discord's generic "interaction
  // failed". (csat: and create_issue: stay live: legacy customer surfaces.)
  private static readonly DEAD_BUTTON_PREFIXES = [
    "feedback_yes:", // auto-answer "did this help?"
    "feedback_no:",
    "ai_draft_", // /ai draft post/discard
    "report_", // report drill-downs + pagers
    "setstatus_", // /status confirm/cancel
    "setpriority_", // /priority confirm/cancel
  ];

  private async handleButton(interaction: ButtonInteraction): Promise<void> {
    if (interaction.customId.startsWith("search_page:")) {
      await this.handleSearchPage(interaction);
      return;
    }

    if (DiscordBot.DEAD_BUTTON_PREFIXES.some((p) => interaction.customId.startsWith(p))) {
      await interaction.reply({
        embeds: [
          makeEmbed(
            "This button belongs to a retired bot feature; support now runs through the ticket thread itself.",
            COLORS.neutral
          ),
        ],
        flags: 64,
      });
      return;
    }

    // adminpanel_ and dashpanel_ are the web panels' entry buttons (a link to
    // the page). They run before config_ and billadmin_ so the entry buttons
    // route here.
    if (interaction.customId.startsWith("adminpanel_") || interaction.customId.startsWith("dashpanel_")) {
      await this.adminPanelDiscord?.handleButton(interaction);
      return;
    }

    if (interaction.customId.startsWith("config_")) {
      await this.handleConfigButton(interaction);
      return;
    }

    // emailcmd_ is the /email panel (Resend suppression lookups). It re-runs
    // the support/admin gate itself on every press.
    if (interaction.customId.startsWith(EMAIL_PREFIX)) {
      await this.emailCommand.handleButton(interaction);
      return;
    }

    // ticketcmd_ is the /ticket panel. It re-runs the support/admin gate (and
    // Administrator for Mirror to Intercom) itself on every press.
    if (interaction.customId.startsWith(TICKET_PREFIX)) {
      await this.ticketCommand.handleButton(interaction);
      return;
    }

    // billadmin_ is the /billing admin panel, distinct from the customer-facing
    // billing_ prefix owned by BillingCategory.
    if (interaction.customId.startsWith("billadmin_")) {
      await this.billingAdmin.handleButton(interaction);
      return;
    }

    // icadmin_ is the /intercom admin panel.
    if (interaction.customId.startsWith("icadmin_")) {
      await this.intercomAdmin?.handleButton(interaction);
      return;
    }

    if (interaction.customId.startsWith("csat:")) {
      await this.handleCsatRating(interaction);
      return;
    }

    if (interaction.customId.startsWith("create_issue:")) {
      await this.handleCreateIssue(interaction);
      return;
    }

    if (
      interaction.customId.startsWith("bill_disc_ok:") ||
      interaction.customId.startsWith("bill_disc_no:") ||
      interaction.customId.startsWith("bill_ref_ok:") ||
      interaction.customId.startsWith("bill_ref_no:")
    ) {
      const allowedUserId = interaction.customId.split(":")[1];
      if (interaction.user.id !== allowedUserId) {
        await interaction.reply({ embeds: [makeEmbed("Only the original requester can use this.", COLORS.danger)], flags: 64 });
        return;
      }
      const billing = this.getBillingCategory();
      if (interaction.customId.startsWith("bill_disc_ok:")) {
        await billing.handleAcceptDiscount(interaction);
      } else if (interaction.customId.startsWith("bill_disc_no:")) {
        await billing.handleDeclineDiscount(interaction);
      } else if (interaction.customId.startsWith("bill_ref_ok:")) {
        await billing.handleConfirmRefund(interaction);
      } else {
        await billing.handleCancelRefund(interaction);
      }
      return;
    }

    if (interaction.customId.startsWith("auth_logout:")) {
      const allowedUserId = interaction.customId.split(":")[1];
      if (interaction.user.id !== allowedUserId) {
        await interaction.reply({ embeds: [makeEmbed("Only the original requester can use this.", COLORS.danger)], flags: 64 });
        return;
      }
      await this.sessionStore.removeSession(interaction.user.id);
      await interaction.reply({ embeds: [makeEmbed("You've been logged out.", COLORS.success)], flags: 64 });
      return;
    }

    if (interaction.customId !== "start_here") return;

    // Ticket blocks are checked before the Postiz login, so a blocked member is
    // not sent through OAuth for nothing. Ticket creation checks again.
    const blocked = await this.ticketBlockReason(interaction.user.id, interaction.guild, "start");
    if (blocked) {
      await interaction.reply({ embeds: [makeEmbed(blocked, COLORS.warn)], flags: 64 });
      return;
    }

    // Not logged in → prompt login
    if (!(await this.sessionStore.isAuthenticated(interaction.user.id))) {
      const authUrl = await this.oauthManager.generateAuthUrl(
        interaction.user.id,
        interaction.channelId,
        interaction.token
      );

      const embed = new EmbedBuilder()
        .setTitle("Connect your Postiz account")
        .setDescription(
          `You need to log in first.\n\n[Click here to authenticate](${authUrl})\n\nOnce done, come back and click **Start Here** again.`
        )
        .setColor(0x5865f2)
        .setFooter({ text: "This link expires in 10 minutes." });

      await interaction.reply({ embeds: [embed], flags: 64 });
      return;
    }

    // Logged in → show category select menu + logout button
    const selectMenu = this.buildCategorySelectMenu();
    const selectRow = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu);

    const logoutButton = new ButtonBuilder()
      .setCustomId(`auth_logout:${interaction.user.id}`)
      .setLabel("Logout")
      .setEmoji("🚪")
      .setStyle(ButtonStyle.Danger);

    const buttonRow = new ActionRowBuilder<ButtonBuilder>().addComponents(logoutButton);

    await interaction.reply({ components: [selectRow, buttonRow], flags: 64 });
  }

  private getBillingCategory(): BillingCategory {
    return this.categoryRegistry.getAll().find((c) => c.id === "billing") as BillingCategory;
  }

  private buildCategorySelectMenu(): StringSelectMenuBuilder {
    return new StringSelectMenuBuilder()
      .setCustomId("category_select")
      .setPlaceholder("What do you need help with?")
      .addOptions(
        this.categoryRegistry.getAll().map((category) => ({
          label: category.label,
          value: category.id,
          description: category.description,
          emoji: category.emoji,
        }))
      );
  }

  private async getThreadsChannel(): Promise<TextChannel | null> {
    const channelId = this.settingsStore.threadsChannelId();
    if (!channelId) return null;
    const channel = await this.client.channels.fetch(channelId).catch(() => null);
    return channel instanceof TextChannel ? channel : null;
  }

  private buildTicketContext(category: BaseCategory): TicketContext {
    const initial = this.settingsStore.initialTag();
    return {
      guardTicketCreate: (userId, guild) => this.ticketCreationBlockReason(userId, guild),
      onTicketCreated: async (thread, customerId, displayName, question, opts) => {
        if (!initial) return;
        await this.ticketStore.create({
          threadId: thread.id,
          channelId: thread.parentId ?? thread.id,
          customerId,
          customerDisplayName: displayName,
          categoryId: category.id,
          statusTagId: initial.id,
          question: question ?? null,
          intercomExempt: opts?.intercomExempt ?? false,
        });
        log.child("ticket").info("ticket.created", {
          "ticket.thread_id": thread.id,
          "ticket.category": category.id,
          "ticket.customer_id": customerId,
          "ticket.has_question": !!question,
        });
        // Identity enrichment is deliberately not awaited into the creation
        // path: the platform lookup is a table scan on the far side, and a slow
        // or unreachable platform must never hold up opening a ticket. The
        // columns stay null until it lands, which is how every ticket already
        // reads today.
        void this.enrichTicketIdentity(thread.id, customerId);
        metricCount("tickets.created", 1, { category: category.id });
        void this.audit.log({
          title: "🎫 Ticket opened",
          severity: "success",
          actor: displayName,
          threadId: thread.id,
          fields: [
            { name: "Customer", value: `<@${customerId}>`, inline: true },
            { name: "Category", value: `${category.emoji} ${category.label}`, inline: true },
            ...(question ? [{ name: "Question", value: question }] : []),
          ],
        });
        if (this.temporalProducers?.routable()) {
          // One signal-with-start births the ticket workflow: it enqueues the
          // Intercom ensure and owns the ticket's timers. aiSolve is always
          // false: the auto-answer was retired with the agent-rip (the
          // workflow branch stays dormant for old-history replays).
          void this.temporalProducers
            .ticketCreated(thread.id, {
              categoryId: category.id,
              question: question ?? null,
              customerId,
              displayName,
              aiSolve: false,
            })
            .catch(() => {});
        } else {
          safe(this.intercomSync.onTicketCreated(thread.id, category.label, question ?? null), "intercom-sync", {
            "ticket.thread_id": thread.id,
            "sync.event": "ticket_created",
          });
        }
        // SLA manager: evaluate rules for the new ticket. Ordering is safe:
        // the "sla" outbox event delivers after the creation ensure (FIFO +
        // ensure-head synthesis); exempt refund tickets come back "skipped".
        void this.slaService?.onTicketTrigger(thread.id, "created");
      },
    };
  }

  // Ticket blocks: the customer-facing refusal for a member holding a block role
  // (staff exempt), or null. Runs at Start Here and again right before a ticket
  // is created, so a role added mid-flow still stops it.
  private async ticketBlockReason(userId: string, guild: Guild | null, stage: "start" | "create"): Promise<string | null> {
    const blockRoleIds = this.settingsStore.ticketBlockRoleIds();
    if (blockRoleIds.length === 0) return null;
    const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
    if (!member) return TICKET_BLOCK_UNVERIFIED_MESSAGE;
    if (!this.isMemberTicketBlocked(member, blockRoleIds)) return null;
    log.child("ticket").info("ticket.blocked", { "ticket.customer_id": userId, "ticket.block_stage": stage });
    metricCount("tickets.blocked", 1, { stage });
    return TICKET_BLOCKED_MESSAGE;
  }

  // Per-user ticket gates: ticket blocks first, then the rate limits (open-ticket
  // cap + creation cooldown, both configurable, 0 = off). Staff are exempt from
  // all of them. Returns the customer-facing rejection, or null to allow.
  private async ticketCreationBlockReason(userId: string, guild: Guild | null): Promise<string | null> {
    const blocked = await this.ticketBlockReason(userId, guild, "create");
    if (blocked) return blocked;

    const max = this.settingsStore.maxOpenTicketsPerUser();
    const cooldownMin = this.settingsStore.ticketCooldownMinutes();
    if (max <= 0 && cooldownMin <= 0) return null;

    if (guild) {
      const member = await guild.members.fetch(userId).catch(() => null);
      if (member && this.isStaffMember(member)) {
        return null;
      }
    }

    if (max > 0) {
      const open = await this.ticketStore.listOpenByCustomerId(userId);
      if (open.length >= max) {
        const link = open[0] ? ` Please continue in your existing ticket: <#${open[0].threadId}>` : "";
        return `You already have **${open.length}** open ticket(s) (limit ${max}).${link}`;
      }
    }

    if (cooldownMin > 0) {
      const latest = await this.ticketStore.latestByCustomerId(userId);
      if (latest) {
        const readyAt = latest.createdAt.getTime() + cooldownMin * 60_000;
        if (Date.now() < readyAt) {
          return `You're opening tickets too quickly; you can open another one <t:${Math.floor(readyAt / 1000)}:R>.`;
        }
      }
    }

    return null;
  }

  private async handleSelectMenu(interaction: StringSelectMenuInteraction): Promise<void> {
    if (interaction.customId === "config_tag_pick") {
      await this.handleConfigTagPick(interaction);
      return;
    }

    if (interaction.customId === "config_tier_pick") {
      await this.handleConfigTierPick(interaction);
      return;
    }

    if (interaction.customId === "config_sentryfeedback_team_pick") {
      if (!this.isAdmin(interaction)) {
        await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
        return;
      }
      const value = interaction.values[0];
      const teamId = value === "__none__" ? null : value;
      await this.settingsStore.updateSentryFeedback({ sentryFeedbackTeamId: teamId });
      this.auditConfig(interaction, `Sentry feedback team routing → ${teamId ?? "unassigned"}`);
      await interaction.update(await this.buildSentryFeedbackPanel());
      return;
    }

    if (interaction.customId === "config_sentryfeedback_tickettype_pick") {
      if (!this.isAdmin(interaction)) {
        await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
        return;
      }
      const value = interaction.values[0];
      const ticketTypeId = value === "__none__" ? null : value;
      await this.settingsStore.updateSentryFeedback({ sentryFeedbackTicketTypeId: ticketTypeId });
      this.auditConfig(interaction, `Sentry feedback ticket type → ${ticketTypeId ?? "conversation only"}`);
      await interaction.update(await this.buildSentryFeedbackPanel());
      return;
    }

    if (interaction.customId.startsWith("config_intercom_")) {
      await this.handleIntercomSelect(interaction);
      return;
    }

    // Intercom billing actions: pick an action → per-action level panel.
    if (interaction.customId.startsWith("config_bact_pick:")) {
      if (!this.isAdmin(interaction)) {
        await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
        return;
      }
      const page = parseInt(interaction.customId.split(":")[1], 10) || 0;
      await interaction.update(buildActionDetailPanel(this.settingsStore, interaction.values[0], page));
      return;
    }

    // Intercom billing admins: per-page multi-select merge.
    if (interaction.customId.startsWith("config_badm_pick:")) {
      if (!this.isAdmin(interaction)) {
        await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
        return;
      }
      const page = parseInt(interaction.customId.split(":")[1], 10) || 0;
      await interaction.deferUpdate();
      const teammates = await this.intercomClient.listAdmins().catch(() => null);
      if (teammates) {
        const merged = mergeAdminSelection(this.settingsStore, teammates, page, interaction.values);
        await this.settingsStore.updateIntercomPanelAdmins(merged);
        this.auditConfig(interaction, `Intercom billing admins → ${merged.length ? merged.map((a) => a.name).join(", ") : "none"}`);
      }
      await interaction.editReply(buildIntercomAdminsPanel(this.settingsStore, teammates, page));
      return;
    }

    if (interaction.customId.startsWith(EMAIL_PREFIX)) {
      await this.emailCommand.handleSelectMenu(interaction);
      return;
    }

    if (interaction.customId.startsWith("billadmin_")) {
      await this.billingAdmin.handleSelectMenu(interaction);
      return;
    }

    if (interaction.customId.startsWith("icadmin_")) {
      await this.intercomAdmin?.handleSelectMenu(interaction);
      return;
    }

    if (interaction.customId === "billing_suboption") {
      const threadsChannel = await this.getThreadsChannel();
      if (!threadsChannel) {
        await interaction.reply({
          embeds: [makeEmbed("Support threads channel is not configured. Ask an admin to run /config.", COLORS.danger)],
          flags: 64,
        });
        return;
      }
      const billing = this.getBillingCategory();
      await billing.handleBillingSubOption(interaction, threadsChannel, this.buildTicketContext(billing));
      return;
    }

    if (interaction.customId !== "category_select") return;

    const categoryId = interaction.values[0];
    const category = this.categoryRegistry.getAll().find((c) => c.id === categoryId);
    if (!category) return;

    const handled = await category.handleButtonPress(interaction);

    // If the category handled the interaction itself (e.g. billing), don't reset
    if (handled) return;

    // Reset the select menu back to placeholder so it can be used again
    const freshMenu = this.buildCategorySelectMenu();
    const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(freshMenu);
    await interaction.editReply({ components: [row] });
  }

  private async handleModal(interaction: ModalSubmitInteraction): Promise<void> {
    if (interaction.customId.startsWith(EMAIL_PREFIX)) {
      await this.emailCommand.handleModal(interaction);
      return;
    }

    if (interaction.customId.startsWith("config_")) {
      await this.handleConfigModal(interaction);
      return;
    }

    // Must run before the category fall-through below.
    if (interaction.customId.startsWith("billadmin_")) {
      await this.billingAdmin.handleModal(interaction);
      return;
    }

    if (interaction.customId.startsWith("icadmin_")) {
      await this.intercomAdmin?.handleModal(interaction);
      return;
    }

    if (interaction.customId.startsWith("csat_comment:")) {
      await this.handleCsatCommentModal(interaction);
      return;
    }

    const category = this.categoryRegistry.findByModalId(interaction.customId);
    if (!category) return;

    const session = await this.sessionStore.getSession(interaction.user.id);
    if (!session) {
      await interaction.reply({
        embeds: [makeEmbed("Your session has expired. Please click **Start Here** again.", COLORS.warn)],
        flags: 64,
      });
      return;
    }

    const threadsChannel = await this.getThreadsChannel();
    if (!threadsChannel) {
      await interaction.reply({
        embeds: [makeEmbed("Support threads channel is not configured. Please contact an admin.", COLORS.danger)],
        flags: 64,
      });
      return;
    }

    await category.handleModalSubmit(interaction, threadsChannel, this.buildTicketContext(category), {
      postizUserId: session.postizUserId,
      stripeCustomerId: session.stripeCustomerId,
    });
  }

  private async handleCreateIssue(interaction: ButtonInteraction): Promise<void> {
    const parts = interaction.customId.split(":");
    const allowedUserId = parts[1];
    const issueLabel = parts[2] || "feature-request";

    if (interaction.user.id !== allowedUserId) {
      await interaction.reply({ embeds: [makeEmbed("Only the original requester can create this issue.", COLORS.danger)], flags: 64 });
      return;
    }

    await interaction.deferReply();

    try {
      const thread = interaction.channel;
      if (!thread || !thread.isThread()) {
        await interaction.editReply({ embeds: [makeEmbed("Could not find the thread.", COLORS.danger)] });
        return;
      }

      // Prefer the DB-stored verbatim question (nothing else from the thread,
      // so no incidental customer PII lands in the public repo). The AI answer
      // comes from the legacy embed scan; this button only exists on old
      // auto-answer messages (the auto-answer itself was retired).
      const ticket = await this.ticketStore.getByThreadId(thread.id).catch(() => null);
      let userQuestion = ticket?.question ?? "";
      let aiAnswer = "";
      if (!userQuestion || !aiAnswer) {
        const messages = await thread.messages.fetch({ limit: 10 });
        const ordered = [...messages.values()].reverse();
        if (!userQuestion) {
          const q = ordered.find((m) => m.embeds.length > 0 && m.embeds[0].title === "Your question");
          userQuestion = q?.embeds[0].description || "Issue from Discord";
        }
        if (!aiAnswer) {
          aiAnswer = ordered
            .filter((m) => m.embeds.length > 0 && m.embeds[0].title !== "Your question")
            .map((m) => m.embeds[0].description)
            .filter(Boolean)
            .join("\n\n");
        }
      }

      const isBug = issueLabel === "bug";
      const heading = isBug ? "Bug Report" : "Feature Request";
      const titlePrefix = isBug ? "Bug:" : "Feature request:";

      const issueBody = [
        `## ${heading}`,
        ``,
        `**User report:** ${userQuestion}`,
        ``,
        `## AI answer`,
        ``,
        aiAnswer || "No AI answer was recorded.",
        ``,
        `---`,
        `*Created from Discord support bot by <@${interaction.user.id}>*`,
      ].join("\n");

      const issueUrl = await this.githubClient.createIssue(
        `${titlePrefix} ${userQuestion.slice(0, 100)}`,
        issueBody,
        [issueLabel],
        this.settingsStore.githubRepo()
      );

      log.child("github").info("github.issue.created", {
        "ticket.thread_id": interaction.channel?.isThread() ? interaction.channelId : "",
        "issue.label": issueLabel,
        "issue.url": issueUrl,
      });
      void this.audit.log({
        title: "🐙 GitHub issue created",
        actor: interaction.user.displayName,
        actorIconUrl: interaction.user.displayAvatarURL(),
        threadId: interaction.channel?.isThread() ? interaction.channelId : undefined,
        fields: [
          { name: "Issue", value: issueUrl, inline: true },
          { name: "Type", value: issueLabel, inline: true },
        ],
      });

      // Disable the button after use
      const disabledButton = new ButtonBuilder()
        .setCustomId(interaction.customId)
        .setLabel("Issue Created")
        .setEmoji("✅")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true);
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(disabledButton);
      await interaction.message.edit({ components: [row] });

      const embed = new EmbedBuilder()
        .setTitle("GitHub Issue Created")
        .setDescription(`Your ${isBug ? "bug report" : "feature request"} has been submitted!\n\n[View Issue](${issueUrl})`)
        .setColor(0x57f287);

      await interaction.editReply({ embeds: [embed] });
    } catch (error) {
      log.child("github").error("issue creation failed", error, {
        "ticket.thread_id": interaction.channel?.isThread() ? interaction.channelId : "",
        "issue.label": issueLabel,
      });
      await interaction.editReply({ embeds: [makeEmbed("Failed to create the GitHub issue. Please try again later.", COLORS.danger)] });
    }
  }

  // ---- CSAT (1-5 star rating on ticket close, usually via DM) ----

  // customId: csat:{threadId}:{customerId}:{score}. The owner check is a pure string
  // comparison and showModal is the FIRST response: no DB work before the ack, because
  // showModal can't follow a defer and the token window is ~3s.
  private async handleCsatRating(interaction: ButtonInteraction): Promise<void> {
    const [, threadId, customerId, scoreRaw] = interaction.customId.split(":");
    if (interaction.user.id !== customerId) {
      await interaction.reply({ embeds: [makeEmbed("Only the ticket owner can rate this ticket.", COLORS.danger)], flags: 64 });
      return;
    }
    const score = Number.parseInt(scoreRaw, 10);
    if (!Number.isInteger(score) || score < 1 || score > 5) return;

    const modal = new ModalBuilder()
      .setCustomId(`csat_comment:${threadId}:${score}`)
      .setTitle(`Thanks for the ${score}-star rating!`);
    const comment = new TextInputBuilder()
      .setCustomId("comment")
      .setLabel("Anything to add about how it went?")
      .setStyle(TextInputStyle.Paragraph)
      .setRequired(false)
      .setMaxLength(1000);
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(comment));
    await interaction.showModal(modal);

    // Record after the ack. A dismissed modal still keeps the rating; only the first
    // rating ever wins (recordCsat guards on csatScore null).
    const recorded = await this.ticketStore.recordCsat(threadId, score).catch((e) => {
      log.child("ticket").error("csat record failed", e, { "ticket.thread_id": threadId });
      return false;
    });
    if (recorded) {
      log.child("ticket").info("csat.recorded", {
        "ticket.thread_id": threadId,
        "csat.score": score,
      });
      safe(this.intercomSync.onCsat(threadId, score), "intercom-sync", {
        "ticket.thread_id": threadId,
        "sync.event": "csat",
      });
      void this.audit.log({
        title: "⭐ CSAT rating",
        severity: score >= 4 ? "success" : score === 3 ? "warn" : "danger",
        actor: interaction.user.displayName,
        actorIconUrl: interaction.user.displayAvatarURL(),
        threadId,
        fields: [{ name: "Score", value: `${score}/5 ⭐`, inline: true }],
      });
      const doneRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId("csat_done")
          .setLabel(`Rated ${score} ⭐, thank you!`)
          .setStyle(ButtonStyle.Success)
          .setDisabled(true)
      );
      // Best-effort: editing can fail on an archived in-thread fallback message.
      await interaction.message.edit({ components: [doneRow] }).catch(() => {});
    }
  }

  private async handleCsatCommentModal(interaction: ModalSubmitInteraction): Promise<void> {
    const [, threadId] = interaction.customId.split(":");
    const comment = interaction.fields.getTextInputValue("comment").trim();

    const ticket = await this.ticketStore.getByThreadId(threadId).catch(() => null);
    if (!ticket || ticket.csatScore == null) {
      await interaction.reply({ embeds: [makeEmbed("This rating prompt has expired, thanks anyway!", COLORS.neutral)], flags: 64 });
      return;
    }

    if (comment) {
      const stored = await this.ticketStore.setCsatComment(threadId, comment).catch(() => false);
      if (!stored) {
        await interaction.reply({ embeds: [makeEmbed("You've already left feedback for this ticket, thank you!", COLORS.warn)], flags: 64 });
        return;
      }
      safe(this.intercomSync.onCsat(threadId, ticket.csatScore, comment), "intercom-sync", {
        "ticket.thread_id": threadId,
        "sync.event": "csat_comment",
      });
      void this.audit.log({
        title: "💬 CSAT comment",
        actor: interaction.user.displayName,
        actorIconUrl: interaction.user.displayAvatarURL(),
        threadId,
        fields: [
          { name: "Score", value: `${ticket.csatScore}/5 ⭐`, inline: true },
          { name: "Comment", value: comment },
        ],
      });
    }
    await interaction.reply({
      embeds: [makeEmbed(`Thanks for the feedback${comment ? " and the comment" : ""}! It helps us improve. ⭐`, COLORS.success)],
      flags: 64,
    });
  }

  // ---- Permission helpers ----

  private async fetchMember(interaction: Interaction): Promise<GuildMember | null> {
    if (!interaction.guild) return null;
    return interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  }

  private isAdmin(interaction: ButtonInteraction | StringSelectMenuInteraction | RoleSelectMenuInteraction | ChannelSelectMenuInteraction | ChatInputCommandInteraction | ModalSubmitInteraction): boolean {
    return interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
  }

  // Staff = Administrator or a member of any escalation-tier role (legacy support
  // role while no tiers are configured).
  private isStaffMember(member: GuildMember): boolean {
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
    return this.tierStore
      .staffRoleIds(this.settingsStore.supportRoleId())
      .some((roleId) => member.roles.cache.has(roleId));
  }

  // One audit entry per admin config mutation, e.g. "AI solve → off".
  private auditConfig(
    interaction: { user: { displayName: string; displayAvatarURL(): string } },
    change: string
  ): void {
    void this.audit.log({
      title: "⚙️ Config updated",
      severity: "neutral",
      actor: interaction.user.displayName,
      actorIconUrl: interaction.user.displayAvatarURL(),
      fields: [{ name: "Change", value: change }],
    });
  }

  private async requireSupportOrAdmin(
    interaction: ChatInputCommandInteraction | StringSelectMenuInteraction | ButtonInteraction | ModalSubmitInteraction
  ): Promise<GuildMember | null> {
    const member = await this.fetchMember(interaction);
    const ok = !!member && this.isStaffMember(member);
    if (!ok) {
      await interaction.reply({ embeds: [makeEmbed("You don't have permission to do that.", COLORS.danger)], flags: 64 });
      return null;
    }
    return member;
  }


  // Best-effort: the customer is the only non-bot human in a private thread who
  // isn't on a staff (escalation-tier) role. Returns nulls when it can't be determined.
  private async deriveCustomerId(thread: ThreadChannel): Promise<{ id: string | null; displayName: string | null }> {
    const staffRoleIds = this.tierStore.staffRoleIds(this.settingsStore.supportRoleId());
    try {
      const members = await thread.members.fetch();
      const candidates: GuildMember[] = [];
      for (const tm of members.values()) {
        if (tm.id === this.client.user?.id) continue;
        const gm = await thread.guild.members.fetch(tm.id).catch(() => null);
        if (!gm || gm.user.bot) continue;
        if (staffRoleIds.some((roleId) => gm.roles.cache.has(roleId))) continue;
        candidates.push(gm);
      }
      if (candidates.length === 1) {
        return { id: candidates[0].id, displayName: candidates[0].displayName };
      }
    } catch {
      // fall through
    }
    return { id: null, displayName: null };
  }

  // ---- Re-Verify: reconcile DB status/type against Discord thread state ----

  // The category from the thread name's trailing label (after the LAST " — ", matching
  // BaseCategory's "{emoji} {name} — {label}" convention), matched case-insensitively against a
  // registered category. Returns undefined when it can't be determined so callers leave the
  // stored categoryId untouched: we never clobber a good value back to null / "Other".
  private deriveCategoryId(threadName: string): string | undefined {
    const SEP = " — ";
    const idx = threadName.lastIndexOf(SEP);
    if (idx === -1) return undefined;
    const label = threadName.slice(idx + SEP.length).trim();
    if (!label) return undefined;
    return this.categoryRegistry.getAll().find((c) => c.label.toLowerCase() === label.toLowerCase())?.id;
  }

  // The status tag from the thread name's leading emoji, or undefined if it maps to no tag.
  private deriveStatusTag(threadName: string): StatusTag | undefined {
    return this.settingsStore.tagByEmoji(threadName.split(" ")[0]);
  }

  // ---- /config panel ----

  private async handleConfigCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
      return;
    }
    await interaction.reply({ ...this.buildConfigMainPanel(), flags: 64 });
  }

  private buildConfigMainPanel() {
    const s = this.settingsStore;
    const tiers = this.tierStore.list();
    const embed = new EmbedBuilder()
      .setTitle("Support Bot Configuration")
      .setColor(0x5865f2)
      .addFields(
        {
          name: "General",
          value: [
            `Threads channel: ${s.threadsChannelId() ? `<#${s.threadsChannelId()}>` : "_not set_"}`,
            `GitHub repo: ${s.githubRepo() ? `\`${s.githubRepo()}\`` : "_not set_"}`,
            `Ticket limits: ${s.maxOpenTicketsPerUser() > 0 ? `max ${s.maxOpenTicketsPerUser()} open` : "no cap"} · ${s.ticketCooldownMinutes() > 0 ? `${s.ticketCooldownMinutes()}m cooldown` : "no cooldown"}`,
            `Ticket blocks: ${s.ticketBlockRoleIds().length ? `${s.ticketBlockRoleIds().length} role(s)` : "none"}`,
          ].join("\n"),
          inline: true,
        },
        {
          name: "Workflow",
          value: [
            `Status tags: ${s.tags().length}`,
            `Staff roles: ${
              tiers.length
                ? tiers.map((t) => t.name).join(" · ")
                : s.supportRoleId()
                  ? "_legacy support role_"
                  : "_not set_"
            }`,
          ].join("\n"),
          inline: true,
        },
        {
          name: "Audit & Billing",
          value: [
            `Audit log: ${s.auditLogChannelId() ? `<#${s.auditLogChannelId()}>` : "off"}`,
            `Billing audit: ${s.billingAuditChannelId() ? `<#${s.billingAuditChannelId()}>` : "_in-thread ping_"}`,
          ].join("\n"),
          inline: false,
        },
        {
          name: "Integrations",
          value: [
            `Intercom: ${s.intercomMode() === "none" ? "off" : `${s.intercomMode()}${s.intercomConfigured() ? "" : " ⚠️ not configured"}`} · bridge/SLA/automation via /intercom`,
            `Sentry: ${
              s.sentryDsn()
                ? `${sentryActive() ? "on" : "configured ⚠️ restart pending"} · traces ${s.sentryTracesSampleRate()} · logs ${s.sentryLogsEnabled() ? "on" : "off"}`
                : "off"
            }`,
            `Postiz lookup: ${
              s.postizLookupEnabled()
                ? s.postizConfigured()
                  ? "on"
                  : "enabled ⚠️ incomplete config"
                : "off"
            }`,
            `Resend: ${s.resendEnabled() ? (s.resendKeySource() === "none" ? "enabled ⚠️ no key" : "on") : "off"}`,
          ].join("\n"),
          inline: false,
        },
        {
          name: "AI (dispute evidence) & Analytics",
          value: [
            `Model: \`${s.aiModel()}\``,
            `KB refresh: ${s.kbRefreshEnabled() ? `every ${s.kbRefreshIntervalHours()}h` : "off"}${s.kbLastRefreshAt() ? ` · last <t:${Math.floor(s.kbLastRefreshAt()!.getTime() / 1000)}:R>` : ""}`,
            `InfluxDB: ${influxActive() ? `on → \`${s.influxBucket()}\`` : s.influxEnabled() ? "enabled ⚠️ incomplete config" : "off"}`,
          ].join("\n"),
          inline: false,
        },
        {
          name: "Infrastructure",
          value: [
            `Vault: ${this.vaultStatusLine()}`,
            `Temporal: ${
              s.temporalEnabled()
                ? this.temporalOps?.service.state() === "up"
                  ? "on · connected"
                  : "on ⚠️ server unreachable"
                : this.temporalOps?.service.configured()
                  ? "configured · off"
                  : "off"
            }`,
          ].join("\n"),
          inline: false,
        }
      );

    // Nav mirrors the embed fields: three core sections, then three hub
    // buttons that open sub-menus (same pattern as the Workflow and
    // Reporting & Audit hubs), then utilities.
    const core = [
      new ButtonBuilder().setCustomId("config_general").setLabel("General Settings").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_workflow").setLabel("Workflow").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_reporting").setLabel("Audit & Billing").setStyle(ButtonStyle.Primary),
    ];
    const hubs = [
      new ButtonBuilder().setCustomId("config_integrations").setLabel("Integrations").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_aianalytics").setLabel("AI & Analytics").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_infra").setLabel("Infrastructure").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_signin").setLabel("Sign-in").setStyle(ButtonStyle.Primary),
    ];
    const utility = [
      new ButtonBuilder().setCustomId("config_reverify").setLabel("Re-Verify").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("adminpanel_open").setLabel("Open Web Panel").setStyle(ButtonStyle.Success),
    ];
    if (!s.backfillDone()) {
      utility.push(
        new ButtonBuilder().setCustomId("config_backfill").setLabel("Backfill existing tickets").setStyle(ButtonStyle.Secondary)
      );
    }

    return {
      embeds: [embed],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(core),
        new ActionRowBuilder<ButtonBuilder>().addComponents(hubs),
        new ActionRowBuilder<ButtonBuilder>().addComponents(utility),
      ],
    };
  }

  private buildWorkflowHubPanel() {
    const s = this.settingsStore;
    const tiers = this.tierStore.list();
    const embed = new EmbedBuilder()
      .setTitle("Workflow")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Status tags:** ${s.tags().length ? s.tags().map((t) => `${t.emoji} ${t.label}`).join(" · ") : "_none_"}`,
          `**Staff roles:** ${
            tiers.length
              ? tiers.map((t) => t.name).join(" · ")
              : s.supportRoleId()
                ? "_legacy support role_"
                : "_not set_"
          }`,
        ].join("\n")
      );

    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_tags").setLabel("Manage Tags").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_escalation").setLabel("Staff Roles").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_back_main").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [buttons] };
  }

  // id config_reporting kept for Back-button routing from old ephemerals.
  private buildReportingHubPanel() {
    const s = this.settingsStore;
    const embed = new EmbedBuilder()
      .setTitle("Audit & Billing")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Audit log:** ${s.auditLogChannelId() ? `<#${s.auditLogChannelId()}>` : "off"}`,
          `**Billing audit:** ${s.billingAuditChannelId() ? `<#${s.billingAuditChannelId()}>` : "_in-thread ping_"}`,
        ].join("\n")
      );

    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_audit").setLabel("Audit Log").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_billing").setLabel("Billing").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_back_main").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [buttons] };
  }

  // The three right-hand hub panels: same pattern as Workflow / Reporting &
  // Audit: live status lines, one button per sub-panel, Back to main.
  // Sub-panels opened from a hub route their own Back button to the hub.
  private buildIntegrationsHubPanel() {
    const s = this.settingsStore;
    const embed = new EmbedBuilder()
      .setTitle("Integrations")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Intercom:** ${s.intercomMode() === "none" ? "off" : `${s.intercomMode()}${s.intercomConfigured() ? "" : " ⚠️ not configured"}`}`,
          `**Sentry:** ${
            s.sentryDsn()
              ? `${sentryActive() ? "on" : "configured ⚠️ restart pending"} · traces ${s.sentryTracesSampleRate()} · logs ${s.sentryLogsEnabled() ? "on" : "off"}`
              : "off"
          }`,
          `**Sentry Feedback:** ${
            !s.sentryReadToken() || !s.sentryOrgSlug()
              ? "off: not configured"
              : s.sentryReadEnabled()
                ? `on${s.sentryFeedbackLastSyncAt() ? ` · last sync <t:${Math.floor(s.sentryFeedbackLastSyncAt()!.getTime() / 1000)}:R>` : ""}`
                : "configured · off"
          }`,
          `**Postiz lookup:** ${
            !s.postizConfigured()
              ? "off: not configured"
              : s.postizLookupEnabled()
                ? "on"
                : "configured · off"
          }`,
          `**Resend:** ${
            s.resendKeySource() === "none" ? "off: no key" : s.resendEnabled() ? "on" : "configured · off"
          }`,
          "",
          "The Intercom button below holds connection settings only. Bridge behavior, SLA rules, automation and maintenance are managed via **/intercom**.",
        ].join("\n")
      );
    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_intercom").setLabel("Intercom").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_sentry").setLabel("Sentry").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_sentryfeedback").setLabel("Sentry Feedback").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_postiz").setLabel("Postiz Lookup").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_back_main").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    // Discord caps a row at five buttons, and the first is full.
    const more = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_resend").setLabel("Resend").setStyle(ButtonStyle.Primary)
    );
    return { embeds: [embed], components: [buttons, more] };
  }

  // /config → Integrations → Resend: suppression lookups and removals for
  // support (Intercom sidebar, /email, the web customer page). The key is
  // write-only here and never echoed back.
  private buildResendPanel() {
    const s = this.settingsStore;
    const stateLabel: Record<SecretState, string> = {
      none: "_not set_",
      local: "stored (local encryption)",
      "local-unreadable": "⚠️ stored but unreadable: re-enter",
      vault: "stored (Vault)",
      "vault-unreachable": "stored (Vault) ⚠️ unreachable right now",
    };
    const source = s.resendKeySource();
    const keyLine =
      source === "stored"
        ? `${stateLabel[s.secretState("resendApiKey")]}, used instead of \`RESEND_API_KEY\``
        : source === "env"
          ? "from `RESEND_API_KEY` in the environment (a key stored here would win)"
          : `${stateLabel[s.secretState("resendApiKey")]}, and no \`RESEND_API_KEY\` in the environment`;
    const hookUrl = this.deliveryLog?.webhookUrl() ?? null;
    const hookLine = this.deliveryLog?.webhookRegistered()
      ? `registered → \`${hookUrl ?? "no public URL"}\``
      : hookUrl
        ? "not registered"
        : "not registered, and no public URL is set (Billing → Stripe Webhooks)";
    const backfill = s.resendBackfill();
    const backfillLine = backfill.at ? `${backfill.status ?? "?"} <t:${Math.floor(backfill.at.getTime() / 1000)}:R>` : "never run";
    const statusLine =
      source === "none"
        ? "**not configured**: set a key below"
        : s.resendEnabled()
          ? "**on**: the Intercom sidebar, /email and the web customer page show suppressions"
          : "**off**: nothing is looked up";
    const embed = new EmbedBuilder()
      .setTitle("Resend (email suppression)")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Status:** ${statusLine}`,
          `**API key:** ${keyLine}`,
          "",
          "Postiz sends its activation, password-reset and notification mail through Resend. An address that hard-bounced or reported spam lands on Resend's suppression list, and every later email to it is silently dropped. This lets support see that, and remove the address.",
          "The key must be a **Full access** key from the same Resend team Postiz sends from: a sending-only key cannot read the suppression list. Test Connection says which kind you have and lists the team's sending domains.",
          "",
          `**Delivery log webhook:** ${hookLine}`,
          `**Last month import:** ${backfillLine}`,
          "The delivery log records every email Resend sends for the team (sent, delivered, delayed, bounced, failed, spam, suppressed) for 180 days, and support sees it per address. Registering creates the webhook on the Resend team and imports the last month.",
        ].join("\n")
      );
    const registered = this.deliveryLog?.webhookRegistered() ?? false;
    const logRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_resend_hook")
        .setLabel(registered ? "Re-register Webhook" : "Register Webhook")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(!this.deliveryLog || source === "none"),
      new ButtonBuilder()
        .setCustomId("config_resend_unhook")
        .setLabel("Remove Webhook")
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!registered)
    );
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_resend_toggle")
        .setLabel(`Enabled: ${s.resendEnabled() ? "on" : "off"}`)
        .setStyle(s.resendEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_resend_key").setLabel("API Key").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_resend_test").setLabel("Test Connection").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_integrations").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [row, logRow] };
  }

  private buildAiAnalyticsHubPanel() {
    const s = this.settingsStore;
    const embed = new EmbedBuilder()
      .setTitle("AI (dispute evidence) & Analytics")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**AI model:** \`${s.aiModel()}\``,
          `**KB refresh:** ${s.kbRefreshEnabled() ? `every ${s.kbRefreshIntervalHours()}h` : "off"}${s.kbLastRefreshAt() ? ` · last <t:${Math.floor(s.kbLastRefreshAt()!.getTime() / 1000)}:R>` : ""}`,
          `**InfluxDB:** ${influxActive() ? `on → \`${s.influxBucket()}\`` : s.influxEnabled() ? "enabled ⚠️ incomplete config" : "off"}`,
        ].join("\n")
      );
    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_ai").setLabel("AI (dispute evidence)").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_analytics").setLabel("Analytics").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_back_main").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [buttons] };
  }

  private buildInfrastructureHubPanel() {
    const s = this.settingsStore;
    const embed = new EmbedBuilder()
      .setTitle("Infrastructure")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Vault:** ${this.vaultStatusLine()}`,
          `**Temporal:** ${
            s.temporalEnabled()
              ? this.temporalOps?.service.state() === "up"
                ? "on · connected"
                : "on ⚠️ server unreachable"
              : this.temporalOps?.service.configured()
                ? "configured · off"
                : "off"
          }`,
        ].join("\n")
      );
    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_vault").setLabel("Vault").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_temporal").setLabel("Temporal").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_back_main").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [buttons] };
  }

  private buildSignInPanel() {
    const s = this.settingsStore;
    const base = httpsBase(s.resolvedPublicBaseUrl());
    const groups = s.authentikGroups();
    const embed = new EmbedBuilder()
      .setTitle("Web sign-in")
      .setColor(s.authentikConfigured() && base ? 0x57f287 : 0xfee75c)
      .setDescription(
        [
          `**Provider:** ${s.authentikConfigured() ? "set up" : "not set up"}`,
          `**Issuer:** ${s.authentikIssuer() ?? "not set"}`,
          `**Client ID:** ${s.authentikClientId() ?? "not set"}`,
          `**Client secret:** ${s.authentikClientSecret() ? "set" : "not set"}`,
          `**Redirect URI:** ${base ? `\`${base}${CALLBACK_PATH}\`` : "needs an https public URL"}`,
          "",
          `**Groups**`,
          `Support dashboard: \`${groups.support}\``,
          `Intercom Queue: \`${groups.queue}\``,
          `Admin: \`${groups.admin}\``,
          `Billing operator: \`${groups.operator}\``,
        ].join("\n")
      );
    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_signin_provider").setLabel("Provider").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_signin_groups").setLabel("Groups").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_back_main").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [buttons] };
  }

  private formatMinorAmount(amount: number, currency: string): string {
    try {
      return new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(amount / 100);
    } catch {
      return `${(amount / 100).toFixed(2)} ${currency.toUpperCase()}`;
    }
  }

  private buildBillingPanel() {
    const s = this.settingsStore;
    const embed = new EmbedBuilder()
      .setTitle("Billing Settings")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Audit channel:** ${s.billingAuditChannelId() ? `<#${s.billingAuditChannelId()}>` : "_not set: audit embeds ping the support role in the refund thread_"}`,
          `**Max self-service refund:** ${
            s.refundMaxAmount() != null
              ? `${this.formatMinorAmount(s.refundMaxAmount()!, s.refundMaxAmountCurrency())} (charges in other currencies go to manual review)`
              : "_no limit_"
          }`,
          `**Max refunds per 24h (all users):** ${s.refundMaxPer24h() ?? "_no limit_"}`,
          `**Max refunds per 24h (per user):** ${s.refundMaxPer24hPerUser() ?? "_no limit_"}`,
          `**Min server membership age:** ${s.refundMinMemberAgeDays() != null ? `${s.refundMinMemberAgeDays()} day(s)` : "_no minimum_"}`,
          `**Max charge age for self-service refund:** ${s.refundMaxChargeAgeDays() != null ? `${s.refundMaxChargeAgeDays()} day(s)` : "_no limit_"}`,
          `**First-refund-only:** always on: users/customers with any prior refund (bot ledger or Stripe history) go to manual review`,
          `**Plan allowlist:** ${s.allowedPriceIds().length ? `${s.allowedPriceIds().length} plan(s) offered in /billing pickers` : "_all active plans offered_"}`,
          "",
          "Refunds that trip a limit are not executed; the ticket is handed to the support team for manual review.",
          "Intercom canvas/panel action access (admins + per-action levels) moved to **/intercom**.",
        ].join("\n")
      );

    const channelSelect = new ChannelSelectMenuBuilder()
      .setCustomId("config_set_billingauditchannel")
      .setPlaceholder("Billing audit channel")
      .addChannelTypes(ChannelType.GuildText);
    if (s.billingAuditChannelId()) channelSelect.setDefaultChannels(s.billingAuditChannelId()!);

    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_billing_limits").setLabel("Set Limits").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_billing_eligibility").setLabel("Eligibility").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_billing_plans").setLabel("Plan Allowlist").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_stripe_webhook").setLabel("Webhooks").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_disputes").setLabel("Disputes").setStyle(ButtonStyle.Primary)
    );
    const buttons2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_money_out").setLabel("Money Out").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_churn").setLabel("Churn").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_billing_clear_channel").setLabel("Clear Channel").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_reporting").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return {
      embeds: [embed],
      components: [new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(channelSelect), buttons, buttons2],
    };
  }

  // Guards against a second detached backfill starting while one is running:
  // two concurrent all-time sweeps would just fight over the same rows.
  private moneyOutBackfillRunning = false;
  // Same single-flight guard as the money-out backfill: two replays at once
  // would fight over the same event pages for no gain.
  private churnReplayRunning = false;

  // Posts a standalone embed to the billing audit channel (falling back to the
  // general audit channel), for results that outlive their interaction.
  // Final report for an analytics rebuild, posted to the billing audit channel.
  //
  // The audit channel rather than the ephemeral reply because the run outlives
  // the interaction by hours, and because the numbers below are exactly what
  // someone will want to re-read next week when a chart looks different.
  async reportAnalyticsRebuild(stats: unknown, error: string | null): Promise<void> {
    const s = (stats ?? {}) as Record<string, number | string[] | boolean>;
    const n = (k: string): number => (typeof s[k] === "number" ? (s[k] as number) : 0);

    if (error) {
      await this.postBillingAuditEmbed(
        makeEmbed(
          `❌ **Analytics rebuild failed**\n\`\`\`${String(error).slice(0, 900)}\`\`\`\n` +
            (n("points") > 0
              ? "⚠️ It had already started re-emitting, so the bucket may be partly rebuilt. Running it again is safe and will finish the job."
              : "The InfluxDB bucket was **not** modified: the wipe only runs after the Stripe walk succeeds."),
          COLORS.danger
        )
      );
      return;
    }

    const lines = [
      `• Ledger: scanned **${n("moneyScanned")}**, **${n("moneyCreated")}** new, **${n("moneyRepaired")}** corrected`,
      `• Segments resolved on **${n("segmentsEnriched")}** row(s)` +
        (n("segmentsEnriched") === 0
          ? ": ⚠️ **nothing was enriched**, so every plan/card/region axis is still `unknown`"
          : ""),
      `• Concessions: **${n("creditNotes")}** credit note(s), **${n("writeOffs")}** write-off(s), **${n("discountRows")}** discount(s) across **${n("invoicesScanned")}** paid invoice(s)`,
      `• Retired **${n("retiredEstimates")}** superseded coupon estimate(s)`,
      `• Disputes: **${n("disputesSwept")}** swept, **${n("disputeClosedAtImproved")}** close time(s) upgraded from an estimate`,
      `• Churn: **${n("churnScanned")}** event(s) scanned, **${n("churnCreated")}** new, **${n("churnUsdBackfilled")}** USD-backfilled`,
      `• Re-emitted **${n("points")}** point(s), plus **${n("catchUpPoints")}** written during the run`,
    ];
    if (n("droppedLines") > 0) {
      lines.push(
        `• ⚠️ Dropped **${n("droppedLines")}** buffered line(s) that Influx had refused earlier, a sign it was unhealthy during the run`
      );
    }
    if (s.truncated) {
      lines.push("• ⚠️ A sweep hit its page cap, so the import is incomplete. Run it again to continue.");
    }
    if (s.segmentBudgetExhausted) {
      // The failure mode that made the first run look successful while leaving
      // every historical row "unknown". It has to be said out loud, because the
      // rest of the numbers look perfectly healthy when it happens.
      lines.push(
        "• ⚠️ The Stripe lookup budget ran out before the walk finished, so some rows are still `unknown`. " +
          "**Run it again**: each run picks up where the last one left off, because rows that already have segments are skipped."
      );
    }

    await this.postBillingAuditEmbed(
      makeEmbed(
        `✅ **Analytics rebuild complete**\n${lines.join("\n")}\n\n` +
          "_Totals are now USD across every currency, historical segments are populated rather than \"unknown\", and discounts are per-invoice actuals. Numbers will differ from before, and that is the point._",
        COLORS.success
      )
    );
  }

  private async postBillingAuditEmbed(embed: EmbedBuilder): Promise<void> {
    const channelId = this.settingsStore.billingAuditChannelId() ?? this.settingsStore.auditLogChannelId();
    if (!channelId) {
      // Silently dropping a result is how a long job becomes indistinguishable
      // from one that never ran. The log line is the fallback record.
      this.discordLog.warn("billing audit embed dropped: no audit channel configured", {
        "discord.embed_title": embed.data.title ?? "",
      });
      return;
    }
    const channel = await this.client.channels.fetch(channelId).catch(() => null);
    if (!channel?.isSendable()) {
      this.discordLog.warn("billing audit embed dropped: channel unreachable or not sendable", {
        "discord.channel_id": channelId,
      });
      return;
    }
    await channel.send({ embeds: [embed] }).catch((e) => {
      this.discordLog.warn("billing audit embed send failed", { "error.message": String(e) });
    });
  }

  private async buildMoneyOutConfigPanel() {
    const s = this.settingsStore;
    const sweepAt = s.moneyOutSweepAt();
    const backfillAt = s.moneyOutBackfillDoneAt();
    // What the MIRROR holds, straight from Postgres. When a Grafana panel looks
    // wrong this is the first thing to read: a coverage window that runs to
    // today means the mirror is complete and the gap is in the Influx points
    // (re-emit); one that stops early means the sweep stopped early (re-run).
    const cov = await this.moneyOutService?.coverage().catch(() => null);
    const day = (d: Date | null | undefined) => (d ? `<t:${Math.floor(d.getTime() / 1000)}:d>` : "-");
    const embed = new EmbedBuilder()
      .setTitle("💸 Money Out")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Ledger:** ${s.moneyOutEnabled() ? "on" : "off"}`,
          `**Last reconcile:** ${sweepAt ? `<t:${Math.floor(sweepAt.getTime() / 1000)}:R>` : "_never_"}`,
          cov
            ? `**Stored:** ${cov.rows} row(s), covering ${day(cov.oldest)} → ${day(cov.newest)}${
                cov.byCategory.length ? `\n**Breakdown:** ${cov.byCategory.map((c) => `${c.category} ${c.count}`).join(" · ")}` : ""
              }`
            : "**Stored:** _unavailable_",
          `**History backfill:** ${
            backfillAt ? `last run <t:${Math.floor(backfillAt.getTime() / 1000)}:R>` : "_never run_: figures only cover the period since the ledger was switched on"
          }`,
          "",
          "Mirrors **every outflow** from the Stripe account into `/billing → Money out` and the Grafana **Money Out** dashboard:",
          "• **Cash reversed**: refunds (full and partial), dispute withdrawals, minus anything that came back",
          "• **Fees lost**: the per-chargeback fee, and fees Stripe keeps on money we handed back",
          "• **Concessions**: credit notes, discounts, write-offs, credit grants, balance credits",
          "",
          `**Segments:** ${s.moneyOutEnrichEnabled() ? "on" : "off"}. Tags each refund and dispute with the plan, the card brand and funding type, the issuing country, the refund reason, how old the charge was and how long the customer had been paying, so Grafana can answer **which** plans we refund and **who** disputes us. Bounded values only, never anything that identifies a person. Costs a few extra Stripe reads per outflow, capped per sweep page and cached; turn it off if Stripe rate limits ever bite. History imported by a backfill is deliberately **not** segmented, so older rows read \"unknown\".`,
          "",
          "Ordinary **processing fees are recorded but never counted**: that is what taking money costs, not money lost, and including it would make the total climb with healthy revenue. They are one click away behind the Processing cost filter.",
          "",
          "Source of truth is Stripe's own balance-transaction ledger, so this **includes refunds issued straight from the Stripe Dashboard**, which nothing else here can see. Webhooks make an outflow appear within seconds; the reconcile looper ticks every 30 min as the backstop and is the only way fees ever arrive.",
          "",
          "**Backfills are scoped** and idempotent, so re-running never double-counts. Refunds & fees come from balance transactions; concessions come from unrelated endpoints, so pick that one to add coupons to an already-imported ledger instead of re-sweeping everything. Coupons that have already **ended** cannot be imported: Stripe has no endpoint for them, so only live ones are captured.",
        ].join("\n")
      );
    const off = !s.moneyOutEnabled();
    const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_money_out_toggle")
        .setLabel(`Ledger: ${s.moneyOutEnabled() ? "on" : "off"}`)
        .setStyle(s.moneyOutEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("config_money_out_run_now")
        .setLabel("Reconcile Now")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(off),
      new ButtonBuilder()
        .setCustomId("config_money_out_enrich_toggle")
        .setLabel(`Segments: ${s.moneyOutEnrichEnabled() ? "on" : "off"}`)
        .setStyle(s.moneyOutEnrichEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary)
        .setDisabled(off),
      new ButtonBuilder().setCustomId("config_billing").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    // Scoped backfills: the two halves come from unrelated Stripe endpoints, so
    // adding coupons to an already-imported ledger must not re-walk every
    // balance transaction.
    const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_money_out_backfill:all")
        .setLabel("Backfill Everything")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(off),
      new ButtonBuilder()
        .setCustomId("config_money_out_backfill:ledger")
        .setLabel("Backfill Refunds & Fees")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(off),
      new ButtonBuilder()
        .setCustomId("config_money_out_backfill:concessions")
        .setLabel("Backfill Concessions")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(off),
      new ButtonBuilder()
        .setCustomId("config_money_out_reemit")
        .setLabel("Re-emit to InfluxDB")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(off)
    );
    return { embeds: [embed], components: [row1, row2] };
  }

  // /config → Billing → Churn. The churn half of the money analytics: which
  // plans people leave, why, and what that costs in recurring revenue.
  private async buildChurnConfigPanel() {
    const s = this.settingsStore;
    const replayAt = s.subscriptionReplayDoneAt();
    const cov = await this.subscriptionEventService?.coverage().catch(() => null);
    const day = (d: Date | null | undefined) => (d ? `<t:${Math.floor(d.getTime() / 1000)}:d>` : "-");
    const on = s.subscriptionEventsEnabled();
    const embed = new EmbedBuilder()
      .setTitle("📉 Churn Analytics")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Tracking:** ${on ? "on" : "off"}`,
          cov
            ? `**Stored:** ${cov.rows} movement(s), covering ${day(cov.oldest)} → ${day(cov.newest)}${
                cov.byEvent.length ? `\n**Breakdown:** ${cov.byEvent.map((e) => `${e.event} ${e.count}`).join(" · ")}` : ""
              }`
            : "**Stored:** _unavailable_",
          `**30-day replay:** ${
            replayAt
              ? `last run <t:${Math.floor(replayAt.getTime() / 1000)}:R>`
              : "_never run_: the churn dashboard only covers the period since tracking was switched on"
          }`,
          "",
          "Records every subscription movement into the Grafana **Money: Segments** dashboard: signups, trials converting, upgrades, downgrades, cancellations scheduled and completed, pauses, and payments starting or stopping to fail.",
          "",
          "Each movement carries the **plan tier and billing period**, the **region** (issuing country of the card), and, for a cancellation, Stripe's own **reason and feedback** enums plus whether the churn was **voluntary** (someone decided to leave) or **involuntary** (the payment simply stopped working). Conflating those two makes a dunning problem look like a product problem, so they are never summed together.",
          "",
          "Revenue movement is recorded as **MRR normalised to a month**, so a yearly plan counts a twelfth per month and sits on the same axis as a monthly one. Revenue scheduled to leave but not yet gone is kept as a **separate** number, because adding it to the completed total would count the same cancellation twice.",
          "",
          "Cancellation **comments are customer-written free text**. They are scrubbed of emails, links, phone numbers and Stripe ids and truncated before they are stored, and they are never used as a metric label.",
          "",
          "**Replay is limited to 30 days**: that is Stripe's entire event retention, not a setting. It is idempotent, so re-running it never double-counts.",
        ].join("\n")
      );
    const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_churn_toggle")
        .setLabel(`Tracking: ${on ? "on" : "off"}`)
        .setStyle(on ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("config_churn_replay")
        .setLabel("Replay 30 Days")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(!on),
      new ButtonBuilder()
        .setCustomId("config_churn_planmix")
        .setLabel("Snapshot Plan Mix")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!on),
      new ButtonBuilder()
        .setCustomId("config_churn_reemit")
        .setLabel("Re-emit to InfluxDB")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!on),
      new ButtonBuilder().setCustomId("config_billing").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [row1] };
  }

  private buildDisputesConfigPanel() {
    const s = this.settingsStore;
    const listLine = (kind: BlockKind) => {
      const spec = RADAR_LISTS[kind];
      const id = s.radarListId(kind);
      return `• \`@${spec.alias}\` (${kind}): ${id ? `provisioned \`${id}\`` : "_not provisioned_"}`;
    };
    const embed = new EmbedBuilder()
      .setTitle("Dispute Settings")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Auto-cancel subscriptions on dispute:** ${s.disputeAutoCancelSub() ? "on" : "off"}`,
          `**Auto-block card+email+customer on dispute:** ${s.disputeAutoBlock() ? "on" : "off"}`,
          `**Auto-attach receipt as evidence on dispute:** ${s.disputeAutoAttachReceipt() ? "on" : "off"}. Stages the charge's receipt/invoice PDF in the \`receipt\` slot (submit stays manual)`,
          `**Evidence-due reminder lead:** ${s.disputeReminderDays()} day(s) before the deadline (≤1 ping / 24h / dispute)`,
          `**Urgent tier:** < ${s.disputeUrgentHours()}h to deadline with nothing submitted → red alert${
            s.disputeUrgentRoleId() ? ` + <@&${s.disputeUrgentRoleId()}> mention` : " (no role set; select one below to get pinged)"
          }`,
          `**Ratio thresholds:** warn ≥ ${s.disputeRatioWarnPct()}% · critical ≥ ${s.disputeRatioCriticalPct()}% (month VAMP-style figure) · current level: **${s.disputeRatioLastLevel()}**`,
          `**History backfill:** ${
            s.disputeBackfillDoneAt()
              ? `last run <t:${Math.floor(s.disputeBackfillDoneAt()!.getTime() / 1000)}:R>`
              : "_never run_: /billing → Disputes → Stats only covers disputes seen since the mirror existed"
          }`,
          "",
          "**Radar value lists** (the Stripe half of the blocklist):",
          listLine("card_fingerprint"),
          listLine("email"),
          listLine("customer_id"),
          listLine("ip_address"),
          "",
          "⚠️ Value lists only block payments once a **Radar rule references them**; rules can't be created via API. One-time setup in the Stripe Dashboard → Radar → Rules (needs **Radar for Fraud Teams**), e.g.:",
          "```",
          `Block if :card_fingerprint: in @${RADAR_LISTS.card_fingerprint.alias}`,
          `Block if :email: in @${RADAR_LISTS.email.alias}`,
          `Block if :customer: in @${RADAR_LISTS.customer_id.alias}`,
          `Block if :ip_address: in @${RADAR_LISTS.ip_address.alias}`,
          "```",
          "_Verify the attribute names against the rule editor's autocomplete; Stripe occasionally renames them._",
          "",
          "Reminders + ratio alerts post to the billing audit channel. The dispute looper ticks every 6h (**Run Check Now** forces one).",
        ].join("\n")
      );
    const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_disputes_toggle_cancel")
        .setLabel(`Auto-cancel: ${s.disputeAutoCancelSub() ? "on" : "off"}`)
        .setStyle(s.disputeAutoCancelSub() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("config_disputes_toggle_block")
        .setLabel(`Auto-block: ${s.disputeAutoBlock() ? "on" : "off"}`)
        .setStyle(s.disputeAutoBlock() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("config_disputes_toggle_receipt")
        .setLabel(`Auto-receipt: ${s.disputeAutoAttachReceipt() ? "on" : "off"}`)
        .setStyle(s.disputeAutoAttachReceipt() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_disputes_limits").setLabel("Set Thresholds").setStyle(ButtonStyle.Primary)
    );
    const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_disputes_radar").setLabel("Provision Radar Lists").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_disputes_backfill").setLabel("Backfill History").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_disputes_run_now").setLabel("Run Check Now").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("config_disputes_urgent_role_clear")
        .setLabel("Clear Urgent Role")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!s.disputeUrgentRoleId()),
      new ButtonBuilder().setCustomId("config_billing").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    const roleSelect = new RoleSelectMenuBuilder()
      .setCustomId("config_disputes_urgent_role")
      .setPlaceholder("Urgent dispute role (mentioned when < urgent-hours remain)");
    if (s.disputeUrgentRoleId()) roleSelect.setDefaultRoles(s.disputeUrgentRoleId()!);
    return {
      embeds: [embed],
      components: [new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(roleSelect), row1, row2],
    };
  }

  private buildStripeWebhookPanel() {
    const s = this.settingsStore;
    const base = s.resolvedPublicBaseUrl();
    const embed = new EmbedBuilder()
      .setTitle("Stripe Webhooks")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Status:** ${s.stripeWebhookEnabled() ? "on" : "off"}`,
          `**Endpoint URL:** ${base ? `\`${base}/stripe/webhook\`` : "⚠️ _no public URL: set one below_"}`,
          `**Registered endpoint:** ${s.stripeWebhookEndpointId() ? `\`${s.stripeWebhookEndpointId()}\`` : "_none_"}`,
          `**Signing secret:** ${s.stripeWebhookSecret() ? "stored ✅" : "_not set_"}`,
          "",
          "Alerts for **disputes** and **early-fraud warnings** post to the billing audit channel (or the audit log). The endpoint is registered automatically via the Stripe API (no dashboard needed).",
          "The signing secret is returned only once at creation; use **Rotate Secret** if it is ever lost.",
        ].join("\n")
      );
    const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_stripe_webhook_toggle")
        .setLabel(`Enabled: ${s.stripeWebhookEnabled() ? "on" : "off"}`)
        .setStyle(s.stripeWebhookEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_stripe_webhook_register").setLabel("Register / Reconcile").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_stripe_webhook_rotate").setLabel("Rotate Secret").setStyle(ButtonStyle.Danger)
    );
    const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_stripe_webhook_url").setLabel("Set Public URL").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_billing").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [row1, row2] };
  }

  private buildAuditPanel() {
    const s = this.settingsStore;
    const embed = new EmbedBuilder()
      .setTitle("Audit Log")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Channel:** ${s.auditLogChannelId() ? `<#${s.auditLogChannelId()}>` : "_not set: audit trail disabled_"}`,
          "",
          "Every action is posted here: tickets opened/closed/resolved/reopened, status changes, staff notes, canned responses, CSAT ratings, reminders, GitHub issues, and config changes.",
          "⚠️ Staff notes appear in this channel; make sure it is **staff-only**.",
        ].join("\n")
      );

    const channelSelect = new ChannelSelectMenuBuilder()
      .setCustomId("config_set_auditlogchannel")
      .setPlaceholder("Audit log channel")
      .addChannelTypes(ChannelType.GuildText);
    if (s.auditLogChannelId()) channelSelect.setDefaultChannels(s.auditLogChannelId()!);

    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_audit_clear_channel").setLabel("Clear Channel").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_reporting").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return {
      embeds: [embed],
      components: [new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(channelSelect), buttons],
    };
  }

  // Slimmed to connection basics: bridge behavior, SLA rules, automation and
  // maintenance moved to the /intercom command (icadmin_ hubs).
  private async buildIntercomPanel() {
    const s = this.settingsStore;
    const mask = (value: string | null) => (value ? `\u2022\u2022\u2022\u2022${value.slice(-4)}` : "_not set_");

    const operator = s.intercomOperatorAdminId();
    const admin = s.intercomAdminId();
    const authorLine = operator
      ? `Operator/Fin \`${operator}\`${admin ? ` (fallback admin \`${admin}\`)` : " \u26a0\ufe0f no fallback admin"}`
      : admin
        ? `Admin \`${admin}\``
        : "\u26a0\ufe0f _none: set secrets (auto-detect) or pick an admin_";

    const embed = new EmbedBuilder()
      .setTitle("Intercom Connection")
      .setColor(0x5865f2)
      .setDescription(
        [
          "Connection settings only; everything else lives in **/intercom** (Bridge · SLA Manager · Automation · Maintenance).",
          "",
          `**Mode:** ${s.intercomMode()} _(change it in /intercom → Bridge)_`,
          `**Region:** ${s.intercomRegion().toUpperCase()}`,
          `**Access token:** ${mask(s.intercomAccessToken())} · **Client secret:** ${s.intercomClientSecret() ? mask(s.intercomClientSecret()) : "_off_"}`,
          `**Authoring as:** ${authorLine}`,
          // Webhook health: without this line a dead Developer-Hub subscription
          // (or rotated secret) is indistinguishable from a quiet inbox.
          `**Last inbound webhook:** ${(() => {
            const at = s.intercomLastInboundAt();
            if (at) return `<t:${Math.floor(at.getTime() / 1000)}:R>`;
            return s.intercomClientSecret() ? "_never: check the Developer Hub subscription + endpoint URL_" : "_n/a (no client secret)_";
          })()}`,
          "",
          s.intercomClientSecret()
            ? `Webhook endpoint: \`POST <public-url>/intercom/webhook\` (signed via X-Hub-Signature). Topics needed: ${INTERCOM_WEBHOOK_TOPICS.join(", ")}. Extra subscriptions are ignored at the door; subscribing everything is fine. Canvas inbox app: \`POST <public-url>/intercom/inbox-app/initialize\` + \`/submit\`.`
            : "_No client secret set; the inbound webhook stays disabled (needed for bi mode and the push-mode agent warning)._",
        ].join("\n")
      );

    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_intercom_secrets").setLabel("Set Secrets").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_intercom_admin").setLabel("Pick Admin").setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId("config_intercom_region")
        .setLabel(`Region: ${s.intercomRegion().toUpperCase()}`)
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_integrations").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [buttons] };
  }

  // /config → Intercom → Inactivity: the workspace sweeper for NATIVE
  // (unbridged) conversations/tickets: Intercom's own workflow triggers never
  // fire on API-created objects, so the bot is the automation engine. Bridged
  // tickets keep their per-ticket timers (tag reminder settings).
  private buildAiPanel() {
    const s = this.settingsStore;
    const last = s.kbLastRefreshAt();
    const embed = new EmbedBuilder()
      .setTitle("AI (dispute evidence)")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Model:** \`${s.aiModel()}\` · dispute-evidence drafts (/billing → Disputes)`,
          `**Speed limits:** effort \`${s.aiEffortAsk()}\`, ≤ $${s.aiMaxBudgetUsdAsk()}/run`,
          "",
          `**Knowledge-base auto-refresh:** ${s.kbRefreshEnabled() ? `on, every ${s.kbRefreshIntervalHours()}h` : "off"}`,
          `**Last refresh:** ${last ? `<t:${Math.floor(last.getTime() / 1000)}:R>` : "_never_"}`,
          "",
          "Evidence drafts ground policy text by searching the Postiz source + docs snapshots in `search/`; the refresh downloads fresh GitHub tarballs so drafts track upstream. The model is free-text; any Claude alias/id the CLI accepts works.",
        ].join("\n")
      );

    const modelRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_ai_model").setLabel("Set Model").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_ai_perf").setLabel("Speed Limits").setStyle(ButtonStyle.Secondary)
    );
    const kbRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_toggle_kb")
        .setLabel(`Auto-refresh: ${s.kbRefreshEnabled() ? "on" : "off"}`)
        .setStyle(s.kbRefreshEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_kb_interval").setLabel("Refresh Interval").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_kb_refresh_now").setLabel("Refresh Now").setStyle(ButtonStyle.Secondary)
    );
    const navRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_aianalytics").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [modelRow, kbRow, navRow] };
  }

  private buildSentryPanel() {
    const s = this.settingsStore;
    const mask = (value: string | null) => (value ? `••••${value.slice(-8)}` : "_not set_");
    const dsn = s.sentryDsn();
    const statusLine = !dsn
      ? "**off**: no DSN configured"
      : sentryActive()
        ? "**live**: errors, traces, logs, metrics and profiles are being sent"
        : "**configured, not active** ⚠️. Restart the bot to apply";

    const embed = new EmbedBuilder()
      .setTitle("Sentry Observability")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Status:** ${statusLine}`,
          "",
          `**DSN:** ${mask(dsn)}`,
          `**Environment:** \`${s.sentryEnvironment()}\` · **Release:** \`${appRelease()}\``,
          `**Traces sample rate:** ${s.sentryTracesSampleRate()} · **Profiles sample rate:** ${s.sentryProfilesSampleRate()}`,
          `**Logs:** ${s.sentryLogsEnabled() ? "on" : "off"} · **Debug:** ${s.sentryDebug() ? "on" : "off"} · **Default PII:** ${s.sentrySendDefaultPii() ? "on" : "off"}`,
          `**AI content capture:** ${s.sentryAiRecordContent() ? "on: prompts/responses/tool I/O recorded on AI spans" : "off: AI metadata only (tokens, cost, tools)"}`,
          "",
          "First-time enable and rate/environment/logs/PII/AI changes apply live. Changing an **active DSN**, toggling **debug**, and first-enabling **console capture** or **profiling** need a restart.",
          "Traces 0 = keep instrumentation but send nothing; fully off = clear the DSN + restart.",
        ].join("\n")
      );

    const setupButtons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_sentry_dsn").setLabel("Set DSN").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_sentry_options").setLabel("Rates & Environment").setStyle(ButtonStyle.Primary)
    );

    const toggleButtons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_sentry_toggle_logs")
        .setLabel(`Logs: ${s.sentryLogsEnabled() ? "on" : "off"}`)
        .setStyle(s.sentryLogsEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("config_sentry_toggle_debug")
        .setLabel(`Debug: ${s.sentryDebug() ? "on" : "off"}`)
        .setStyle(s.sentryDebug() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("config_sentry_toggle_pii")
        .setLabel(`Default PII: ${s.sentrySendDefaultPii() ? "on" : "off"}`)
        .setStyle(s.sentrySendDefaultPii() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("config_sentry_toggle_ai")
        .setLabel(`AI content: ${s.sentryAiRecordContent() ? "on" : "off"}`)
        .setStyle(s.sentryAiRecordContent() ? ButtonStyle.Success : ButtonStyle.Secondary)
    );

    const actionButtons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_sentry_test")
        .setLabel("Send test event")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(!sentryActive()),
      new ButtonBuilder().setCustomId("config_integrations").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [setupButtons, toggleButtons, actionButtons] };
  }

  // /config → Integrations → Sentry Feedback: User Feedback widget → Intercom
  // import (agents reply in Intercom; Intercom emails the submitter). Async:
  // shows live ledger counters and the resolved team name.
  private async buildSentryFeedbackPanel() {
    const s = this.settingsStore;
    const stateLabel: Record<SecretState, string> = {
      none: "_not set_",
      local: "stored (local encryption)",
      "local-unreadable": "⚠️ stored but unreadable: re-enter",
      vault: "stored (Vault)",
      "vault-unreachable": "stored (Vault) ⚠️ unreachable right now",
    };
    const base = s.resolvedPublicBaseUrl();
    const watermark = s.sentryFeedbackWatermarkAt();
    const lastSync = s.sentryFeedbackLastSyncAt();
    const lastAttempt = s.sentryFeedbackLastAttemptAt();
    // Backticked into the embed, so a backtick in the upstream message would
    // break out of the span.
    const lastError = s.sentryFeedbackLastError()?.replace(/`/g, "'") ?? null;
    const [counts, awaitingReplay, lastImport, failures, lastFailure, looper] = await Promise.all([
      this.sentryFeedback?.statusCounts().catch(() => null) ?? null,
      this.sentryFeedback?.countSkippedForRetry().catch(() => null) ?? null,
      this.sentryFeedback?.lastImportedAt().catch(() => null) ?? null,
      this.sentryFeedback?.countFailed().catch(() => null) ?? null,
      this.sentryFeedback?.lastFailure().catch(() => null) ?? null,
      this.temporalOps?.producers.looperHealth(SINGLETONS.sentryFeedback) ?? null,
    ]);
    // The import runs in a Temporal looper, so "configured and enabled" says
    // nothing about whether anything is actually driving it. A wedged or
    // missing run is the one fault the settings alone cannot show.
    const looperLine =
      looper == null
        ? "_unknown (Temporal unreachable)_"
        : looper.wedged
          ? `⚠️ wedged on a failing workflow task (attempt ${looper.taskAttempt}): restarted on the next boot`
          : looper.status === "RUNNING"
            ? "running"
            : `⚠️ ${looper.status.toLowerCase()} (no run is driving the poll)`;
    const teamId = s.sentryFeedbackTeamId();
    const teamName = teamId ? await this.intercomClient.getTeamNameCached(teamId).catch(() => null) : null;
    const projects = s.sentryFeedbackProjectSlugs();
    const ticketTypeId = s.sentryFeedbackTicketTypeId();
    let ticketTypeLabel = "_conversation only_";
    if (ticketTypeId) {
      const type = (await this.intercomClient.listTicketTypes().catch(() => null))?.find((t) => t.id === ticketTypeId);
      ticketTypeLabel = type ? `${type.name} (${type.category ?? "?"})` : `id ${ticketTypeId}`;
    }

    const statusLine =
      !s.sentryReadToken() || !s.sentryOrgSlug()
        ? "**not configured**: set the read token and org slug below"
        : !watermark
          ? "**never enabled**: toggling on stamps the import floor (older feedback never imports)"
          : s.sentryReadEnabled()
            ? lastError || looper?.wedged || (looper != null && looper.status !== "RUNNING")
              ? "⚠️ **degraded**: the poll is not importing cleanly (see Looper, Last attempt and Failed below)"
              : "**on**: 1-min poll (Sentry issue webhooks do not emit widget feedback)"
            : "**off** (Sync Now still runs a one-shot test)";

    const embed = new EmbedBuilder()
      .setTitle("Sentry Feedback → Intercom")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Status:** ${statusLine}`,
          "",
          `**Org:** ${s.sentryOrgSlug() ? `\`${s.sentryOrgSlug()}\`` : "_not set_"} · **Region:** ${s.sentryReadRegion().toUpperCase()}`,
          `**Projects:** ${projects.length ? projects.map((p) => `\`${p}\``).join(", ") : "_all_"}`,
          `**Read token:** ${stateLabel[s.secretState("sentryReadToken")]} · **Webhook secret:** ${stateLabel[s.secretState("sentryWebhookSecret")]}`,
          `**Ticket type:** ${ticketTypeLabel} · **Team routing:** ${teamId ? (teamName ?? `id ${teamId}`) : "_unassigned_"}`,
          `**Import floor:** ${watermark ? `<t:${Math.floor(watermark.getTime() / 1000)}:f>` : "_not stamped_"} · **Last sync:** ${lastSync ? `<t:${Math.floor(lastSync.getTime() / 1000)}:R>` : "_never_"}`,
          // The line below is the whole point: a completed tick moves both
          // stamps, so a fresh attempt next to a stale sync (plus the reason)
          // is a tick that has been failing. It is unconditional because the
          // most important value it can hold is "never": that is a tick that
          // is not running AT ALL, which used to look exactly like a quiet
          // inbox.
          `${lastError ? "⚠️ " : ""}**Last attempt:** ${lastAttempt ? `<t:${Math.floor(lastAttempt.getTime() / 1000)}:R>` : "**never**"} · ${lastError ? `\`${lastError}\`` : "completed"} · **Looper:** ${looperLine}`,
          `**Imported:** ${counts?.imported ?? 0} · **Skipped (no email):** ${counts?.skippedNoEmail ?? 0} · **Awaiting replay:** ${awaitingReplay ?? 0}`,
          // Failed items are the difference between a quiet inbox and a queue
          // that is stuck: one submission Intercom refuses used to stall every
          // newer import silently, so the count and the reason are on the panel.
          `**Failed:** ${failures ? `${failures.retryable} retrying · ${failures.parked} parked` : "0"}${
            failures && failures.retryable + failures.parked > 0 && lastFailure?.error
              ? ` · latest ${lastFailure.sentryShortId ? `\`${lastFailure.sentryShortId}\`` : `issue ${lastFailure.sentryIssueId}`}: \`${lastFailure.error.replace(/`/g, "'")}\``
              : ""
          }`,
          `**Last import:** ${lastImport ? `<t:${Math.floor(lastImport.getTime() / 1000)}:R>` : "_never_"}`,
          `**Webhook URL:** ${base ? `\`${base}/sentry/webhook\`` : "⚠️ _no public URL: set one via Billing → Stripe Webhooks_"}`,
          "",
          "Each User Feedback widget item becomes an Intercom conversation authored by the submitter (email contact): replies are emailed to them and their answers thread back. Feedback with no resolvable identity is parked and re-examined once (Awaiting replay). Create a Sentry **internal integration** (token scopes `org:read project:read event:read`). The 1-min poll owns delivery: Sentry's `issue.created` webhook does not emit widget feedback. A webhook is optional; verified posts accelerate a poll and unsigned posts are rejected. Feedback Sentry marks as spam is excluded: move a legitimate submission to Sentry's feedback Inbox, then Sync Now.",
          "Feedback conversations get agent-idle notes but are never nagged, auto-closed or SLA-clocked. Disabling keeps the import floor: a re-enable imports the gap. **Import Floor** moves that line by hand: forward to write off a backlog (skipped for good), back to re-examine it (already-imported feedback is deduped).",
        ].join("\n")
      );

    const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_sentryfeedback_toggle")
        .setLabel(`Enabled: ${s.sentryReadEnabled() ? "on" : "off"}`)
        .setStyle(s.sentryReadEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_sentryfeedback_creds").setLabel("Credentials").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_sentryfeedback_scope").setLabel("Org & Projects").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_sentryfeedback_floor").setLabel("Import Floor").setStyle(ButtonStyle.Secondary)
    );
    const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_sentryfeedback_tickettype").setLabel("Ticket Type").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_sentryfeedback_team").setLabel("Team Routing").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_sentryfeedback_sync_now").setLabel("Sync Now").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_integrations").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [row1, row2] };
  }

  // Waits for a Sentry feedback tick attempt newer than `since`, re-reading
  // BotSettings because the worker writes it (same process today, but the
  // panel must not depend on that). ~12s: the signal has to reach the looper
  // and the tick itself talks to Sentry and Intercom. Returns the audit line.
  private async awaitSentryFeedbackAttempt(since: number): Promise<string> {
    for (let i = 0; i < 24; i++) {
      await new Promise((r) => setTimeout(r, 500));
      await this.settingsStore.refreshSettings().catch(() => {});
      const at = this.settingsStore.sentryFeedbackLastAttemptAt()?.getTime() ?? 0;
      if (at > since) {
        const error = this.settingsStore.sentryFeedbackLastError();
        return error ? `reported: ${error}` : "completed";
      }
    }
    // Nothing stamped in 12s. A tick that is merely slow is normal, but a
    // looper that is wedged or gone NEVER stamps, and that is the case worth
    // naming: the signal was accepted by Temporal and then read by nobody.
    const looper = await (this.temporalOps?.producers.looperHealth(SINGLETONS.sentryFeedback) ?? Promise.resolve(null));
    if (looper?.wedged) return `not picked up: the looper is wedged (task attempt ${looper.taskAttempt})`;
    if (looper != null && looper.status !== "RUNNING") return `not picked up: the looper is ${looper.status.toLowerCase()}`;
    return "signalled, still running (reopen the panel for the outcome)";
  }

  // /config → Integrations → Postiz Lookup: resolves a support contact to a
  // Postiz account (user, organization, plan tier). Read-only against the
  // platform; the key is write-only here and never echoed back.
  private buildPostizLookupPanel() {
    const s = this.settingsStore;
    const stateLabel: Record<SecretState, string> = {
      none: "_not set_",
      local: "stored (local encryption)",
      "local-unreadable": "⚠️ stored but unreadable: re-enter",
      vault: "stored (Vault)",
      "vault-unreachable": "stored (Vault) ⚠️ unreachable right now",
    };
    // POSTIZ_ADMIN_TOKEN overrides the stored key. The panel keeps accepting
    // edits (they land in BotSettings and wait), so it has to say which value
    // is actually in force.
    const pin = envPin("postizApiKey");
    const keyLine = pin
      ? `pinned by \`${pin}\` _(stored value: ${stateLabel[s.secretState("postizApiKey")]})_`
      : stateLabel[s.secretState("postizApiKey")];

    const statusLine = !s.postizBaseUrl()
      ? "**not configured**: set the backend base URL below"
      : !s.postizApiKey()
        ? "**not configured**: set the API key below"
        : s.postizLookupEnabled()
          ? "**on**: tickets resolve their Postiz account at creation"
          : "**off**: nothing looks anything up (existing stamps are kept)";

    const embed = new EmbedBuilder()
      .setTitle("Postiz Platform Lookup")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Status:** ${statusLine}`,
          "",
          `**Base URL:** ${s.postizBaseUrl() ? `\`${s.postizBaseUrl()}\`` : "_not set_"}`,
          `**API key:** ${keyLine}`,
          "",
          "Resolves a support contact to a Postiz user, organization and plan. Feeds the identity stamped on new tickets, the `postiz.*` SLA conditions, `/postiz`, `/search-tickets postiz_id`, and the Postiz ID path in **/billing**.",
          "The key is an **organization API key** from the platform, sent as-is. Its organization must contain a superadmin user and hold an active subscription, or every call is rejected. Use Test Connection below: it names which of those checks failed.",
          "Point the base URL at the **backend** (where `/public/v1` lives), not the frontend.",
        ].join("\n")
      );

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_postiz_toggle")
        .setLabel(`Enabled: ${s.postizLookupEnabled() ? "on" : "off"}`)
        .setStyle(s.postizLookupEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_postiz_creds").setLabel("Base URL & Key").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_postiz_test").setLabel("Test Connection").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_integrations").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [row] };
  }

  // /config → Analytics: InfluxDB export + AI ticket scoring. Async because it
  // shows live pipeline state (unscored count, in-flight batch).
  private async buildAnalyticsPanel() {
    const s = this.settingsStore;
    const mask = (value: string | null) => (value ? `••••${value.slice(-6)}` : "_not set_");
    const tokenLine = s.influxTokenUnreadable()
      ? "⚠️ stored token can't be decrypted (key source rotated): re-enter it"
      : mask(s.influxToken());

    const embed = new EmbedBuilder()
      .setTitle("Analytics: InfluxDB")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**InfluxDB export:** ${
            influxActive()
              ? `**live** → \`${s.influxUrl()}\` org \`${s.influxOrg()}\` bucket \`${s.influxBucket()}\``
              : s.influxEnabled()
                ? "**enabled but inactive** ⚠️. Set url, org, bucket and token"
                : "**off**"
          }`,
          `**Token:** ${tokenLine}`,
          `**Rebuild:** ${this.analyticsRebuildLine()}`,
          "",
          "Exports billing/dispute gauges, Intercom bridge health and AI run costs. Settings apply live on save.",
        ].join("\n")
      );

    const influxRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_analytics_influx").setLabel("Influx Settings").setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId("config_analytics_toggle_influx")
        .setLabel(`Influx: ${s.influxEnabled() ? "on" : "off"}`)
        .setStyle(s.influxEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("config_analytics_test")
        .setLabel("Send test point")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(!influxActive()),
      new ButtonBuilder().setCustomId("config_aianalytics").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    const rebuildRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_analytics_rebuild")
        .setLabel("Full rebuild")
        .setStyle(ButtonStyle.Danger)
        // Nothing to rebuild into when the exporter is inactive, and a second
        // run while one is in flight would fight it for the same bucket.
        .setDisabled(!influxActive() || s.analyticsRebuildActive())
    );

    return { embeds: [embed], components: [influxRow, rebuildRow] };
  }

  // Rebuild state for the Analytics panel, INCLUDING what the last run actually
  // did.
  //
  // The counters are here rather than only in the audit-channel embed because
  // the first real run posted no embed at all: the billing audit channel is
  // optional and postBillingAuditEmbed returns silently when it is unset, so a
  // completed rebuild was indistinguishable from one that never ran. A result
  // nobody can see is the same as no result.
  private analyticsRebuildLine(): string {
    const s = this.settingsStore;
    const phase = s.analyticsRebuildPhase();
    if (phase) {
      const since = s.analyticsRebuildStartedAt();
      const mins = since ? Math.round((Date.now() - since.getTime()) / 60_000) : 0;
      return `**running**: ${phase} (${mins}m)`;
    }
    const done = s.analyticsRebuildDoneAt();
    if (!done) return "never run";

    const when = `<t:${Math.floor(done.getTime() / 1000)}:R>`;
    const stats = s.analyticsRebuildStats();
    if (!stats) return `last run ${when}`;
    if (typeof stats.error === "string" && stats.error) {
      return `last run ${when} ⚠️ **failed**: ${String(stats.error).slice(0, 140)}`;
    }

    const n = (k: string): number => (typeof stats[k] === "number" ? (stats[k] as number) : 0);
    const points = n("points") + n("catchUpPoints");
    return [
      `last run ${when} ✅`,
      `↳ ${n("moneyScanned")} scanned · ${n("moneyCreated")} new · ${n("moneyRepaired")} repaired · ` +
        `${n("discountRows")} discount row(s) · ${n("retiredEstimates")} estimate(s) retired`,
      `↳ **${points}** point(s) written to InfluxDB` +
        (points === 0 ? ": ⚠️ nothing was emitted, so the bucket is empty" : ""),
    ].join("\n");
  }

  // One-line Vault state for the main config panel's Infrastructure field.
  private vaultStatusLine(): string {
    const s = this.settingsStore;
    const service = this.vault?.service;
    if (!service || !s.vaultEnabled()) return "off";
    switch (service.state()) {
      case "denied":
        return "on ⚠️ token rejected";
      case "down":
        return "on ⚠️ unreachable";
      case "unconfigured":
        return "enabled ⚠️ incomplete config";
      default:
        return s.vaultMigratedAt() ? "on → secrets in Vault" : "connected, not migrated";
    }
  }

  // /config → Vault: connection, storage cutover state, per-secret placement,
  // migrate/reverse actions. Async for the session-token envelope census.
  // ---- /config → Temporal (connection status, kill switch, deployment
  // version, schedules, migration import). The only ops window besides the
  // Temporal Web UI; prod has no terminal. ----


  private async buildTemporalPanel() {
    const s = this.settingsStore;
    const ops = this.temporalOps;
    const lines: string[] = [];
    const rel = (d: Date) => `<t:${Math.floor(d.getTime() / 1000)}:R>`;

    if (!ops) {
      lines.push("Temporal stack not wired (worker-only process?).");
    } else {
      const svc = ops.service;
      const cfg = svc.envConfig();
      const state = svc.state();
      const configError = svc.configError();
      lines.push(
        `**Connection:** ${
          state === "up" ? "✅ up" : state === "down" ? `❌ down${svc.downSince() ? ` since ${rel(svc.downSince()!)}` : ""}` : `⚪ not configured${configError ? `: ${configError}` : ""}`
        }`,
        `**Address / namespace:** \`${cfg.address || "N/A"}\` · \`${cfg.namespace || "N/A"}\` · queue \`${cfg.taskQueue}\`${
          cfg.tlsEnabled && cfg.tlsServerName ? ` · SNI \`${cfg.tlsServerName}\`` : ""
        }`,
        // Plaintext is a legitimate setup (private-network frontend), but it
        // is never left implicit: an unencrypted hop stays visible here.
        `**Transport:** ${cfg.tlsEnabled ? "🔒 mTLS" : "⚠️ plaintext (TLS off; only safe on a private network)"}`
      );
      // TEMPORAL_* env vars override the stored connection values; name them
      // so a value that ignores the Connection modal is never a mystery.
      const pinnedConn = (["temporalAddress", "temporalNamespace", "temporalTaskQueue", "temporalDeploymentName", "temporalTlsEnabled", "temporalTlsServerName"] as const)
        .map((f) => envPin(f))
        .filter((n): n is string => n != null);
      if (pinnedConn.length) lines.push(`> _pinned by the environment: ${pinnedConn.map((n) => `\`${n}\``).join(", ")}_`);
      const cert = svc.certInfo();
      const certSource = svc.tlsSource();
      // Certs stay stored while TLS is off, so the row stays, flagged unused
      // rather than hidden, which keeps re-enabling a one-button move.
      lines.push(
        `**Client cert:** ${
          cert
            ? `SHA-256 \`${cert.fingerprint256.replace(/:/g, "").slice(0, 16).toLowerCase()}…\` · expires ${rel(cert.notAfter)}${cert.daysLeft < 30 ? " ⚠️" : ""}${
                certSource === "env-files" ? " · from `TEMPORAL_TLS_*_FILE` (Vault KV empty)" : ""
              }${cfg.tlsEnabled ? "" : " · _unused while TLS is off_"}`
            : cfg.tlsEnabled
              ? "_not entered (Certificates below, stored in Vault KV; `TEMPORAL_TLS_CERT_FILE`/`KEY_FILE` is the offline fallback)_"
              : "_none stored, not needed while TLS is off_"
        }`
      );
      const buf = svc.bufferStats();
      lines.push(`**Retry buffer:** ${buf.size}/${buf.capacity} buffered · ${buf.droppedTotal} dropped`);
      lines.push(`**Search attributes:** ${describeSaResult(svc.searchAttributeStatus())}`);
      const v = ops.workerManager.deploymentVersion();
      const promoted = ops.workerManager.promoted();
      lines.push(
        `**Worker:** ${ops.workerManager.running() ? "✅ polling" : "⏹️ stopped"} · build \`${v.buildId}\` (deployment \`${v.deploymentName}\`)${
          promoted === true ? " · current" : promoted === false ? " · ⚠️ NOT promoted to current" : ""
        }${buildIdIsDegenerate(v.buildId) ? " · ⚠️ degenerate build id (package version: every deploy looks identical; rebuild with the stamped buildInfo.json in dist)" : ""}`,
        `**Background work:** ${s.temporalEnabled() ? "running (worker active)" : "⏸️ paused: signals park server-side until resumed"}${
          envPin("temporalEnabled") ? ` _(pinned by \`${envPin("temporalEnabled")}\`)_` : ""
        }`
      );

      // Live readouts, best-effort with a short budget: a down server must
      // not wedge the panel.
      try {
        const report = await Promise.race([
          svc.testConnection(),
          new Promise<null>((r) => setTimeout(() => r(null), 3000)),
        ]);
        if (report?.visibilityOk) lines.push(`**Running workflows:** ${report.runningWorkflows}`);
        if (report?.currentVersion) lines.push(`**Deployment current version:** \`${report.currentVersion}\``);
        // Per-looper state. Healthy loopers collapse to a count; anything not
        // running is named, because a singleton that is wedged or gone means
        // its whole feature has silently stopped.
        const loopers = await Promise.race([
          ops.producers.looperHealthAll(),
          new Promise<null>((r) => setTimeout(() => r(null), 3000)),
        ]);
        if (loopers) {
          const faulted = loopers.filter((l) => l.health.wedged || l.health.status !== "RUNNING");
          lines.push(
            `**Loopers:** ${loopers.length - faulted.length}/${loopers.length} running${
              faulted.length
                ? ` · ⚠️ ${faulted
                    .map((l) => `\`${l.workflowId}\` ${l.health.wedged ? `wedged (task attempt ${l.health.taskAttempt})` : l.health.status.toLowerCase()}`)
                    .join(", ")}, restarted on the next boot`
                : ""
            }`
          );
        }
      } catch {
        // panel stays useful without live counts
      }
    }

    const embed = new EmbedBuilder().setTitle("Temporal").setColor(0x5865f2).setDescription(lines.join("\n"));
    const row1 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_temporal_toggle")
        .setLabel(
          `${s.temporalEnabled() ? "Background work: running" : "Background work: paused"}${envPin("temporalEnabled") ? " (env)" : ""}`
        )
        .setStyle(s.temporalEnabled() ? ButtonStyle.Success : ButtonStyle.Danger),
      new ButtonBuilder().setCustomId("config_temporal_conn").setLabel("Connection").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_temporal_certs").setLabel("Certificates").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_temporal_test").setLabel("Test Connection").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_infra").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );
    const row2 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_temporal_tls")
        .setLabel(`${s.temporalTlsEnabled() ? "TLS: on (mTLS)" : "TLS: off (plaintext)"}${envPin("temporalTlsEnabled") ? " (env)" : ""}`)
        .setStyle(s.temporalTlsEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_temporal_sa").setLabel("Ensure Search Attributes").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_temporal_pause").setLabel("Pause Schedules").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_temporal_unpause").setLabel("Unpause Schedules").setStyle(ButtonStyle.Secondary)
    );
    const row3 = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_temporal_kb").setLabel("Refresh KB Now").setStyle(ButtonStyle.Secondary)
    );
    return { embeds: [embed], components: [row1, row2, row3] };
  }

  // All config_temporal* buttons (delegated from handleConfigButton; admin was
  // already re-checked there).
  private async handleTemporalConfigButton(interaction: ButtonInteraction, id: string): Promise<void> {
    const s = this.settingsStore;
    const ops = this.temporalOps;
    if (!ops) {
      await interaction.reply({ embeds: [makeEmbed("Temporal stack is not wired in this process.", COLORS.warn)], flags: 64 });
      return;
    }

    if (id === "config_temporal") {
      await interaction.deferUpdate();
      await interaction.editReply(await this.buildTemporalPanel());
      return;
    }

    if (id === "config_temporal_toggle") {
      const enabling = !s.temporalEnabled();
      if (enabling && !ops.service.configured()) {
        await interaction.reply({
          embeds: [
            makeEmbed(
              `Can't enable Temporal: ${ops.service.configError() ?? "not configured"}.\nSet address + namespace via **Connection**${s.temporalTlsEnabled() ? " and enter the mTLS certs via **Certificates**" : ""}.`,
              COLORS.danger
            ),
          ],
          flags: 64,
        });
        return;
      }
      await interaction.deferUpdate();
      await s.updateTemporal({ temporalEnabled: enabling });
      // TEMPORAL_ENABLED overrides the stored flag, so the worker follows the
      // EFFECTIVE value: a stored flip must not drain a worker the env pins on.
      const pinnedBy = envPin("temporalEnabled");
      const effective = s.temporalEnabled();
      try {
        await ops.setEnabled(effective);
        this.auditConfig(
          interaction,
          `Temporal background work → ${enabling ? "running" : "paused (worker drained)"}${
            pinnedBy ? ` (inert: pinned ${effective ? "running" : "paused"} by ${pinnedBy})` : ""
          }`
        );
        if (pinnedBy) {
          await interaction.followUp({
            embeds: [
              makeEmbed(
                `\`${pinnedBy}\` is set in the environment and overrides this toggle: background work stays **${
                  effective ? "running" : "paused"
                }**. The new value is stored and takes effect once that variable is removed.`,
                COLORS.warn
              ),
            ],
            flags: 64,
          });
        }
      } catch (e) {
        await s.updateTemporal({ temporalEnabled: !enabling });
        await interaction.followUp({
          embeds: [
            makeEmbed(
              `Switching failed; the toggle was rolled back: ${(e instanceof Error ? e.message : String(e)).slice(0, 500)}`,
              COLORS.danger
            ),
          ],
          flags: 64,
        });
      }
      await interaction.editReply(await this.buildTemporalPanel());
      return;
    }

    if (id === "config_temporal_tls") {
      const enabling = !s.temporalTlsEnabled();
      // Turning TLS ON without material would drop the connection to "not
      // configured" the moment it is saved, so refuse up front.
      if (enabling && !ops.service.tlsMaterial()) {
        await interaction.reply({
          embeds: [
            makeEmbed(
              "Can't enable TLS: no mTLS client cert/key available. Enter them via **Certificates** (stored in Vault KV) first.",
              COLORS.danger
            ),
          ],
          flags: 64,
        });
        return;
      }
      await interaction.deferUpdate();
      await s.updateTemporal({ temporalTlsEnabled: enabling });
      await ops.service.reconfigure();
      const pinnedBy = envPin("temporalTlsEnabled");
      const effective = s.temporalTlsEnabled();
      this.auditConfig(
        interaction,
        `Temporal transport → ${enabling ? "mTLS" : "plaintext (TLS off)"}${
          pinnedBy ? ` (inert: pinned ${effective ? "mTLS" : "plaintext"} by ${pinnedBy})` : ""
        }`
      );
      await interaction.editReply(await this.buildTemporalPanel());
      await interaction.followUp({
        embeds: [
          makeEmbed(
            [
              pinnedBy
                ? `\`${pinnedBy}\` is set in the environment and overrides this toggle: the connection stays **${
                    effective ? "mTLS" : "plaintext"
                  }**. The new value is stored and takes effect once that variable is removed.`
                : `Transport is now **${enabling ? "mTLS" : "plaintext"}**.${
                    enabling ? "" : " Only do this when the frontend is reachable over a private network."
                  }`,
              // Same caveat as the Connection modal: NativeConnection is built
              // once at worker start and does not hot-swap.
              this.settingsStore.temporalEnabled() && ops.workerManager.running()
                ? "⚠️ The running worker keeps its old connection. Toggle **Background work** off/on to apply this."
                : "",
            ]
              .filter(Boolean)
              .join("\n"),
            pinnedBy ? COLORS.warn : enabling ? COLORS.success : COLORS.warn
          ),
        ],
        flags: 64,
      });
      return;
    }

    if (id === "config_temporal_test") {
      await interaction.deferReply({ flags: 64 });
      const r = await ops.service.testConnection();
      const line = (label: string, ok: boolean, err?: string | null, extra?: string) =>
        `**${label}:** ${ok ? `✅ ok${extra ? `: ${extra}` : ""}` : `❌ ${err ?? "failed"}`}`;
      await interaction.editReply({
        embeds: [
          makeEmbed(
            [
              line("Config", r.configured, r.configError),
              line("gRPC health", r.healthOk, r.healthError),
              line("Namespace", r.namespaceOk, r.namespaceError),
              line("Deployment", r.deploymentFound, r.deploymentError ?? "not found yet (registers on first worker poll)", r.currentVersion ? `current \`${r.currentVersion}\`` : undefined),
              line("Visibility", r.visibilityOk, r.visibilityError, r.runningWorkflows != null ? `${r.runningWorkflows} running` : undefined),
              line("Search attributes", r.searchAttributesOk, r.searchAttributesDetail, r.searchAttributesOk ? (r.searchAttributesDetail ?? undefined) : undefined),
            ].join("\n"),
            r.configured && r.healthOk && r.namespaceOk ? COLORS.success : COLORS.warn
          ),
        ],
      });
      return;
    }

    if (id === "config_temporal_conn") {
      const cfg = ops.service.envConfig();
      const modal = new ModalBuilder().setCustomId("config_temporal_conn_modal").setTitle("Temporal Connection");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("address")
            .setLabel("Address (host:port of the frontend)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(cfg.address)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("namespace")
            .setLabel("Namespace")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(cfg.namespace)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("task_queue")
            .setLabel("Task queue")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(cfg.taskQueue)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("deployment")
            .setLabel("Deployment name (worker versioning)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(cfg.deploymentName)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("tls_server_name")
            .setLabel("TLS server name (SNI; when dialing by IP)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(cfg.tlsServerName ?? "")
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_temporal_certs") {
      // Never prefilled: cert/key material must not round-trip through Discord.
      const modal = new ModalBuilder().setCustomId("config_temporal_certs_modal").setTitle("Temporal mTLS Certificates");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder().setCustomId("cert").setLabel("Client certificate (PEM)").setStyle(TextInputStyle.Paragraph).setRequired(true)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder().setCustomId("key").setLabel("Client private key (PEM)").setStyle(TextInputStyle.Paragraph).setRequired(true)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder().setCustomId("ca").setLabel("Server CA (PEM, optional)").setStyle(TextInputStyle.Paragraph).setRequired(false)
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_temporal_sa") {
      await interaction.deferReply({ flags: 64 });
      const r = await ops.service.ensureSearchAttributesNow();
      this.auditConfig(interaction, `Temporal search attributes → ${describeSaResult(r)}`);
      await interaction.editReply({
        embeds: [
          makeEmbed(
            [
              `**Result:** ${describeSaResult(r)}`,
              ...(r.added.length > 0 ? [`Registered: ${r.added.map((n) => `\`${n}\``).join(", ")}`] : []),
              ...(r.present.length > 0 ? [`Already present: ${r.present.map((n) => `\`${n}\``).join(", ")}`] : []),
              ...(r.mismatched.length > 0
                ? [`⚠️ Type mismatch (must be fixed on the server, cannot be re-typed here): ${r.mismatched.map((n) => `\`${n}\``).join(", ")}`]
                : []),
            ].join("\n"),
            r.ok ? COLORS.success : COLORS.warn
          ),
        ],
      });
      return;
    }

    if (id === "config_temporal_pause" || id === "config_temporal_unpause") {
      await interaction.deferReply({ flags: 64 });
      const pause = id === "config_temporal_pause";
      const client = await ops.service.client();
      if (!client) {
        await interaction.editReply({ embeds: [makeEmbed("Temporal is unreachable.", COLORS.danger)] });
        return;
      }
      let touched = 0;
      try {
        for await (const sched of client.schedule.list()) {
          const handle = client.schedule.getHandle(sched.scheduleId);
          if (pause) await handle.pause(`paused via /config by ${interaction.user.username}`);
          else await handle.unpause(`unpaused via /config by ${interaction.user.username}`);
          touched++;
        }
        this.auditConfig(interaction, `Temporal schedules → ${pause ? "paused" : "unpaused"} (${touched})`);
        await interaction.editReply({
          embeds: [makeEmbed(`${pause ? "Paused" : "Unpaused"} ${touched} schedule(s).`, COLORS.success)],
        });
      } catch (e) {
        await interaction.editReply({
          embeds: [makeEmbed(`Schedule update failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 500)}`, COLORS.danger)],
        });
      }
      return;
    }

    if (id === "config_temporal_kb") {
      await interaction.deferReply({ flags: 64 });
      const r = await ops.producers.kbRefreshNow();
      await interaction.editReply({
        embeds: [
          makeEmbed(
            r.ok ? "Triggered a KB refresh via Temporal." : `Couldn't trigger the KB refresh: ${r.error ?? "Temporal unreachable"}.`,
            r.ok ? COLORS.success : COLORS.danger
          ),
        ],
      });
      return;
    }
  }

  // Certificates modal: validate before storing (Vault KV "temporal" entry);
  // the reply shows fingerprint + expiry ONLY, never any PEM/key material.
  private async handleTemporalCertsModal(interaction: ModalSubmitInteraction): Promise<void> {
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("You don't have permission to do that.", COLORS.danger)], flags: 64 });
      return;
    }
    const ops = this.temporalOps;
    const vault = this.vault?.service;
    if (!ops || !vault) {
      await interaction.reply({ embeds: [makeEmbed("Temporal/Vault stack is not wired in this process.", COLORS.warn)], flags: 64 });
      return;
    }
    await interaction.deferReply({ flags: 64 });
    const cert = interaction.fields.getTextInputValue("cert").trim();
    const key = interaction.fields.getTextInputValue("key").trim();
    const ca = interaction.fields.getTextInputValue("ca").trim();
    let info;
    try {
      info = validateCertPair(cert, key, ca || null);
    } catch (e) {
      await interaction.editReply({
        embeds: [makeEmbed(e instanceof Error ? e.message : "Invalid certificate material.", COLORS.danger)],
      });
      return;
    }
    // Vault-only by design: no local-encryption fallback for mTLS material.
    const ok = await vault.setKvFields("temporal", {
      clientCertPem: cert,
      clientKeyPem: key,
      caPem: ca || null,
    });
    if (!ok) {
      await interaction.editReply({
        embeds: [
          makeEmbed(
            "Couldn't write to Vault; the certs are Vault-only (no local fallback). Bring Vault up (/config → Vault) and try again, or enter them directly in the Vault UI (picked up within 10 minutes).",
            COLORS.danger
          ),
        ],
      });
      return;
    }
    await ops.service.reconfigure();
    this.auditConfig(interaction, "Temporal mTLS certificates updated");
    await interaction.editReply({
      embeds: [
        makeEmbed(
          [
            "Certificates stored in Vault KV (`temporal` entry).",
            `Fingerprint: \`${info.fingerprint256.replace(/:/g, "").slice(0, 16).toLowerCase()}…\` · expires <t:${Math.floor(info.notAfter.getTime() / 1000)}:R>.`,
            "Note: the running worker keeps its old connection; toggle Temporal off/on (or restart) to apply a rotation. Long CA chains that exceed the 4000-char modal limit go directly into the Vault UI.",
          ].join("\n"),
          COLORS.success
        ),
      ],
    });
  }

  private async buildVaultPanel() {
    const s = this.settingsStore;
    const service = this.vault?.service;
    const mask = (value: string | null) => (value ? `••••${value.slice(-6)}` : "_not set_");

    const stateLine = !service
      ? "_unavailable in this deployment_"
      : !s.vaultEnabled()
        ? "**off**"
        : service.state() === "up"
          ? "**connected** ✅"
          : service.state() === "denied"
            ? "**token rejected (403)** ⚠️. Check the token/policy, probes keep retrying"
            : service.state() === "down"
              ? `**unreachable** ⚠️${service.downSince() ? ` since <t:${Math.floor(service.downSince()!.getTime() / 1000)}:R>` : ""}. Serving cached secrets, retrying every 30s`
              : "**enabled but incomplete** ⚠️. Set address + token";

    // A set VAULT_*/TEMPORAL_* env var OVERRIDES the stored value, so every
    // pinned line says so: the modals below still accept edits, they just sit
    // dormant in BotSettings until the variable is removed.
    const pin = (field: EnvPinnedField) => {
      const name = envPin(field);
      return name ? ` _(pinned by \`${name}\`)_` : "";
    };

    const tokenLine = s.vaultTokenUnreadable()
      ? "⚠️ stored token can't be decrypted (key source rotated): re-enter it"
      : mask(s.vaultToken());

    const stateLabel: Record<SecretState, string> = {
      none: "_not set_",
      local: "local encryption",
      "local-unreadable": "⚠️ local ciphertext unreadable: re-enter",
      vault: "in Vault",
      "vault-unreachable": "in Vault ⚠️ unreachable right now",
    };
    const secretLines = (Object.keys(COLUMN_LABELS) as GlobalSecretColumn[]).map(
      (column) => `${COLUMN_LABELS[column]}: ${stateLabel[s.secretState(column)]}`
    );

    const tokens = await this.sessionStore.countTokensByEnvelope().catch(() => ({ transit: 0, local: 0, legacy: 0 }));
    const migratedAt = s.vaultMigratedAt();
    const cacheAge = service?.kvCacheAgeMs();

    const embed = new EmbedBuilder()
      .setTitle("Vault: Secret Storage")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Connection:** ${stateLine}`,
          `**Address:** ${s.vaultAddr() ? `\`${s.vaultAddr()}\`` : "_not set_"}${pin("vaultAddr")} · **Token:** ${tokenLine}${pin("vaultToken")}`,
          `**Paths:** KV \`${s.vaultKvMount()}/${s.vaultKvBasePath()}\` · Transit \`${s.vaultTransitMount()}\` key \`${s.vaultTransitKey()}\`${
            pin("vaultKvMount") || pin("vaultKvBasePath") || pin("vaultTransitMount") || pin("vaultTransitKey") ? " _(env-pinned)_" : ""
          }`,
          `**Probe:** ${service?.lastProbeAt() ? `<t:${Math.floor(service.lastProbeAt()!.getTime() / 1000)}:R>` : "_none yet_"} · **KV cache:** ${
            cacheAge != null ? `warm (${Math.max(0, Math.round(cacheAge / 60_000))}m old)` : "cold"
          }`,
          "",
          `**Storage:** ${
            migratedAt
              ? `**Vault** since <t:${Math.floor(migratedAt.getTime() / 1000)}:d>: globals in KV, user tokens on Transit`
              : "**Postgres columns** (local encryption): run *Migrate secrets to Vault* to cut over"
          }`,
          ...secretLines.map((l) => `> ${l}`),
          `**User tokens:** ${tokens.transit} on Transit · ${tokens.local} local${tokens.legacy ? ` · ${tokens.legacy} legacy plaintext` : ""}`,
          "",
          "While Vault is down: reads come from the in-memory cache, new secrets fall back to local encryption and are upgraded automatically on recovery. A restart during an outage degrades vault-held secrets until Vault returns.",
        ].join("\n")
      );

    const connRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_vault_conn").setLabel("Connection").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId("config_vault_paths").setLabel("Paths").setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId("config_vault_toggle")
        .setLabel(`Vault: ${s.vaultEnabled() ? "on" : "off"}${envPin("vaultEnabled") ? " (env)" : ""}`)
        .setStyle(s.vaultEnabled() ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId("config_vault_test")
        .setLabel("Test Connection")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(!service || !service.configured())
    );

    const migrateRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_vault_migrate")
        .setLabel("Migrate secrets to Vault")
        .setStyle(ButtonStyle.Primary)
        .setDisabled(!service || service.state() !== "up"),
      new ButtonBuilder()
        .setCustomId("config_vault_reverse")
        .setLabel("Reverse migration")
        .setStyle(ButtonStyle.Danger)
        .setDisabled(!service || !service.storageActive() || service.state() !== "up"),
      new ButtonBuilder().setCustomId("config_infra").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [connRow, migrateRow] };
  }

  private buildVaultTestEmbed(report: VaultTestReport) {
    const ttl = report.ttlSeconds;
    const ttlLabel =
      ttl == null ? "?" : ttl === 0 ? "no expiry" : ttl < 86_400 ? `${Math.max(1, Math.round(ttl / 3_600))}h` : `${Math.round(ttl / 86_400)}d`;
    const lines = [
      `**Health:** ${
        report.healthOk
          ? "✅ ok"
          : `❌ ${report.healthError ?? (report.sealed ? "sealed" : !report.initialized ? "not initialized" : "unreachable")}`
      }`,
      `**Token:** ${
        report.tokenOk
          ? `✅ ok${report.displayName ? ` (\`${report.displayName}\`)` : ""} · policies: ${report.policies.join(", ") || "N/A"} · TTL: ${ttlLabel}`
          : `❌ ${report.tokenError ?? "lookup failed"}`
      }`,
    ];
    if (report.tokenOk) {
      lines.push(
        `**Transit round-trip:** ${report.transitOk ? "✅ ok" : `❌ ${report.transitError ?? "failed"}`}`,
        `**KV entries:** ${
          report.kvOk
            ? `✅ readable: ${report.kvEntriesFound.length}/${VAULT_INTEGRATIONS.length} present${report.kvEntriesFound.length ? ` (${report.kvEntriesFound.join(", ")})` : ""}`
            : `❌ ${report.kvError ?? "read failed"}`
        }`
      );
      if (ttl != null && ttl > 0 && ttl < 7 * 86_400) {
        lines.push("", "⚠️ The token has a finite TTL and will expire; create an orphan token without a TTL for unattended use.");
      }
    }
    const allOk = report.healthOk && report.tokenOk && report.transitOk && report.kvOk;
    return makeEmbed(lines.join("\n"), allOk ? COLORS.success : COLORS.warn);
  }

  private buildMigrateReportEmbed(title: string, report: MigrateReport) {
    if (report.error) return makeEmbed(`**${title}** aborted: ${report.error}`, COLORS.danger);
    const outcomeLabel: Record<MigrateItemResult["outcome"], string> = {
      migrated: "✅ moved",
      already: "✓ already done",
      "skipped-empty": "not set",
      unreadable: "⚠️ unreadable: re-enter the value, then re-run",
      failed: "❌ failed",
    };
    const lines = report.items.map((i) => `**${i.name}:** ${outcomeLabel[i.outcome]}${i.detail ? `: ${i.detail}` : ""}`);
    lines.push(
      "",
      `**User tokens:** ${report.sessions.converted} converted${
        report.sessions.failed
          ? ` · ${report.sessions.failed} failed (re-run later, or the affected users re-authenticate)`
          : ""
      }`
    );
    if (!report.ok) lines.push("", "Some items did not move; fix the cause and run the button again (already-moved items are skipped).");
    return makeEmbed([`**${title}**`, "", ...lines].join("\n"), report.ok ? COLORS.success : COLORS.warn);
  }

  // All config_vault* buttons (delegated from handleConfigButton; admin was
  // already re-checked there).
  private async handleVaultConfigButton(interaction: ButtonInteraction, id: string): Promise<void> {
    if (!this.vault) {
      await interaction.reply({ embeds: [makeEmbed("Vault integration is not wired in this deployment.", COLORS.danger)], flags: 64 });
      return;
    }
    const { service, migrator } = this.vault;
    const s = this.settingsStore;

    if (id === "config_vault") {
      await interaction.update(await this.buildVaultPanel());
      return;
    }

    if (id === "config_vault_conn") {
      const modal = new ModalBuilder().setCustomId("config_vault_conn_modal").setTitle("Vault Connection");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("addr")
            .setLabel("Address (https://vault.example.com:8200)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(s.vaultAddr() ?? "")
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("token")
            .setLabel("Token (blank = keep current)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setPlaceholder(s.vaultToken() ? "•••• stored (leave blank to keep)" : "orphan token with the support-bot policy")
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_vault_paths") {
      const modal = new ModalBuilder().setCustomId("config_vault_paths_modal").setTitle("Vault Paths");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("kv_mount")
            .setLabel("KV v2 mount (blank = kv)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(s.vaultKvMount())
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("kv_base")
            .setLabel("KV base path (blank = support-bot)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(s.vaultKvBasePath())
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("transit_mount")
            .setLabel("Transit mount (blank = transit)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(s.vaultTransitMount())
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("transit_key")
            .setLabel("Transit key name (blank = support-bot)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(s.vaultTransitKey())
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_vault_toggle") {
      const turningOff = s.vaultEnabled();
      await s.updateVault({ vaultEnabled: !turningOff });
      await service.reconfigure();
      const pinnedBy = envPin("vaultEnabled");
      this.auditConfig(
        interaction,
        `Vault connection → ${turningOff ? "off" : "on"}${pinnedBy ? ` (inert: pinned ${s.vaultEnabled() ? "on" : "off"} by ${pinnedBy})` : ""}`
      );
      await interaction.update(await this.buildVaultPanel());
      if (pinnedBy) {
        await interaction.followUp({
          embeds: [
            makeEmbed(
              `\`${pinnedBy}\` is set in the environment and overrides this toggle: Vault stays **${s.vaultEnabled() ? "on" : "off"}**. The new value is stored and takes effect once that variable is removed.`,
              COLORS.warn
            ),
          ],
          flags: 64,
        });
      }
      if (turningOff && s.vaultMigratedAt()) {
        await interaction.followUp({
          embeds: [
            makeEmbed(
              "⚠️ Secrets still live in Vault. While the connection is off they are unavailable and the affected features degrade. Re-enable Vault, or run **Reverse migration** (with Vault reachable) to move them back to local encryption.",
              COLORS.warn
            ),
          ],
          flags: 64,
        });
      }
      return;
    }

    if (id === "config_vault_test") {
      await interaction.deferReply({ flags: 64 });
      const report = await service.testConnection();
      await interaction.editReply({ embeds: [this.buildVaultTestEmbed(report)] });
      return;
    }

    if (id === "config_vault_migrate") {
      const tokens = await this.sessionStore.countTokensByEnvelope().catch(() => ({ transit: 0, local: 0, legacy: 0 }));
      const pending = (Object.keys(COLUMN_LABELS) as GlobalSecretColumn[]).filter((c) => {
        const st = s.secretState(c);
        return st === "local" || st === "local-unreadable";
      });
      const confirm = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId("config_vault_migrate_confirm").setLabel("Yes, migrate to Vault").setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId("config_vault").setLabel("Cancel").setStyle(ButtonStyle.Secondary)
      );
      await interaction.update({
        embeds: [
          makeEmbed(
            [
              "This moves the secret storage into Vault:",
              `• **${pending.length}** global secret(s) → KV \`${s.vaultKvMount()}/${s.vaultKvBasePath()}/…\`${pending.length ? ` (${pending.map((c) => COLUMN_LABELS[c]).join(", ")})` : ""}`,
              `• **${tokens.local + tokens.legacy}** user token(s) → Transit ciphertext (rows stay in Postgres)`,
              "",
              "Each value is verified with a read-back before the local copy is replaced. From then on, new secrets are written to Vault (with automatic local fallback while Vault is down). Re-run anytime; finished items are skipped.",
            ].join("\n"),
            COLORS.warn
          ),
        ],
        components: [confirm],
      });
      return;
    }

    if (id === "config_vault_migrate_confirm") {
      await interaction.deferUpdate();
      const report = await migrator.migrate();
      const moved = report.items.filter((i) => i.outcome === "migrated").length;
      this.auditConfig(
        interaction,
        `Vault migration → ${moved} secret(s) moved, ${report.sessions.converted} user token(s) converted${report.ok ? "" : " (partial: re-run pending)"}`
      );
      await interaction.editReply(await this.buildVaultPanel());
      await interaction.followUp({ embeds: [this.buildMigrateReportEmbed("Migration to Vault", report)], flags: 64 });
      return;
    }

    if (id === "config_vault_reverse") {
      const tokens = await this.sessionStore.countTokensByEnvelope().catch(() => ({ transit: 0, local: 0, legacy: 0 }));
      const confirm = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId("config_vault_reverse_confirm").setLabel("Yes, move back to local").setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId("config_vault").setLabel("Cancel").setStyle(ButtonStyle.Secondary)
      );
      await interaction.update({
        embeds: [
          makeEmbed(
            [
              "This pulls every secret OUT of Vault and back into locally-encrypted Postgres columns:",
              `• global secrets → \`enc:v1\` columns · **${tokens.transit}** user token(s) → local ciphertext`,
              "• on full success the KV entries are **deleted** and the Vault connection is turned **off**",
              "",
              "Use this to decommission Vault. Requires Vault to be reachable.",
            ].join("\n"),
            COLORS.danger
          ),
        ],
        components: [confirm],
      });
      return;
    }

    if (id === "config_vault_reverse_confirm") {
      await interaction.deferUpdate();
      const report = await migrator.reverse();
      const restored = report.items.filter((i) => i.outcome === "migrated").length;
      this.auditConfig(
        interaction,
        `Vault reverse migration → ${restored} secret(s) restored, ${report.sessions.converted} user token(s) converted${report.ok ? ", Vault disabled" : " (partial: re-run pending)"}`
      );
      await interaction.editReply(await this.buildVaultPanel());
      await interaction.followUp({ embeds: [this.buildMigrateReportEmbed("Reverse migration", report)], flags: 64 });
      return;
    }
  }

  // A save into a field an env var pins is stored but dormant (config/env.ts):
  // the reply says which variables are in force instead of implying the new
  // value took effect.
  private envPinFootnote(fields: readonly EnvPinnedField[]): string {
    const names = fields.map((f) => envPin(f)).filter((n): n is string => n != null);
    if (!names.length) return "";
    return `\n⚠️ Stored, but ${names.map((n) => `\`${n}\``).join(", ")} in the environment override${names.length === 1 ? "s" : ""} ${
      names.length === 1 ? "this value" : "these values"
    }. The saved value applies once the variable${names.length === 1 ? " is" : "s are"} removed.`;
  }

  // config_vault_conn_modal / config_vault_paths_modal submits (delegated from
  // handleConfigModal; admin already re-checked there).
  private async handleVaultConfigModal(interaction: ModalSubmitInteraction): Promise<void> {
    if (!this.vault) {
      await interaction.reply({ embeds: [makeEmbed("Vault integration is not wired in this deployment.", COLORS.danger)], flags: 64 });
      return;
    }
    const s = this.settingsStore;

    const replyWithState = async (prefix: string, pinned: readonly EnvPinnedField[] = []) => {
      const state = this.vault!.service.state();
      const note =
        state === "up"
          ? `${prefix}. Vault is **connected**.`
          : state === "denied"
            ? `${prefix}, but the token was **rejected (403)**. Check the token/policy. Probes keep retrying.`
            : state === "down"
              ? `${prefix}, but Vault is **unreachable**. The probe loop retries every 30s.`
              : `${prefix}. Turn the Vault toggle on to activate the connection.`;
      const footnote = this.envPinFootnote(pinned);
      await interaction.reply({
        embeds: [makeEmbed(note + footnote, footnote || state !== "up" ? COLORS.warn : COLORS.success)],
        flags: 64,
      });
    };

    if (interaction.customId === "config_vault_conn_modal") {
      const addr = interaction.fields.getTextInputValue("addr").trim();
      const token = interaction.fields.getTextInputValue("token").trim();
      if (addr && !/^https?:\/\//.test(addr)) {
        await interaction.reply({
          embeds: [makeEmbed("The address must start with `http://` or `https://`.", COLORS.danger)],
          flags: 64,
        });
        return;
      }
      await s.updateVault({
        vaultAddr: addr || null,
        // Blank token = leave the stored (encrypted) one unchanged.
        ...(token ? { vaultToken: token } : {}),
      });
      await this.vault.service.reconfigure();
      // The Influx token may be vault-held; a now-working connection revives it.
      await reconfigureInflux(s.influxConfig());
      // Deliberately no token value in the audit line.
      this.auditConfig(interaction, `Vault connection updated (addr ${addr || "N/A"}${token ? ", token set" : ""})`);
      await replyWithState("Vault connection saved", token ? ["vaultAddr", "vaultToken"] : ["vaultAddr"]);
      return;
    }

    if (interaction.customId === "config_vault_paths_modal") {
      const kvMount = interaction.fields.getTextInputValue("kv_mount").trim();
      const kvBase = interaction.fields.getTextInputValue("kv_base").trim();
      const transitMount = interaction.fields.getTextInputValue("transit_mount").trim();
      const transitKey = interaction.fields.getTextInputValue("transit_key").trim();
      await s.updateVault({
        vaultKvMount: kvMount || "kv",
        vaultKvBasePath: kvBase || "support-bot",
        vaultTransitMount: transitMount || "transit",
        vaultTransitKey: transitKey || "support-bot",
      });
      await this.vault.service.reconfigure();
      await reconfigureInflux(s.influxConfig());
      this.auditConfig(
        interaction,
        `Vault paths updated (kv ${s.vaultKvMount()}/${s.vaultKvBasePath()}, transit ${s.vaultTransitMount()}/${s.vaultTransitKey()})`
      );
      await replyWithState("Vault paths saved", ["vaultKvMount", "vaultKvBasePath", "vaultTransitMount", "vaultTransitKey"]);
      return;
    }
  }

  // Applies the current settings to the running SDK and renders the outcome
  // for the /config reply (which knobs are live vs. waiting on a restart).
  private async applySentrySettings(): Promise<{ result: SentryReconfigureResult; note: string | null }> {
    const result = await reconfigureSentry(this.settingsStore.sentryConfig());
    switch (result.status) {
      case "started":
        return { result, note: "Sentry is now **live** (errors, traces, logs, metrics). Use *Send test event* to verify." };
      case "stopped":
        return { result, note: "Sentry **disabled**: event delivery stopped. Restart to drop residual instrumentation." };
      case "restart-required":
        return { result, note: "⚠️ Saved, but switching the active DSN needs a **bot restart** (traces can't be re-pointed at runtime)." };
      case "updated":
        return {
          result,
          note: result.restartNeeded.length
            ? `Applied live, except: ${result.restartNeeded.join(", ")}; those need a **restart**.`
            : null,
        };
      case "disabled":
        return { result, note: null };
    }
  }

  // All Intercom-panel string selects: admin picker + the two two-step mapping flows.
  private async handleIntercomSelect(interaction: StringSelectMenuInteraction): Promise<void> {
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
      return;
    }
    const id = interaction.customId;
    const value = interaction.values[0];

    if (MOVED_TO_INTERCOM.some((prefix) => id.startsWith(prefix))) {
      await interaction.reply({
        embeds: [makeEmbed("This setting moved to **/intercom**. Run /intercom and open the matching hub.", COLORS.neutral)],
        flags: 64,
      });
      return;
    }

    if (id === "config_intercom_admin_pick") {
      await this.settingsStore.updateIntercom({ intercomAdminId: value });
      this.auditConfig(interaction, `Intercom fallback admin → ${value}`);
      await interaction.update(await this.buildIntercomPanel());
      return;
    }

  }

  // Category → Intercom ticket type mapping, step 1: pick the category.
  // Status tag → Intercom ticket state mapping, step 1: pick the tag.
  private buildGeneralPanel() {
    const s = this.settingsStore;
    const embed = new EmbedBuilder()
      .setTitle("General Settings")
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Threads channel:** ${s.threadsChannelId() ? `<#${s.threadsChannelId()}>` : "_not set_"}`,
          `**GitHub repo:** ${s.githubRepo() ? `\`${s.githubRepo()}\`` : "_not set_"}`,
          `**Ticket limits:** ${s.maxOpenTicketsPerUser() > 0 ? `max ${s.maxOpenTicketsPerUser()} open` : "no cap"} · ${s.ticketCooldownMinutes() > 0 ? `${s.ticketCooldownMinutes()}m cooldown` : "no cooldown"}`,
          `**Ticket blocks:** ${s.ticketBlockRoleIds().length ? s.ticketBlockRoleIds().map((id) => `<@&${id}>`).join(", ") : "_none_"}`,
          "",
          "Staff roles are managed under Workflow → Staff Roles.",
        ].join("\n")
      );

    const channelSelect = new ChannelSelectMenuBuilder()
      .setCustomId("config_set_channel")
      .setPlaceholder("Threads channel")
      .addChannelTypes(ChannelType.GuildText);
    if (s.threadsChannelId()) channelSelect.setDefaultChannels(s.threadsChannelId()!);

    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId("config_set_repo").setLabel("Set GitHub Repo").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_limits").setLabel("Ticket Limits").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_ticketblock").setLabel("Ticket Blocks").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId("config_back_main").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return {
      embeds: [embed],
      components: [
        new ActionRowBuilder<ChannelSelectMenuBuilder>().addComponents(channelSelect),
        buttons,
      ],
    };
  }

  // General → Ticket Blocks. Set here only: the web admin panel doesn't carry it.
  private buildTicketBlockPanel() {
    const roleIds = this.settingsStore.ticketBlockRoleIds();
    const embed = new EmbedBuilder()
      .setTitle("Ticket Blocks")
      .setColor(0x5865f2)
      .setDescription(
        [
          "Members with any of these roles can't open tickets from the Discord support panel. Staff are never blocked. Intercom Messenger and email are not affected.",
          "",
          "Getting a block role closes the member's open tickets silently (Intercom gets a note). Losing it reopens the tickets the block closed. Picking a role here closes nothing by itself.",
          "",
          `**Block roles (${roleIds.length}/${MAX_TICKET_BLOCK_ROLES}):** ${roleIds.length ? roleIds.map((id) => `<@&${id}>`).join(", ") : "_none_"}`,
        ].join("\n")
      );

    const roleSelect = new RoleSelectMenuBuilder()
      .setCustomId("config_ticketblock_roles")
      .setPlaceholder("Roles that can't open tickets")
      .setMinValues(0)
      .setMaxValues(MAX_TICKET_BLOCK_ROLES);
    if (roleIds.length) roleSelect.setDefaultRoles(...roleIds);

    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("config_ticketblock_clear")
        .setLabel("Clear Roles")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(roleIds.length === 0),
      new ButtonBuilder().setCustomId("config_general").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return {
      embeds: [embed],
      components: [new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(roleSelect), buttons],
    };
  }

  private buildTagsPanel() {
    const s = this.settingsStore;
    const tags = s.tags();
    const embed = new EmbedBuilder()
      .setTitle("Status Tags")
      .setColor(0x5865f2)
      .setDescription(
        tags.length
          ? tags
              .map((t) => {
                const flags = [
                  t.isInitial ? "initial" : null,
                  t.closesThread ? "closes" : null,
                  t.isCustomerReplyTarget ? "reply target" : null,
                ]
                  .filter(Boolean)
                  .join(", ");
                const cadence =
                  t.reminderRepeatDays != null && t.reminderRepeatDays !== t.reminderDays
                    ? `${t.reminderDays}d/${t.reminderRepeatDays}d`
                    : `${t.reminderDays}d`;
                const reminder = t.reminderEnabled
                  ? `${cadence} → ${t.reminderTarget === "CUSTOMER" ? "customer (Discord ping)" : "agents (Intercom note)"}`
                  : "no reminders";
                return `${t.emoji} **${t.label}**: ${reminder}${flags ? ` (${flags})` : ""}`;
              })
              .join("\n")
          : "_No tags yet._"
      );

    const components: ActionRowBuilder<any>[] = [];
    if (tags.length) {
      const pick = new StringSelectMenuBuilder()
        .setCustomId("config_tag_pick")
        .setPlaceholder("Edit a tag")
        .addOptions(tags.map((t) => ({ label: t.label, value: t.id, emoji: t.emoji })));
      components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(pick));
    }
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId("config_tag_add").setLabel("Add Tag").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId("config_workflow").setLabel("Back").setStyle(ButtonStyle.Secondary)
      )
    );

    return { embeds: [embed], components };
  }

  private buildTagEditPanel(tag: StatusTag) {
    const tags = this.settingsStore.tags();
    const idx = tags.findIndex((t) => t.id === tag.id);
    const atTop = idx <= 0;
    const atBottom = idx === -1 || idx >= tags.length - 1;

    const embed = new EmbedBuilder()
      .setTitle(`Edit ${tag.emoji} ${tag.label}`)
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Initial:** ${tag.isInitial ? "yes" : "no"}`,
          `**Closes + locks thread:** ${tag.closesThread ? "yes" : "no"}`,
          `**Reminders:** ${
            tag.reminderEnabled
              ? `first after ${tag.reminderDays} day(s), then every ${tag.reminderRepeatDays ?? tag.reminderDays} day(s) → ${tag.reminderTarget === "CUSTOMER" ? "customer (Discord ping)" : "agents (Intercom note + reopen)"}`
              : "off"
          }`,
          `**Auto-close after:** ${tag.autoCloseAfter == null ? "never" : `${tag.autoCloseAfter} unanswered customer reminder(s)`}`,
          `**Custom texts:** customer ${tag.reminderTextCustomer ? "custom" : "default"} · agent ${tag.reminderTextSupport ? "custom" : "default"} · close ${tag.autoCloseMessage ? "custom" : "default"}. Edit in /intercom → Automation`,
          `**Customer-reply target:** ${tag.isCustomerReplyTarget ? "yes: a customer reply to a Waiting-for-Customer ticket lands here" : "no"}`,
        ].join("\n")
      );

    const toggles = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`config_tag_set_initial:${tag.id}`)
        .setLabel(tag.isInitial ? "Initial ✓" : "Set as Initial")
        .setStyle(tag.isInitial ? ButtonStyle.Success : ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`config_tag_toggle_closes:${tag.id}`).setLabel("Toggle Closes").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`config_tag_toggle_reminder:${tag.id}`).setLabel("Toggle Reminder").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`config_tag_target:${tag.id}`)
        .setLabel(`Remind: ${tag.reminderTarget === "CUSTOMER" ? "customer" : "agents"}`)
        .setStyle(ButtonStyle.Secondary),
      new ButtonBuilder()
        .setCustomId(`config_tag_toggle_reply_target:${tag.id}`)
        .setLabel(tag.isCustomerReplyTarget ? "Reply target ✓" : "Set reply target")
        .setStyle(tag.isCustomerReplyTarget ? ButtonStyle.Success : ButtonStyle.Secondary)
    );

    const reorder = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`config_tag_move_up:${tag.id}`).setLabel("Move Up").setEmoji("⬆️").setStyle(ButtonStyle.Secondary).setDisabled(atTop),
      new ButtonBuilder().setCustomId(`config_tag_move_down:${tag.id}`).setLabel("Move Down").setEmoji("⬇️").setStyle(ButtonStyle.Secondary).setDisabled(atBottom)
    );

    const actions = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`config_tag_edit_basic:${tag.id}`).setLabel("Edit emoji/label/days").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`config_tag_delete:${tag.id}`).setLabel("Delete").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId("config_tags").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [toggles, reorder, actions] };
  }

  private buildEscalationPanel() {
    const tiers = this.tierStore.list();
    const embed = new EmbedBuilder()
      .setTitle("Staff Roles")
      .setColor(0x5865f2)
      .setDescription(
        tiers.length
          ? tiers.map((t) => `${t.name}: <@&${t.roleId}>`).join("\n")
          : "_No roles yet; the legacy support role is used as fallback._"
      )
      .setFooter({
        text: "Members of any role here count as staff: /charge authorization, ticket rate-limit exemption, staff/customer classification for the Intercom bridge, and the blocked-charge review ping (first role).",
      });

    const components: ActionRowBuilder<any>[] = [];
    if (tiers.length) {
      const pick = new StringSelectMenuBuilder()
        .setCustomId("config_tier_pick")
        .setPlaceholder("Edit a staff role")
        .addOptions(tiers.map((t) => ({ label: t.name, value: t.id })));
      components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(pick));
    }
    const addSelect = new RoleSelectMenuBuilder()
      .setCustomId("config_tier_add_role")
      .setPlaceholder("Add staff role: pick its Discord role");
    components.push(new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(addSelect));
    components.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId("config_workflow").setLabel("Back").setStyle(ButtonStyle.Secondary)
      )
    );

    return { embeds: [embed], components };
  }

  private buildTierEditPanel(tier: EscalationTier) {
    const tiers = this.tierStore.list();
    const position = tiers.findIndex((t) => t.id === tier.id);
    const embed = new EmbedBuilder()
      .setTitle(`Edit staff role: ${tier.name}`)
      .setColor(0x5865f2)
      .setDescription(
        [
          `**Role:** <@&${tier.roleId}>`,
          `**Position:** ${position + 1} of ${tiers.length}. The first role receives the blocked-charge review ping`,
        ].join("\n")
      );

    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`config_tier_up:${tier.id}`).setLabel("Move Up").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`config_tier_down:${tier.id}`).setLabel("Move Down").setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`config_tier_rename:${tier.id}`).setLabel("Rename").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`config_tier_delete:${tier.id}`).setLabel("Delete").setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId("config_escalation").setLabel("Back").setStyle(ButtonStyle.Secondary)
    );

    return { embeds: [embed], components: [buttons] };
  }

  private async handleConfigButton(interaction: ButtonInteraction): Promise<void> {
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
      return;
    }

    const id = interaction.customId;

    // Everything behavioral moved to /intercom (Bridge/SLA/Automation/
    // Maintenance hubs). Old ephemeral /config panels can sit open for a long
    // time: answer their buttons with a pointer instead of dead-ending.
    if (MOVED_TO_INTERCOM.some((prefix) => id.startsWith(prefix))) {
      await interaction.reply({
        embeds: [makeEmbed("This setting moved to **/intercom**. Run /intercom and open the matching hub.", COLORS.neutral)],
        flags: 64,
      });
      return;
    }

    if (id === "config_general") {
      await interaction.update(this.buildGeneralPanel());
      return;
    }
    if (id === "config_ticketblock") {
      await interaction.update(this.buildTicketBlockPanel());
      return;
    }
    if (id === "config_ticketblock_clear") {
      await this.settingsStore.updateTicketBlockRoleIds([]);
      this.auditConfig(interaction, "Ticket block roles cleared");
      await interaction.update(this.buildTicketBlockPanel());
      return;
    }
    if (id === "config_workflow") {
      await interaction.update(this.buildWorkflowHubPanel());
      return;
    }
    if (id === "config_reporting") {
      await interaction.update(this.buildReportingHubPanel());
      return;
    }
    if (id === "config_tags") {
      await interaction.update(this.buildTagsPanel());
      return;
    }
    if (id === "config_back_main") {
      await interaction.update(this.buildConfigMainPanel());
      return;
    }
    if (id === "config_integrations") {
      await interaction.update(this.buildIntegrationsHubPanel());
      return;
    }
    if (id === "config_aianalytics") {
      await interaction.update(this.buildAiAnalyticsHubPanel());
      return;
    }
    if (id === "config_infra") {
      await interaction.update(this.buildInfrastructureHubPanel());
      return;
    }
    if (id === "config_signin") {
      await interaction.update(this.buildSignInPanel());
      return;
    }
    if (id === "config_signin_provider") {
      const s = this.settingsStore;
      const modal = new ModalBuilder().setCustomId("config_signin_provider_modal").setTitle("Sign-in provider");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("issuer")
            .setLabel("Issuer URL (blank = keep, none = clear)")
            .setStyle(TextInputStyle.Short)
            .setValue(s.authentikIssuer() ?? "")
            .setRequired(false)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("client_id")
            .setLabel("Client ID (blank = keep, none = clear)")
            .setStyle(TextInputStyle.Short)
            .setValue(s.authentikClientId() ?? "")
            .setRequired(false)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("client_secret")
            .setLabel("Client secret (blank = keep, none = clear)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
        )
      );
      await interaction.showModal(modal);
      return;
    }
    if (id === "config_signin_groups") {
      const g = this.settingsStore.authentikGroups();
      const modal = new ModalBuilder().setCustomId("config_signin_groups_modal").setTitle("Sign-in groups");
      const field = (customId: string, label: string, value: string) =>
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder().setCustomId(customId).setLabel(label).setStyle(TextInputStyle.Short).setValue(value).setMaxLength(100).setRequired(true)
        );
      modal.addComponents(
        field("support", "Support dashboard group", g.support),
        field("queue", "Intercom Queue group", g.queue),
        field("admin", "Admin group", g.admin),
        field("operator", "Billing operator group", g.operator)
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_ai") {
      await interaction.update(this.buildAiPanel());
      return;
    }

    if (id === "config_toggle_kb") {
      await this.settingsStore.updateKnowledge({ kbRefreshEnabled: !this.settingsStore.kbRefreshEnabled() });
      this.auditConfig(interaction, `KB auto-refresh → ${this.settingsStore.kbRefreshEnabled() ? "on" : "off"}`);
      await interaction.update(this.buildAiPanel());
      return;
    }

    if (id === "config_kb_refresh_now") {
      // git pull can take a moment: defer, then report the outcome ephemerally.
      await interaction.deferReply({ flags: 64 });
      const { ok, failed } = await this.kbScheduler.refreshNow();
      this.auditConfig(interaction, `KB manual refresh → ${ok} ok, ${failed} failed`);
      await interaction.editReply({
        embeds: [
          makeEmbed(
            failed === 0
              ? `Knowledge base refreshed (${ok} repo(s) updated).`
              : `Knowledge base refresh: ${ok} updated, ${failed} failed. See logs. Answers continue on the last good checkout.`,
            failed === 0 ? COLORS.success : COLORS.warn
          ),
        ],
      });
      return;
    }

    if (id === "config_backfill") {
      await this.handleBackfill(interaction);
      return;
    }

    if (id === "config_reverify") {
      await this.handleReVerify(interaction);
      return;
    }

    if (id === "config_billing") {
      await interaction.update(this.buildBillingPanel());
      return;
    }

    // Intercom billing-action access levels (canvas/panel).
    if (id === "config_bact" || id.startsWith("config_bact_page:")) {
      const page = id === "config_bact" ? 0 : parseInt(id.split(":")[1], 10) || 0;
      await interaction.update(buildActionLevelsPanel(this.settingsStore, page));
      return;
    }
    if (id.startsWith("config_bact_set:")) {
      const [, key, level, pageRaw] = id.split(":");
      if (level === "none" || level === "approval" || level === "admin" || level === "all") {
        await this.settingsStore.updateBillingActionLevel(key, level);
        this.auditConfig(interaction, `Intercom billing action ${key} → ${level}`);
      }
      await interaction.update(buildActionDetailPanel(this.settingsStore, key, parseInt(pageRaw, 10) || 0));
      return;
    }

    // Intercom billing admins (teammate picker).
    if (id === "config_badm" || id.startsWith("config_badm_page:")) {
      const page = id === "config_badm" ? 0 : parseInt(id.split(":")[1], 10) || 0;
      // The teammate list comes from the Intercom API: defer, then render.
      await interaction.deferUpdate();
      const teammates = await this.intercomClient.listAdmins().catch(() => null);
      await interaction.editReply(buildIntercomAdminsPanel(this.settingsStore, teammates, page));
      return;
    }

    if (id === "config_stripe_webhook") {
      await interaction.update(this.buildStripeWebhookPanel());
      return;
    }

    if (id === "config_stripe_webhook_toggle") {
      await interaction.deferUpdate();
      const turningOn = !this.settingsStore.stripeWebhookEnabled();
      await this.settingsStore.updateStripeWebhook({ stripeWebhookEnabled: turningOn });
      // Register on enable; tear the endpoint down on disable.
      const result = turningOn ? await this.stripeWebhook.ensureEndpoint() : (await this.stripeWebhook.disableEndpoint(), null);
      this.auditConfig(interaction, `Stripe webhooks → ${turningOn ? `on (${result?.status})` : "off"}`);
      await interaction.editReply(this.buildStripeWebhookPanel());
      return;
    }

    if (id === "config_stripe_webhook_register" || id === "config_stripe_webhook_rotate") {
      await interaction.deferUpdate();
      const rotate = id === "config_stripe_webhook_rotate";
      const result = await this.stripeWebhook.ensureEndpoint(rotate);
      this.auditConfig(interaction, `Stripe webhook ${rotate ? "rotate" : "register"} → ${result.status}`);
      await interaction.editReply(this.buildStripeWebhookPanel());
      return;
    }

    if (id === "config_stripe_webhook_url") {
      const modal = new ModalBuilder().setCustomId("config_stripe_webhook_url_modal").setTitle("Public Base URL");
      const input = new TextInputBuilder()
        .setCustomId("url")
        .setLabel("Public origin (blank = use callback URL)")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setPlaceholder("https://bot.example.com")
        .setValue(this.settingsStore.publicBaseUrl() ?? "");
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_billing_clear_channel") {
      await this.settingsStore.updateBilling({ billingAuditChannelId: null });
      this.auditConfig(interaction, "Billing audit channel → cleared");
      await interaction.update(this.buildBillingPanel());
      return;
    }

    if (id === "config_disputes") {
      await interaction.update(this.buildDisputesConfigPanel());
      return;
    }

    if (id === "config_disputes_toggle_cancel") {
      const next = !this.settingsStore.disputeAutoCancelSub();
      await this.settingsStore.updateDisputes({ disputeAutoCancelSub: next });
      this.auditConfig(interaction, `Dispute auto-cancel subscriptions → ${next ? "on" : "off"}`);
      await interaction.update(this.buildDisputesConfigPanel());
      return;
    }

    if (id === "config_disputes_toggle_block") {
      const next = !this.settingsStore.disputeAutoBlock();
      await this.settingsStore.updateDisputes({ disputeAutoBlock: next });
      this.auditConfig(interaction, `Dispute auto-block → ${next ? "on" : "off"}`);
      await interaction.update(this.buildDisputesConfigPanel());
      return;
    }

    if (id === "config_disputes_toggle_receipt") {
      const next = !this.settingsStore.disputeAutoAttachReceipt();
      await this.settingsStore.updateDisputes({ disputeAutoAttachReceipt: next });
      this.auditConfig(interaction, `Dispute auto-attach receipt → ${next ? "on" : "off"}`);
      await interaction.update(this.buildDisputesConfigPanel());
      return;
    }

    if (id === "config_disputes_limits") {
      const s = this.settingsStore;
      const modal = new ModalBuilder().setCustomId("config_disputes_limits_modal").setTitle("Dispute Thresholds");
      const mkInput = (cid: string, label: string, value: string) =>
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder().setCustomId(cid).setLabel(label).setStyle(TextInputStyle.Short).setRequired(true).setValue(value)
        );
      modal.addComponents(
        mkInput("reminder_days", "Reminder lead (days before due, 1-30)", String(s.disputeReminderDays())),
        mkInput("urgent_hours", "Urgent tier window (hours before due, 1-168)", String(s.disputeUrgentHours())),
        mkInput("warn_pct", "Ratio warn threshold (%)", String(s.disputeRatioWarnPct())),
        mkInput("critical_pct", "Ratio critical threshold (%)", String(s.disputeRatioCriticalPct()))
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_disputes_urgent_role_clear") {
      await this.settingsStore.updateDisputes({ disputeUrgentRoleId: null });
      this.auditConfig(interaction, "Urgent dispute role cleared");
      await interaction.update(this.buildDisputesConfigPanel());
      return;
    }

    if (id === "config_churn") {
      await interaction.update(await this.buildChurnConfigPanel());
      return;
    }

    if (id === "config_churn_toggle") {
      await this.settingsStore.updateSubscriptionEvents({
        subscriptionEventsEnabled: !this.settingsStore.subscriptionEventsEnabled(),
      });
      this.auditConfig(
        interaction,
        `Churn analytics → ${this.settingsStore.subscriptionEventsEnabled() ? "on" : "off"}`
      );
      await interaction.update(await this.buildChurnConfigPanel());
      return;
    }

    if (id === "config_churn_planmix") {
      await interaction.deferReply({ flags: 64 });
      if (!this.subscriptionEventService) return;
      try {
        const mix = await this.subscriptionEventService.snapshotPlanMix();
        const lines = mix.plans
          .sort((a, b) => b.subscriptions - a.subscriptions)
          .map(
            (p) =>
              `• **${p.planTier}** ${p.planPeriod.toLowerCase()}: ${p.subscriptions} sub(s), ${(p.mrrMinor / 100).toFixed(2)}/mo`
          );
        this.auditConfig(interaction, `Plan-mix snapshot → ${mix.scanned} active subscription(s)`);
        await interaction.editReply({
          embeds: [
            makeEmbed(
              `✅ Snapshotted **${mix.scanned}** active subscription(s).` +
                (mix.truncated ? "\n⚠️ Hit the page cap; the gauge is incomplete." : "") +
                (lines.length ? `\n\n${lines.join("\n")}` : ""),
              mix.truncated ? COLORS.warn : COLORS.success
            ),
          ],
        });
      } catch (error) {
        await interaction.editReply({
          embeds: [makeEmbed(`Plan-mix snapshot failed: ${String(error).slice(0, 500)}`, COLORS.danger)],
        });
      }
      return;
    }

    if (id === "config_churn_replay" || id === "config_churn_reemit") {
      // Detached, for the same reason as the money-out backfill: 30 days of
      // subscription events on a busy account pages for longer than Discord's
      // interaction window, and a stuck "thinking…" panel is worse than a
      // result that lands in the audit channel.
      await interaction.deferReply({ flags: 64 });
      if (!this.subscriptionEventService) return;
      if (this.churnReplayRunning) {
        await interaction.editReply({
          embeds: [
            makeEmbed(
              "A churn replay is already running. Its result will post to the billing audit channel.",
              COLORS.warn
            ),
          ],
        });
        return;
      }
      const reemit = id === "config_churn_reemit";
      this.churnReplayRunning = true;
      await interaction.editReply({
        embeds: [
          makeEmbed(
            reemit
              ? "⏳ Re-emitting every stored movement to InfluxDB at its original timestamp.\n\nThe result posts to the billing audit channel when it finishes."
              : "⏳ Replaying the last 30 days of Stripe subscription events. That window is Stripe's entire retention, so nothing older can be imported.\n\nThe result posts to the billing audit channel when it finishes; you can close this and keep working.",
            COLORS.brand
          ),
        ],
      });
      const service = this.subscriptionEventService;
      void (async () => {
        const startedAt = Date.now();
        try {
          const summary = reemit
            ? `re-emitted **${await service.reemitAll()}** stored movement(s) to InfluxDB`
            : await (async () => {
                const r = await service.replayHistory();
                return (
                  `scanned **${r.scanned}** Stripe event(s), recorded **${r.created}** new movement(s)` +
                  (r.truncated ? "; hit the page cap, run it again to continue" : "")
                );
              })();
          const secs = Math.round((Date.now() - startedAt) / 1000);
          this.auditConfig(interaction, `Churn ${reemit ? "re-emit" : "replay"} in ${secs}s → ${summary}`);
          await this.postBillingAuditEmbed(
            makeEmbed(
              `✅ **Churn ${reemit ? "re-emit" : "replay"} complete** (${secs}s)\n• ${summary}` +
                (reemit
                  ? ""
                  : "\n\n_Stripe retains events for 30 days; anything older cannot be imported and the dashboard simply starts there._"),
              COLORS.success
            )
          );
        } catch (error) {
          await this.postBillingAuditEmbed(
            makeEmbed(
              `❌ **Churn ${reemit ? "re-emit" : "replay"} failed**: ${String(error).slice(0, 500)}`,
              COLORS.danger
            )
          );
        } finally {
          this.churnReplayRunning = false;
        }
      })();
      return;
    }

    if (id === "config_money_out") {
      await interaction.update(await this.buildMoneyOutConfigPanel());
      return;
    }

    if (id === "config_money_out_toggle") {
      await this.settingsStore.updateMoneyOut({ moneyOutEnabled: !this.settingsStore.moneyOutEnabled() });
      this.auditConfig(interaction, `Money-out ledger → ${this.settingsStore.moneyOutEnabled() ? "on" : "off"}`);
      await interaction.update(await this.buildMoneyOutConfigPanel());
      return;
    }

    if (id === "config_money_out_enrich_toggle") {
      await this.settingsStore.updateMoneyOut({
        moneyOutEnrichEnabled: !this.settingsStore.moneyOutEnrichEnabled(),
      });
      this.auditConfig(
        interaction,
        `Money-out segments → ${this.settingsStore.moneyOutEnrichEnabled() ? "on" : "off"}`
      );
      await interaction.update(await this.buildMoneyOutConfigPanel());
      return;
    }

    if (id === "config_money_out_run_now") {
      await interaction.deferReply({ flags: 64 });
      if (!this.moneyOutService) return;
      // Signal the looper when Temporal is up; otherwise run the tick right
      // here. Without the fallback this button silently does nothing on a
      // Temporal-less deploy, and the reconcile is the ONLY way Stripe fees
      // and dispute fees ever reach the ledger, so "nothing happened" would be
      // indistinguishable from "there was nothing to find".
      const signalled = await this.temporalProducers?.moneyOutRunNow().catch(() => null);
      if (signalled?.ok) {
        await interaction.editReply({
          embeds: [
            makeEmbed(
              "✅ Reconcile signalled. The tick walks Stripe's balance transactions forward from the stored cursor.",
              COLORS.success
            ),
          ],
        });
        return;
      }
      try {
        const r = await this.moneyOutService.reconcile();
        this.auditConfig(interaction, `Money-out reconcile (in-process) → ${r.scanned} scanned, ${r.created} new`);
        await interaction.editReply({
          embeds: [
            makeEmbed(
              r.skipped
                ? "The money-out ledger is switched off, so there was nothing to reconcile."
                : `✅ Reconciled in-process (the looper was unreachable): scanned **${r.scanned}** balance transaction(s), recorded **${r.created}** new row(s).` +
                    (r.truncated ? "\n⚠️ Hit the page cap; run it again to continue." : "") +
                    (r.errors ? `\n⚠️ ${r.errors} error(s); check the logs.` : ""),
              r.skipped ? COLORS.warn : COLORS.success
            ),
          ],
        });
      } catch (error) {
        await interaction.editReply({
          embeds: [makeEmbed(`Reconcile failed: ${String(error).slice(0, 500)}`, COLORS.danger)],
        });
      }
      return;
    }

    if (id.startsWith("config_money_out_backfill:") || id === "config_money_out_reemit") {
      // All-time history import, run DETACHED: an account with years of history
      // pages for minutes, which would blow past Discord's interaction window
      // and leave the panel stuck on "thinking…". The result lands in the
      // billing audit channel instead, where it also stays readable afterwards.
      await interaction.deferReply({ flags: 64 });
      if (!this.moneyOutService) return;
      if (this.moneyOutBackfillRunning) {
        await interaction.editReply({
          embeds: [makeEmbed("A money-out backfill is already running. Its result will post to the billing audit channel.", COLORS.warn)],
        });
        return;
      }
      const reemit = id === "config_money_out_reemit";
      const raw = reemit ? "" : id.slice("config_money_out_backfill:".length);
      const scope: MoneyOutBackfillScope = raw === "ledger" || raw === "concessions" ? raw : "all";
      const what = reemit
        ? "Re-emitting every stored row to InfluxDB"
        : scope === "ledger"
          ? "Sweeping every balance transaction (refunds, disputes, fees)"
          : scope === "concessions"
            ? "Sweeping credit notes, write-offs and live coupons"
            : "Sweeping balance transactions AND concessions";

      this.moneyOutBackfillRunning = true;
      await interaction.editReply({
        embeds: [
          makeEmbed(
            `⏳ ${what}. This can take a few minutes on an old account.\n\n` +
              "The result posts to the billing audit channel when it finishes; you can close this and keep working.",
            COLORS.brand
          ),
        ],
      });
      const service = this.moneyOutService;
      void (async () => {
        const startedAt = Date.now();
        try {
          const result = await service.backfillHistory({
            // A pure re-emit sweeps NOTHING: it only republishes rows that are
            // already stored, so touching Stripe at all would be waste.
            scope: reemit ? "none" : scope,
            reemitAll: reemit,
          });
          const secs = Math.round((Date.now() - startedAt) / 1000);
          const parts: string[] = [];
          if (scope !== "concessions" && !reemit) {
            parts.push(`scanned **${result.scanned}** balance transaction(s), **${result.created}** new ledger row(s)`);
          }
          if (scope !== "ledger" && !reemit) {
            parts.push(
              `**${result.creditNotes}** credit note(s), **${result.writeOffs}** write-off(s), **${result.discounts}** discount(s) across **${result.invoicesScanned}** paid invoice(s)`
            );
          }
          if (result.points) parts.push(`**${result.points}** point(s) re-emitted to InfluxDB`);
          this.auditConfig(interaction, `Money-out backfill (${reemit ? "re-emit" : scope}) in ${secs}s → ${parts.join("; ") || "nothing found"}`);
          await this.postBillingAuditEmbed(
            makeEmbed(
              `✅ **Money-out backfill complete** (${reemit ? "re-emit" : scope}, ${secs}s)\n` +
                (parts.length ? parts.map((p) => `• ${p}`).join("\n") : "• nothing found") +
                (result.repaired
                  ? `\n\n🔧 Corrected **${result.repaired}** existing row(s) that an earlier pass had left incomplete.`
                  : "") +
                (result.truncated ? "\n⚠️ The ledger sweep hit its page cap. Run it again to continue." : "") +
                (!result.points && !reemit
                  ? "\n\n_InfluxDB inactive or nothing new: use **Re-emit to InfluxDB** after enabling it to populate Grafana from the stored rows._"
                  : ""),
              COLORS.success
            )
          );
        } catch (error) {
          await this.postBillingAuditEmbed(
            makeEmbed(`❌ **Money-out backfill failed**: ${String(error).slice(0, 500)}`, COLORS.danger)
          );
        } finally {
          this.moneyOutBackfillRunning = false;
        }
      })();
      return;
    }

    if (id === "config_disputes_backfill") {
      // All-time Stripe sweep into the local mirror + historical Influx outcome
      // points. Idempotent, so re-runs are allowed (e.g. after enabling Influx).
      await interaction.deferReply({ flags: 64 });
      if (!this.disputes) return;
      try {
        const result = await backfillDisputeHistory(
          this.disputes.stripeClient,
          this.disputes.disputeStore,
          this.disputes.segments
        );
        await this.settingsStore.updateDisputes({ disputeBackfillDoneAt: new Date() });
        this.auditConfig(
          interaction,
          `Dispute history backfilled → ${result.swept} swept, ${result.terminal} closed, ${result.points} Influx point(s)${result.truncated ? " (sweep truncated)" : ""}`
        );
        await interaction.editReply({
          embeds: [
            makeEmbed(
              `✅ Backfill complete: swept **${result.swept}** dispute(s) from Stripe (all-time), **${result.terminal}** closed.` +
                (result.points
                  ? ` Wrote **${result.points}** historical outcome point(s) to InfluxDB.`
                  : " Influx exporter inactive: no analytics points written (re-run after enabling it).") +
                (result.truncated ? "\n⚠️ Sweep hit the page cap. Run again to continue." : ""),
              COLORS.success
            ),
          ],
        });
      } catch (error) {
        await interaction.editReply({
          embeds: [makeEmbed(`Backfill failed: ${String(error).slice(0, 500)}`, COLORS.danger)],
        });
      }
      return;
    }

    if (id === "config_disputes_radar") {
      await interaction.deferUpdate();
      if (!this.disputes) return;
      // List ids are plain rsl_… identifiers, not secrets: safe to display.
      const results = await this.disputes.blockService.ensureRadarLists();
      const summary = results
        .map((r) => `${r.kind}: ${r.listId ? `${r.created ? "created" : "ok"} (\`${r.listId}\`)` : `FAILED: ${r.error?.slice(0, 100)}`}`)
        .join(" · ");
      this.auditConfig(interaction, `Radar value lists provisioned → ${summary.slice(0, 400)}`);
      await interaction.editReply(this.buildDisputesConfigPanel());
      return;
    }

    if (id === "config_disputes_run_now") {
      await interaction.deferUpdate();
      const result = await this.temporalOps?.producers.disputesRunNow();
      this.auditConfig(
        interaction,
        `Dispute check triggered → ${result?.ok ? "signalled" : "not routable (Temporal off?)"}`
      );
      await interaction.editReply(this.buildDisputesConfigPanel());
      return;
    }

    if (id === "config_billing_plans") {
      // Plan allowlist for the /billing subscription pickers: the panel and
      // its flows live in the billing admin; its Back returns to config_billing.
      await this.billingAdmin.openPlanSettings(interaction);
      return;
    }

    if (id === "config_intercom") {
      await interaction.update(await this.buildIntercomPanel());
      return;
    }

    if (id === "config_intercom_region") {
      const order: IntercomRegion[] = ["us", "eu", "au"];
      const next = order[(order.indexOf(this.settingsStore.intercomRegion()) + 1) % order.length];
      await this.settingsStore.updateIntercom({ intercomRegion: next });
      this.auditConfig(interaction, `Intercom region → ${next.toUpperCase()}`);
      await interaction.update(await this.buildIntercomPanel());
      return;
    }

    if (id === "config_sentry") {
      await interaction.update(this.buildSentryPanel());
      return;
    }

    if (id === "config_sentryfeedback") {
      await interaction.update(await this.buildSentryFeedbackPanel());
      return;
    }

    if (id === "config_postiz") {
      await interaction.update(this.buildPostizLookupPanel());
      return;
    }

    if (id === "config_resend") {
      await interaction.update(this.buildResendPanel());
      return;
    }

    if (id === "config_resend_toggle") {
      const enabling = !this.settingsStore.resendEnabled();
      await this.settingsStore.updateResend({ resendEnabled: enabling });
      this.auditConfig(interaction, `Resend suppression lookups → ${enabling ? "on" : "off"}`);
      await interaction.update(this.buildResendPanel());
      return;
    }

    if (id === "config_resend_key") {
      const modal = new ModalBuilder().setCustomId("config_resend_key_modal").setTitle("Resend API key");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("api_key")
            .setLabel("Full access key (blank = keep, off = clear)")
            .setPlaceholder("re_...")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_resend_hook" || id === "config_resend_unhook") {
      await interaction.deferReply({ flags: 64 });
      const logSvc = this.deliveryLog;
      if (!logSvc) {
        await interaction.editReply({ embeds: [makeEmbed("The delivery log is not available on this instance.", COLORS.warn)] });
        return;
      }
      const actor = { surface: "config" as const, id: interaction.user.id, name: interaction.user.username };
      if (id === "config_resend_hook") {
        const r = await logSvc.registerAndBackfill(actor);
        if (r.ok) this.auditConfig(interaction, "Resend delivery webhook registered");
        await interaction.editReply({ embeds: [makeEmbed(r.text, r.ok ? COLORS.success : COLORS.danger)] });
      } else {
        const r = await logSvc.removeWebhook(actor);
        if (r.ok) this.auditConfig(interaction, "Resend delivery webhook removed");
        await interaction.editReply({
          embeds: [
            makeEmbed(
              r.ok ? "Webhook removed. The log keeps what it has and stops growing." : `Could not remove it: ${r.error}`,
              r.ok ? COLORS.success : COLORS.danger
            ),
          ],
        });
      }
      await interaction.webhook.editMessage(interaction.message, this.buildResendPanel()).catch(() => {});
      return;
    }

    if (id === "config_resend_test") {
      await interaction.deferReply({ flags: 64 });
      const client = this.resendClient;
      if (!client) {
        await interaction.editReply({ embeds: [makeEmbed("Resend is not available on this instance.", COLORS.warn)] });
        return;
      }
      client.clearCache();
      const result = await client.selfTest();
      await interaction.editReply({ embeds: [makeEmbed(result.detail, result.ok ? COLORS.success : COLORS.danger)] });
      return;
    }

    if (id === "config_postiz_toggle") {
      const enabling = !this.settingsStore.postizLookupEnabled();
      await this.settingsStore.updatePostiz({ postizLookupEnabled: enabling });
      this.auditConfig(interaction, `Postiz lookup → ${enabling ? "on" : "off"}`);
      await interaction.update(this.buildPostizLookupPanel());
      return;
    }

    if (id === "config_postiz_creds") {
      const modal = new ModalBuilder().setCustomId("config_postiz_creds_modal").setTitle("Postiz Lookup");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("base_url")
            .setLabel("Backend base URL")
            .setPlaceholder("https://api.postiz.com")
            .setStyle(TextInputStyle.Short)
            // Not a secret, so it is safe to pre-fill and edit in place.
            .setValue(this.settingsStore.postizBaseUrl() ?? "")
            .setRequired(false)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("api_key")
            .setLabel("Org API key (blank = keep, off = clear)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_postiz_test") {
      await interaction.deferReply({ flags: 64 });
      const client = this.postizClient;
      if (!client) {
        await interaction.editReply({
          embeds: [makeEmbed("The Postiz lookup is not available on this instance.", COLORS.warn)],
        });
        return;
      }
      // A stale cached answer would make a just-fixed key look broken.
      client.clearCache();
      const result = await client.selfTest();
      await interaction.editReply({
        embeds: [makeEmbed(result.detail, result.ok ? COLORS.success : COLORS.danger)],
      });
      return;
    }

    if (id === "config_sentryfeedback_toggle") {
      const enabling = !this.settingsStore.sentryReadEnabled();
      // First enable stamps the no-backfill floor; disable/re-enable keeps it
      // (a re-enable imports the gap, never pre-floor history).
      const firstEnable = enabling && !this.settingsStore.sentryFeedbackWatermarkAt();
      await this.settingsStore.updateSentryFeedback({
        sentryReadEnabled: enabling,
        ...(firstEnable ? { sentryFeedbackWatermarkAt: new Date() } : {}),
      });
      this.auditConfig(
        interaction,
        `Sentry feedback import → ${enabling ? "on" : "off"}${firstEnable ? " (import floor stamped: older feedback never imports)" : ""}`
      );
      await interaction.update(await this.buildSentryFeedbackPanel());
      return;
    }

    if (id === "config_sentryfeedback_creds") {
      const modal = new ModalBuilder()
        .setCustomId("config_sentryfeedback_creds_modal")
        .setTitle("Sentry Feedback Credentials");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("read_token")
            .setLabel("Org auth token (blank = keep, off = clear)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("webhook_secret")
            .setLabel("Webhook secret (blank = keep, off = clear)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_sentryfeedback_scope") {
      const s = this.settingsStore;
      const modal = new ModalBuilder().setCustomId("config_sentryfeedback_scope_modal").setTitle("Sentry Feedback Scope");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("org_slug")
            .setLabel("Org slug")
            .setStyle(TextInputStyle.Short)
            .setValue(s.sentryOrgSlug() ?? "")
            .setRequired(false)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("projects")
            .setLabel("Project slugs (comma-separated, blank=all)")
            .setStyle(TextInputStyle.Short)
            .setValue(s.sentryFeedbackProjectSlugs().join(", "))
            .setRequired(false)
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("region")
            .setLabel("Region: us or eu")
            .setStyle(TextInputStyle.Short)
            .setValue(s.sentryReadRegion())
            .setRequired(false)
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_sentryfeedback_floor") {
      const current = this.settingsStore.sentryFeedbackWatermarkAt();
      const modal = new ModalBuilder().setCustomId("config_sentryfeedback_floor_modal").setTitle("Sentry Import Floor");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("floor")
            .setLabel("Floor: 3d, 12h, now, or 2026-09-18T00:00Z")
            .setStyle(TextInputStyle.Short)
            .setPlaceholder(current ? current.toISOString() : "blank = keep")
            .setRequired(false)
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_sentryfeedback_tickettype") {
      await interaction.deferUpdate();
      try {
        const types = await this.intercomClient.listTicketTypes();
        // Both categories technically work, but Customer first: convert merges
        // conversation + ticket into ONE inbox object (BridgeHub rationale).
        const rank = (t: { category?: string | null }) => {
          const c = (t.category ?? "").toLowerCase();
          return c === "customer" ? 0 : c === "back-office" ? 1 : 2;
        };
        const pool = [...types].sort((a, b) => rank(a) - rank(b));
        const current = this.settingsStore.sentryFeedbackTicketTypeId();
        const select = new StringSelectMenuBuilder()
          .setCustomId("config_sentryfeedback_tickettype_pick")
          .setPlaceholder("Ticket type for imported feedback")
          .addOptions([
            {
              label: "(conversation only)",
              value: "__none__",
              description: "Import as plain conversations (no ticket)",
              default: !current,
            },
            ...pool.slice(0, 24).map((t) => ({
              label: t.name.slice(0, 100),
              value: t.id,
              description: `${t.category ?? "?"} · id ${t.id}`.slice(0, 100),
              default: t.id === current,
            })),
          ]);
        await interaction.editReply({
          embeds: [
            makeEmbed(
              "New imports are converted into a ticket of this type right after creation (Customer category recommended: one unified inbox object). Existing imports stay as they are.",
              COLORS.neutral
            ),
          ],
          components: [
            new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder().setCustomId("config_sentryfeedback").setLabel("Back").setStyle(ButtonStyle.Secondary)
            ),
          ],
        });
      } catch (e) {
        await interaction.followUp({
          embeds: [makeEmbed(`Could not list ticket types: ${e instanceof Error ? e.message : e}`, COLORS.danger)],
          flags: 64,
        });
      }
      return;
    }

    if (id === "config_sentryfeedback_team") {
      await interaction.deferUpdate();
      try {
        const teams = await this.intercomClient.listTeams();
        const current = this.settingsStore.sentryFeedbackTeamId();
        const select = new StringSelectMenuBuilder()
          .setCustomId("config_sentryfeedback_team_pick")
          .setPlaceholder("Team for imported feedback conversations")
          .addOptions([
            {
              label: "(unassigned)",
              value: "__none__",
              description: "Imports land in the shared inbox",
              default: !current,
            },
            ...teams.slice(0, 24).map((t) => ({
              label: t.name.slice(0, 100),
              value: t.id,
              description: `id ${t.id}`,
              default: t.id === current,
            })),
          ]);
        await interaction.editReply({
          embeds: [
            makeEmbed(
              "Imported feedback conversations get assigned to this team on creation (a team also opts them into balanced auto-assignment when that is enabled for it). Agents can reassign afterwards.",
              COLORS.neutral
            ),
          ],
          components: [
            new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select),
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              new ButtonBuilder().setCustomId("config_sentryfeedback").setLabel("Back").setStyle(ButtonStyle.Secondary)
            ),
          ],
        });
      } catch (e) {
        await interaction.followUp({
          embeds: [makeEmbed(`Could not list Intercom teams: ${e instanceof Error ? e.message : e}`, COLORS.danger)],
          flags: 64,
        });
      }
      return;
    }

    if (id === "config_sentryfeedback_sync_now") {
      await interaction.deferUpdate();
      const before = this.settingsStore.sentryFeedbackLastAttemptAt()?.getTime() ?? 0;
      const result = await this.temporalOps?.producers.sentryFeedbackRunNow();
      // The tick runs in the worker, so re-rendering immediately would show
      // the same stamps a silently failing sync has been showing all along.
      // Wait for the attempt stamp to move, then render the outcome.
      const outcome = result?.ok ? await this.awaitSentryFeedbackAttempt(before) : "not routable (Temporal off?)";
      this.auditConfig(interaction, `Sentry feedback sync triggered → ${outcome}`);
      await interaction.editReply(await this.buildSentryFeedbackPanel());
      return;
    }

    if (id === "config_sentry_dsn") {
      const modal = new ModalBuilder().setCustomId("config_sentry_dsn_modal").setTitle("Sentry DSN");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          // No-echo: a DSN is a credential; don't re-render it. Blank = keep.
          new TextInputBuilder()
            .setCustomId("dsn")
            .setLabel("DSN (blank keeps · 'off' disables)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setPlaceholder(
              this.settingsStore.sentryDsn() ? "•••• stored (blank keeps · 'off' disables)" : "https://…@…ingest.sentry.io/…"
            )
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_sentry_options") {
      const modal = new ModalBuilder().setCustomId("config_sentry_options_modal").setTitle("Sentry Rates & Environment");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("environment")
            .setLabel("Environment name")
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setValue(this.settingsStore.sentryEnvironment())
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("traces_rate")
            .setLabel("Traces sample rate (0.0-1.0)")
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setValue(String(this.settingsStore.sentryTracesSampleRate()))
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("profiles_rate")
            .setLabel("Profiles sample rate (0.0-1.0)")
            .setStyle(TextInputStyle.Short)
            .setRequired(true)
            .setValue(String(this.settingsStore.sentryProfilesSampleRate()))
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (
      id === "config_sentry_toggle_logs" ||
      id === "config_sentry_toggle_debug" ||
      id === "config_sentry_toggle_pii" ||
      id === "config_sentry_toggle_ai"
    ) {
      const s = this.settingsStore;
      let change: string;
      if (id === "config_sentry_toggle_logs") {
        await s.updateSentry({ sentryLogsEnabled: !s.sentryLogsEnabled() });
        change = `Sentry logs → ${s.sentryLogsEnabled() ? "on" : "off"}`;
      } else if (id === "config_sentry_toggle_debug") {
        await s.updateSentry({ sentryDebug: !s.sentryDebug() });
        change = `Sentry debug → ${s.sentryDebug() ? "on" : "off"}`;
      } else if (id === "config_sentry_toggle_pii") {
        await s.updateSentry({ sentrySendDefaultPii: !s.sentrySendDefaultPii() });
        change = `Sentry default PII → ${s.sentrySendDefaultPii() ? "on" : "off"}`;
      } else {
        await s.updateSentry({ sentryAiRecordContent: !s.sentryAiRecordContent() });
        setAiRecordContent(s.sentryAiRecordContent());
        change = `Sentry AI content capture → ${s.sentryAiRecordContent() ? "on" : "off"}`;
      }
      const { note } = await this.applySentrySettings();
      this.auditConfig(interaction, change);
      await interaction.update(this.buildSentryPanel());
      if (note) await interaction.followUp({ embeds: [makeEmbed(note, COLORS.brand)], flags: 64 });
      return;
    }

    if (id === "config_sentry_test") {
      await interaction.deferReply({ flags: 64 });
      const res = await sendSentryTestEvent("config_test_button");
      await interaction.editReply({
        embeds: [
          makeEmbed(
            !res
              ? "Sentry is not active in this process. Set a DSN (first-time enable is live), or restart if you changed an existing one."
              : res.flushed
                ? `✅ Test event delivered: id \`${res.eventId}\`. It shows up in Sentry → Issues as an *info* message within seconds.`
                : `⚠️ Test event queued (id \`${res.eventId}\`) but the flush timed out. Check the DSN and outbound network.`,
            !res ? COLORS.warn : res.flushed ? COLORS.success : COLORS.danger
          ),
        ],
      });
      return;
    }

    if (id === "config_analytics") {
      await interaction.update(await this.buildAnalyticsPanel());
      return;
    }

    if (id.startsWith("config_vault")) {
      await this.handleVaultConfigButton(interaction, id);
      return;
    }

    if (id.startsWith("config_temporal")) {
      await this.handleTemporalConfigButton(interaction, id);
      return;
    }

    if (id === "config_analytics_influx") {
      const s = this.settingsStore;
      const modal = new ModalBuilder().setCustomId("config_analytics_influx_modal").setTitle("InfluxDB 2.x Connection");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("url")
            .setLabel("URL (e.g. https://influx.example.com:8086)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(s.influxUrl() ?? "")
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("org")
            .setLabel("Organization")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(s.influxOrg() ?? "")
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("bucket")
            .setLabel("Bucket")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setValue(s.influxBucket() ?? "")
        ),
        new ActionRowBuilder<TextInputBuilder>().addComponents(
          new TextInputBuilder()
            .setCustomId("token")
            .setLabel("API token (blank = keep current)")
            .setStyle(TextInputStyle.Short)
            .setRequired(false)
            .setPlaceholder(s.influxToken() ? "•••• stored (leave blank to keep)" : "write-scoped token for the bucket")
        )
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_analytics_toggle_influx") {
      await this.settingsStore.updateAnalytics({ influxEnabled: !this.settingsStore.influxEnabled() });
      await reconfigureInflux(this.settingsStore.influxConfig());
      this.auditConfig(interaction, `Influx export → ${this.settingsStore.influxEnabled() ? "on" : "off"}`);
      await interaction.update(await this.buildAnalyticsPanel());
      return;
    }

    if (id === "config_analytics_rebuild") {
      // Confirm step, even though the run itself is one press.
      //
      // This is not a dry run: it is the only defense against a misclick, and
      // against a staging instance that has been pointed at the production
      // bucket. Naming the BUCKET is the part that matters: an operator who
      // reads the wrong name here is the one person who can still stop it.
      await interaction.deferReply({ flags: 64 });
      const st = this.settingsStore;
      if (st.analyticsRebuildActive()) {
        await interaction.editReply({
          embeds: [
            makeEmbed(
              `A rebuild is already running (**${st.analyticsRebuildPhase()}**). Its result will post to the billing audit channel.`,
              COLORS.warn
            ),
          ],
        });
        return;
      }
      const confirm = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId("config_analytics_rebuild_go")
          .setLabel("Wipe and rebuild")
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId("config_analytics").setLabel("Cancel").setStyle(ButtonStyle.Secondary)
      );
      await interaction.editReply({
        embeds: [
          makeEmbed(
            [
              `⚠️ This **permanently deletes** analytics data from bucket \`${st.influxBucket()}\` at \`${st.influxUrl()}\`.`,
              "",
              "**Deleted and rebuilt** from Postgres: money_out, dispute_outcomes, subscription_events, dispute_event, dispute_auto_resolve, ai_runs.",
              "**Left alone**: billing_events and every gauge: nothing can regenerate those, so they are never touched.",
              "",
              "It re-walks all of Stripe first and only wipes once that succeeds, so a failure part-way leaves the bucket as it is.",
              "Expect **minutes to hours**. Progress and the result post to the billing audit channel.",
              "",
              "_Numbers will move: historical segments stop reading \"unknown\", discounts switch from a one-per-coupon estimate to per-invoice actuals, and totals are USD rather than mixed currencies._",
            ].join("\n"),
            COLORS.danger
          ),
        ],
        components: [confirm],
      });
      return;
    }

    if (id === "config_analytics_rebuild_go") {
      await interaction.deferReply({ flags: 64 });
      // /config is admin-gated at the entry point, but this is destructive and
      // irreversible, so the handler re-checks rather than trusting that.
      if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
        await interaction.editReply({
          embeds: [makeEmbed("Administrator permission is required to rebuild analytics.", COLORS.danger)],
        });
        return;
      }
      const started = await this.temporalProducers?.startAnalyticsRebuild().catch((e) => ({
        ok: false as const,
        reason: String(e),
      }));
      if (!started?.ok) {
        // No in-process fallback on purpose. A multi-hour job that a restart
        // silently abandons is exactly what the workflow exists to prevent, and
        // abandoning it half-way through the wipe would be worse than not
        // starting at all.
        await interaction.editReply({
          embeds: [
            makeEmbed(
              "Could not start the rebuild: Temporal is unreachable, and this job is not safe to run without it (a restart mid-run would abandon it). Check the worker in /config → Temporal and try again.",
              COLORS.danger
            ),
          ],
        });
        return;
      }
      this.auditConfig(interaction, `Full analytics rebuild started (bucket ${this.settingsStore.influxBucket()})`);
      await interaction.editReply({
        embeds: [
          makeEmbed(
            "⏳ Rebuild started. It walks Stripe first, then wipes and re-emits.\n\nThe result posts to the billing audit channel; you can close this and keep working.",
            COLORS.brand
          ),
        ],
      });
      return;
    }

    if (id === "config_analytics_test") {
      await interaction.deferReply({ flags: 64 });
      try {
        await pingInflux();
        await interaction.editReply({
          embeds: [makeEmbed("✅ Test point written and flushed. Check the `bot_health` measurement.", COLORS.success)],
        });
      } catch (error) {
        await interaction.editReply({
          embeds: [makeEmbed(`Test write failed: ${error instanceof Error ? error.message : String(error)}`, COLORS.danger)],
        });
      }
      return;
    }

    if (id === "config_intercom_secrets") {
      const s = this.settingsStore;
      const modal = new ModalBuilder().setCustomId("config_intercom_secrets_modal").setTitle("Intercom Secrets");
      // No-echo: never pre-fill the stored secrets (shoulder-surf / screen-share
      // / client-cache exposure). Placeholder signals "stored"; blank = keep.
      const accessToken = new TextInputBuilder()
        .setCustomId("access_token")
        .setLabel("Access token (blank = keep current)")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setPlaceholder(s.intercomAccessToken() ? "•••• stored (leave blank to keep)" : "Developer Hub → your app → Access token");
      const clientSecret = new TextInputBuilder()
        .setCustomId("client_secret")
        .setLabel("Client secret (blank keeps · 'off' disables)")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setPlaceholder(s.intercomClientSecret() ? "•••• stored (blank keeps · 'off' disables)" : "blank = inbound webhook stays off");
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(accessToken),
        new ActionRowBuilder<TextInputBuilder>().addComponents(clientSecret)
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_intercom_admin") {
      await interaction.deferUpdate();
      try {
        const [admins, me] = await Promise.all([
          this.intercomClient.listAdmins(),
          this.intercomClient.getMe().catch(() => null),
        ]);
        const current = this.settingsStore.intercomAdminId();
        const options = admins.slice(0, 25).map((a) => ({
          label: (a.name || `Admin ${a.id}`).slice(0, 100),
          value: a.id,
          description: (a.email ?? undefined)?.slice(0, 100),
          default: a.id === current,
        }));
        if (me && !options.some((o) => o.value === me.id)) {
          options.pop();
          options.push({ label: `${me.name ?? "Token owner"} (token owner)`, value: me.id, description: me.email ?? undefined, default: me.id === current });
        }
        if (options.length === 0) {
          await interaction.followUp({ embeds: [makeEmbed("Intercom returned no admins. Check the access token.", COLORS.danger)], flags: 64 });
          return;
        }
        const select = new StringSelectMenuBuilder()
          .setCustomId("config_intercom_admin_pick")
          .setPlaceholder("Fallback authoring admin")
          .addOptions(options);
        const back = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId("config_intercom").setLabel("Back").setStyle(ButtonStyle.Secondary)
        );
        await interaction.editReply({
          embeds: [
            makeEmbed(
              [
                "Pick the admin the bridge authors as when the Operator/Fin bot is rejected (or was never detected).",
                "The bridge prefers the auto-detected Operator; this admin is the fallback. Echo suppression is part-id based, so even an admin who actually answers tickets is safe to pick.",
              ].join("\n"),
              COLORS.neutral
            ),
          ],
          components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select), back],
        });
      } catch (e) {
        await interaction.followUp({
          embeds: [makeEmbed(`Could not list Intercom admins: ${e instanceof Error ? e.message : e}`, COLORS.danger)],
          flags: 64,
        });
      }
      return;
    }

    if (id === "config_audit") {
      await interaction.update(this.buildAuditPanel());
      return;
    }

    if (id === "config_audit_clear_channel") {
      // Log before clearing so the "turned off" entry still reaches the channel.
      await this.audit.log({
        title: "⚙️ Config updated",
        severity: "neutral",
        actor: interaction.user.displayName,
        actorIconUrl: interaction.user.displayAvatarURL(),
        fields: [{ name: "Change", value: "Audit log channel → cleared (audit trail off)" }],
      });
      await this.settingsStore.updateGeneral({ auditLogChannelId: null });
      await interaction.update(this.buildAuditPanel());
      return;
    }

    if (id === "config_billing_limits") {
      const s = this.settingsStore;
      const modal = new ModalBuilder().setCustomId("config_billing_limits_modal").setTitle("Refund Guardrails");
      const amount = new TextInputBuilder()
        .setCustomId("amount")
        .setLabel("Max refund (whole units, blank = off)")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setValue(s.refundMaxAmount() != null ? String(s.refundMaxAmount()! / 100) : "");
      const currency = new TextInputBuilder()
        .setCustomId("currency")
        .setLabel("Limit currency (3-letter code)")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setValue(s.refundMaxAmountCurrency());
      const velocity = new TextInputBuilder()
        .setCustomId("velocity")
        .setLabel("Max refunds per 24h (blank = off)")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setValue(s.refundMaxPer24h() != null ? String(s.refundMaxPer24h()) : "");
      const velocityUser = new TextInputBuilder()
        .setCustomId("velocity_user")
        .setLabel("Max refunds/24h per user (blank = off)")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setValue(s.refundMaxPer24hPerUser() != null ? String(s.refundMaxPer24hPerUser()) : "");
      const memberAge = new TextInputBuilder()
        .setCustomId("member_age")
        .setLabel("Min membership age, days (blank = off)")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setValue(s.refundMinMemberAgeDays() != null ? String(s.refundMinMemberAgeDays()) : "");
      // 5 inputs = Discord's per-modal ceiling; no further guardrail can be added here.
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(amount),
        new ActionRowBuilder<TextInputBuilder>().addComponents(currency),
        new ActionRowBuilder<TextInputBuilder>().addComponents(velocity),
        new ActionRowBuilder<TextInputBuilder>().addComponents(velocityUser),
        new ActionRowBuilder<TextInputBuilder>().addComponents(memberAge)
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_billing_eligibility") {
      const s = this.settingsStore;
      const modal = new ModalBuilder().setCustomId("config_billing_eligibility_modal").setTitle("Refund Eligibility");
      const chargeAge = new TextInputBuilder()
        .setCustomId("charge_age")
        .setLabel("Max charge age, days (blank = off)")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setValue(s.refundMaxChargeAgeDays() != null ? String(s.refundMaxChargeAgeDays()) : "");
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(chargeAge));
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_ai_model") {
      const modal = new ModalBuilder().setCustomId("config_ai_model_modal").setTitle("AI Model");
      const main = new TextInputBuilder()
        .setCustomId("model")
        .setLabel("Model (dispute-evidence drafts)")
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setValue(this.settingsStore.aiModel());
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(main));
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_ai_perf") {
      const s = this.settingsStore;
      const modal = new ModalBuilder().setCustomId("config_ai_perf_modal").setTitle("AI Speed Limits");
      const effortAsk = new TextInputBuilder()
        .setCustomId("effort_ask")
        .setLabel("Effort (low/medium/high/max)")
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setValue(s.aiEffortAsk());
      const budgetAsk = new TextInputBuilder()
        .setCustomId("budget_ask")
        .setLabel("Budget (USD per run)")
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setValue(String(s.aiMaxBudgetUsdAsk()));
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(effortAsk),
        new ActionRowBuilder<TextInputBuilder>().addComponents(budgetAsk)
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_kb_interval") {
      const modal = new ModalBuilder().setCustomId("config_kb_interval_modal").setTitle("KB Refresh Interval");
      const input = new TextInputBuilder()
        .setCustomId("hours")
        .setLabel("Hours between refreshes (1-168)")
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setValue(String(this.settingsStore.kbRefreshIntervalHours()));
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_limits") {
      const modal = new ModalBuilder().setCustomId("config_limits_modal").setTitle("Ticket Limits");
      const maxOpen = new TextInputBuilder()
        .setCustomId("max_open")
        .setLabel("Max open tickets per user (0 = off)")
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setValue(String(this.settingsStore.maxOpenTicketsPerUser()));
      const cooldown = new TextInputBuilder()
        .setCustomId("cooldown")
        .setLabel("Minutes between new tickets (0 = off)")
        .setStyle(TextInputStyle.Short)
        .setRequired(true)
        .setValue(String(this.settingsStore.ticketCooldownMinutes()));
      modal.addComponents(
        new ActionRowBuilder<TextInputBuilder>().addComponents(maxOpen),
        new ActionRowBuilder<TextInputBuilder>().addComponents(cooldown)
      );
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_set_repo") {
      const modal = new ModalBuilder().setCustomId("config_repo_modal").setTitle("GitHub Repo");
      const input = new TextInputBuilder()
        .setCustomId("repo")
        .setLabel("owner/repo")
        .setStyle(TextInputStyle.Short)
        .setRequired(false)
        .setValue(this.settingsStore.githubRepo() ?? "");
      modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
      await interaction.showModal(modal);
      return;
    }

    if (id === "config_tag_add") {
      await interaction.showModal(this.buildTagModal());
      return;
    }

    if (id === "config_escalation") {
      await interaction.update(this.buildEscalationPanel());
      return;
    }

    // Tier-scoped buttons: customId is `config_tier_<action>:<tierId>`
    if (id.startsWith("config_tier_")) {
      const [tierAction, tierId] = id.split(":");
      const tier = this.tierStore.byId(tierId);
      if (!tier) {
        await interaction.update(this.buildEscalationPanel());
        return;
      }
      if (tierAction === "config_tier_up" || tierAction === "config_tier_down") {
        // "Up" in the displayed list = toward tier 1 (lower position index).
        await this.tierStore.move(tier.id, tierAction === "config_tier_up" ? -1 : 1);
        this.auditConfig(interaction, `Escalation tier ${tier.name} → moved ${tierAction === "config_tier_up" ? "up" : "down"}`);
        const moved = this.tierStore.byId(tier.id);
        await interaction.update(moved ? this.buildTierEditPanel(moved) : this.buildEscalationPanel());
        return;
      }
      if (tierAction === "config_tier_rename") {
        const modal = new ModalBuilder().setCustomId(`config_tier_rename_modal:${tier.id}`).setTitle("Rename Tier");
        const input = new TextInputBuilder()
          .setCustomId("name")
          .setLabel("Tier name")
          .setStyle(TextInputStyle.Short)
          .setRequired(true)
          .setMaxLength(80)
          .setValue(tier.name);
        modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
        await interaction.showModal(modal);
        return;
      }
      if (tierAction === "config_tier_delete") {
        await this.tierStore.remove(tier.id);
        this.auditConfig(interaction, `Escalation tier deleted → ${tier.name}`);
        await interaction.update(this.buildEscalationPanel());
        return;
      }
      return;
    }

    // Tag-scoped buttons: customId is `config_tag_<action>:<tagId>`
    const [action, tagId] = id.split(":");
    const tag = tagId ? this.settingsStore.tagById(tagId) : undefined;
    if (!tag) {
      // Doubles as the tombstone for removed config controls sitting on stale
      // ephemeral panels.
      await interaction.reply({
        embeds: [makeEmbed("This control no longer exists. Run /config again.", COLORS.warn)],
        flags: 64,
      });
      return;
    }

    if (action === "config_tag_set_initial") {
      await this.settingsStore.editTag(tag.id, { isInitial: true });
      this.auditConfig(interaction, `Status tag ${tag.emoji} ${tag.label} → set as initial`);
    } else if (action === "config_tag_toggle_closes") {
      await this.settingsStore.editTag(tag.id, { closesThread: !tag.closesThread });
      this.auditConfig(interaction, `Status tag ${tag.emoji} ${tag.label} → closes thread: ${!tag.closesThread ? "on" : "off"}`);
    } else if (action === "config_tag_toggle_reminder") {
      await this.settingsStore.editTag(tag.id, { reminderEnabled: !tag.reminderEnabled });
      this.auditConfig(interaction, `Status tag ${tag.emoji} ${tag.label} → reminders: ${!tag.reminderEnabled ? "on" : "off"}`);
    } else if (action === "config_tag_target") {
      const next: ReminderTarget = tag.reminderTarget === "CUSTOMER" ? "SUPPORT" : "CUSTOMER";
      await this.settingsStore.editTag(tag.id, { reminderTarget: next });
      this.auditConfig(interaction, `Status tag ${tag.emoji} ${tag.label} → reminder target: ${next.toLowerCase()}`);
    } else if (action === "config_tag_toggle_reply_target") {
      const next = !tag.isCustomerReplyTarget;
      await this.settingsStore.editTag(tag.id, { isCustomerReplyTarget: next });
      this.auditConfig(interaction, `Status tag ${tag.emoji} ${tag.label} → customer-reply target: ${next ? "on" : "off"}`);
    } else if (action === "config_tag_move_up" || action === "config_tag_move_down") {
      const dir = action === "config_tag_move_up" ? "up" : "down";
      await this.settingsStore.moveTag(tag.id, dir);
      this.auditConfig(interaction, `Status tag ${tag.emoji} ${tag.label} → moved ${dir}`);
    } else if (action === "config_tag_edit_basic") {
      await interaction.showModal(this.buildTagModal(tag));
      return;
    } else if (action === "config_tag_delete") {
      await this.handleTagDelete(interaction, tag.id);
      return;
    } else {
      return;
    }

    const updated = this.settingsStore.tagById(tag.id);
    if (updated) await interaction.update(this.buildTagEditPanel(updated));
  }

  private buildTagModal(tag?: StatusTag): ModalBuilder {
    const modal = new ModalBuilder()
      .setCustomId(tag ? `config_tag_edit_modal:${tag.id}` : "config_tag_add_modal")
      .setTitle(tag ? "Edit Tag" : "Add Tag");

    const emoji = new TextInputBuilder().setCustomId("emoji").setLabel("Emoji").setStyle(TextInputStyle.Short).setRequired(true);
    const label = new TextInputBuilder().setCustomId("label").setLabel("Label").setStyle(TextInputStyle.Short).setRequired(true);
    const days = new TextInputBuilder()
      .setCustomId("days")
      .setLabel("Reminder days (blank = disabled)")
      .setStyle(TextInputStyle.Short)
      .setRequired(false);
    const autoclose = new TextInputBuilder()
      .setCustomId("autoclose")
      // Reminder tags: N reminder rounds. Resolved tag: N days of customer silence.
      .setLabel("Auto-close after N (reminders / days)")
      .setStyle(TextInputStyle.Short)
      .setRequired(false);

    if (tag) {
      emoji.setValue(tag.emoji);
      label.setValue(tag.label);
      if (tag.reminderEnabled) days.setValue(String(tag.reminderDays));
      if (tag.autoCloseAfter != null) autoclose.setValue(String(tag.autoCloseAfter));
    }

    const rows = [
      new ActionRowBuilder<TextInputBuilder>().addComponents(emoji),
      new ActionRowBuilder<TextInputBuilder>().addComponents(label),
      new ActionRowBuilder<TextInputBuilder>().addComponents(days),
      new ActionRowBuilder<TextInputBuilder>().addComponents(autoclose),
    ];

    // Only the Add modal asks for target up-front; editing uses the Target button.
    if (!tag) {
      const target = new TextInputBuilder()
        .setCustomId("target")
        .setLabel("Reminder target (support or customer)")
        .setStyle(TextInputStyle.Short)
        .setRequired(false);
      rows.push(new ActionRowBuilder<TextInputBuilder>().addComponents(target));
    }

    modal.addComponents(...rows);
    return modal;
  }

  // Per-tag reminder/close overrides: a separate modal because buildTagModal
  // is at Discord's 5-input ceiling. Blank input = clear back to the default.
  private async handleConfigModal(interaction: ModalSubmitInteraction): Promise<void> {
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
      return;
    }

    if (MOVED_TO_INTERCOM.some((prefix) => interaction.customId.startsWith(prefix))) {
      await interaction.reply({
        embeds: [makeEmbed("This setting moved to **/intercom**. Run /intercom and open the matching hub.", COLORS.neutral)],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_signin_provider_modal") {
      const issuer = interaction.fields.getTextInputValue("issuer").trim();
      const clientId = interaction.fields.getTextInputValue("client_id").trim();
      const secret = interaction.fields.getTextInputValue("client_secret").trim();
      const clears = (v: string) => /^(off|none|disable|-)$/i.test(v);
      const problems: string[] = [];
      const update: { authentikIssuer?: string | null; authentikClientId?: string | null; authentikClientSecret?: string | null } = {};
      if (issuer) {
        if (clears(issuer)) update.authentikIssuer = null;
        else {
          let ok = false;
          try {
            ok = new URL(issuer).protocol === "https:";
          } catch {
            ok = false;
          }
          if (ok) update.authentikIssuer = issuer;
          else problems.push("The issuer must be an https:// URL.");
        }
      }
      if (clientId) {
        if (clears(clientId)) update.authentikClientId = null;
        else if (/^[A-Za-z0-9._~-]{8,200}$/.test(clientId)) update.authentikClientId = clientId;
        else problems.push("The client ID may hold letters, digits and . _ ~ - only.");
      }
      if (secret) {
        if (clears(secret)) update.authentikClientSecret = null;
        else if (/^[^\s]{8,500}$/.test(secret)) update.authentikClientSecret = secret;
        else problems.push("The client secret must be 8 to 500 characters without spaces.");
      }
      if (problems.length) {
        await interaction.reply({ embeds: [makeEmbed(problems.join("\n"), COLORS.danger)], flags: 64 });
        return;
      }
      await this.settingsStore.updateAuthentik(update);
      // Deliberately no values in the audit line.
      this.auditConfig(
        interaction,
        `Web sign-in provider updated (issuer ${issuer ? "changed" : "unchanged"}, client ID ${clientId ? "changed" : "unchanged"}, secret ${secret ? (clears(secret) ? "cleared" : "set") : "unchanged"})`
      );
      await interaction.reply({ embeds: [makeEmbed("Sign-in provider saved.", COLORS.success)], flags: 64 });
      return;
    }

    if (interaction.customId === "config_signin_groups_modal") {
      const read = (id: string) => interaction.fields.getTextInputValue(id).trim();
      const next = { support: read("support"), queue: read("queue"), admin: read("admin"), operator: read("operator") };
      if (Object.values(next).some((v) => !v || v.length > 100)) {
        await interaction.reply({ embeds: [makeEmbed("Every group needs a name of up to 100 characters.", COLORS.danger)], flags: 64 });
        return;
      }
      await this.settingsStore.updateAuthentik({
        authentikGroupSupport: next.support,
        authentikGroupQueue: next.queue,
        authentikGroupAdmin: next.admin,
        authentikGroupOperator: next.operator,
      });
      this.auditConfig(interaction, "Web sign-in groups updated");
      await interaction.reply({ embeds: [makeEmbed("Sign-in groups saved. Sessions pick them up within 5 minutes.", COLORS.success)], flags: 64 });
      return;
    }

    if (interaction.customId === "config_repo_modal") {
      const repo = interaction.fields.getTextInputValue("repo").trim();
      await this.settingsStore.updateGeneral({ githubRepo: repo || null });
      this.auditConfig(interaction, repo ? `GitHub repo → \`${repo}\`` : "GitHub repo → cleared");
      await interaction.reply({
        embeds: [makeEmbed(repo ? `GitHub repo set to \`${repo}\`.` : "GitHub repo cleared.", COLORS.success)],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_sentryfeedback_creds_modal") {
      const tokenInput = interaction.fields.getTextInputValue("read_token").trim();
      const secretInput = interaction.fields.getTextInputValue("webhook_secret").trim();
      // Secrets are never pre-filled (no-echo), so a blank field means "keep
      // current"; clearing is explicit via off/none/disable/-.
      const clears = (v: string) => /^(off|none|disable|-)$/i.test(v);
      const update: { sentryReadToken?: string | null; sentryWebhookSecret?: string | null } = {};
      if (tokenInput) update.sentryReadToken = clears(tokenInput) ? null : tokenInput;
      if (secretInput) update.sentryWebhookSecret = clears(secretInput) ? null : secretInput;
      await this.settingsStore.updateSentryFeedback(update);
      // Deliberately no secret values in the audit line.
      this.auditConfig(
        interaction,
        `Sentry feedback credentials updated (read token ${
          tokenInput ? (clears(tokenInput) ? "cleared" : "set") : "unchanged"
        }, webhook secret ${secretInput ? (clears(secretInput) ? "cleared" : "set") : "unchanged"})`
      );
      await interaction.reply({
        embeds: [
          makeEmbed(
            this.settingsStore.sentryWebhookSecret()
              ? "Sentry feedback credentials saved. Point the internal integration's webhook at `POST <public-url>/sentry/webhook`."
              : "Sentry feedback credentials saved. No webhook secret set; the webhook endpoint rejects everything and the 1-min poll carries imports alone.",
            COLORS.success
          ),
        ],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_resend_key_modal") {
      const keyInput = interaction.fields.getTextInputValue("api_key").trim();
      const clears = /^(off|none|disable|-)$/i.test(keyInput);
      if (keyInput && !clears && !/^re_\S{8,}$/.test(keyInput)) {
        // Deliberately does not repeat what was typed: it may be a real key.
        await interaction.reply({ embeds: [makeEmbed("That does not look like a Resend key (they start with `re_`).", COLORS.warn)], flags: 64 });
        return;
      }
      if (keyInput) {
        await this.settingsStore.updateResend({ resendApiKey: clears ? null : keyInput });
        this.resendClient?.clearCache();
      }
      // Deliberately no key value in the audit line.
      this.auditConfig(interaction, `Resend API key ${keyInput ? (clears ? "cleared" : "set") : "unchanged"}`);
      await interaction.reply({
        embeds: [
          makeEmbed(
            keyInput
              ? `Resend key ${clears ? "cleared" : "saved"}.${clears ? " `RESEND_API_KEY` from the environment is used again if it is set." : " Use Test Connection to check it is a Full access key before enabling."}`
              : "Nothing changed.",
            COLORS.success
          ),
        ],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_postiz_creds_modal") {
      const baseUrlInput = interaction.fields.getTextInputValue("base_url").trim();
      const keyInput = interaction.fields.getTextInputValue("api_key").trim();
      const clears = (v: string) => /^(off|none|disable|-)$/i.test(v);

      if (baseUrlInput && !clears(baseUrlInput) && !/^https?:\/\//i.test(baseUrlInput)) {
        await interaction.reply({
          embeds: [makeEmbed("Base URL must start with `http://` or `https://`.", COLORS.warn)],
          flags: 64,
        });
        return;
      }

      const update: { postizBaseUrl?: string | null; postizApiKey?: string | null } = {};
      // The base URL is pre-filled, so blank means "clear it", unlike the
      // write-only key below where blank means "keep".
      update.postizBaseUrl = !baseUrlInput || clears(baseUrlInput) ? null : baseUrlInput;
      if (keyInput) update.postizApiKey = clears(keyInput) ? null : keyInput;
      await this.settingsStore.updatePostiz(update);
      this.postizClient?.clearCache();

      // Deliberately no key value in the audit line.
      this.auditConfig(
        interaction,
        `Postiz lookup updated (base URL ${update.postizBaseUrl ?? "cleared"}, API key ${
          keyInput ? (clears(keyInput) ? "cleared" : "set") : "unchanged"
        })`
      );

      const pin = envPin("postizApiKey");
      const note = pin
        ? ` \`${pin}\` is set in the environment and overrides the stored key until it is removed.`
        : "";
      await interaction.reply({
        embeds: [
          makeEmbed(
            `Postiz lookup settings saved.${note} Use Test Connection to check the key before enabling.`,
            COLORS.success
          ),
        ],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_sentryfeedback_scope_modal") {
      const org = interaction.fields.getTextInputValue("org_slug").trim().toLowerCase();
      const projectsInput = interaction.fields.getTextInputValue("projects").trim().toLowerCase();
      const region = interaction.fields.getTextInputValue("region").trim().toLowerCase();
      const slugOk = (v: string) => /^[a-z0-9._-]+$/.test(v);
      const projectList = projectsInput
        ? projectsInput.split(",").map((p) => p.trim()).filter(Boolean)
        : [];
      if ((org && !slugOk(org)) || projectList.some((p) => !slugOk(p))) {
        await interaction.reply({
          embeds: [makeEmbed("Slugs may only contain `a-z 0-9 . _ -` (comma-separate multiple projects).", COLORS.warn)],
          flags: 64,
        });
        return;
      }
      if (region && region !== "us" && region !== "eu") {
        await interaction.reply({ embeds: [makeEmbed("Region must be `us` or `eu`.", COLORS.warn)], flags: 64 });
        return;
      }
      await this.settingsStore.updateSentryFeedback({
        sentryOrgSlug: org || null,
        sentryProjectSlug: projectList.length ? projectList.join(",") : null,
        ...(region ? { sentryReadRegion: region } : {}),
      });
      this.auditConfig(
        interaction,
        `Sentry feedback scope → org ${org || "N/A"}, projects ${projectList.length ? projectList.join(", ") : "all"}, region ${(
          region || this.settingsStore.sentryReadRegion()
        ).toUpperCase()}`
      );
      await interaction.reply({ embeds: [makeEmbed("Sentry feedback scope saved.", COLORS.success)], flags: 64 });
      return;
    }

    if (interaction.customId === "config_sentryfeedback_floor_modal") {
      const raw = interaction.fields.getTextInputValue("floor").trim();
      if (!raw) {
        await interaction.reply({ embeds: [makeEmbed("Import floor unchanged.", COLORS.neutral)], flags: 64 });
        return;
      }
      const parsed = parseImportFloor(raw, new Date());
      if (!parsed) {
        await interaction.reply({
          embeds: [
            makeEmbed(
              "Could not read that. Use a relative age (`3d`, `12h`, `90m`), `now`, or an ISO timestamp (`2026-09-18T00:00Z`).",
              COLORS.warn
            ),
          ],
          flags: 64,
        });
        return;
      }
      const previous = this.settingsStore.sentryFeedbackWatermarkAt();
      await this.settingsStore.updateSentryFeedback({ sentryFeedbackWatermarkAt: parsed });
      const forward = !previous || parsed.getTime() > previous.getTime();
      this.auditConfig(
        interaction,
        `Sentry feedback import floor → ${parsed.toISOString()}${forward ? " (older feedback is skipped for good)" : " (the gap is re-examined; imported feedback dedups)"}`
      );
      await interaction.reply({
        embeds: [
          makeEmbed(
            `Import floor set to <t:${Math.floor(parsed.getTime() / 1000)}:f>. ${
              forward
                ? "Feedback older than that is written off: it will never import."
                : "The next tick re-examines everything newer than that; anything already in the ledger dedups."
            }`,
            COLORS.success
          ),
        ],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_sentry_dsn_modal") {
      // No-echo: blank means keep current, not clear. 'off' disables Sentry.
      const dsnInput = interaction.fields.getTextInputValue("dsn").trim();
      const disableDsn = /^(off|none|disable|-)$/i.test(dsnInput);
      if (dsnInput) await this.settingsStore.updateSentry({ sentryDsn: disableDsn ? null : dsnInput });
      const { result, note } = await this.applySentrySettings();
      // Deliberately no DSN value in the audit line.
      this.auditConfig(interaction, `Sentry DSN ${dsnInput ? (disableDsn ? "cleared" : "set") : "unchanged"}`);
      await interaction.reply({
        embeds: [
          makeEmbed(
            note ??
              (result.status === "disabled" ? "Sentry stays off (no DSN)." : "Sentry settings saved."),
            result.status === "restart-required" ? COLORS.warn : COLORS.success
          ),
        ],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_sentry_options_modal") {
      const environment = interaction.fields.getTextInputValue("environment").trim();
      const tracesRaw = interaction.fields.getTextInputValue("traces_rate").trim();
      const profilesRaw = interaction.fields.getTextInputValue("profiles_rate").trim();
      const traces = Number.parseFloat(tracesRaw);
      const profiles = Number.parseFloat(profilesRaw);
      const validRate = (n: number) => Number.isFinite(n) && n >= 0 && n <= 1;
      if (!environment || !validRate(traces) || !validRate(profiles)) {
        await interaction.reply({
          embeds: [makeEmbed("Invalid values: environment must be non-empty and both rates between 0.0 and 1.0.", COLORS.danger)],
          flags: 64,
        });
        return;
      }
      await this.settingsStore.updateSentry({
        sentryEnvironment: environment,
        sentryTracesSampleRate: traces,
        sentryProfilesSampleRate: profiles,
      });
      const { note } = await this.applySentrySettings();
      this.auditConfig(interaction, `Sentry options → env \`${environment}\`, traces ${traces}, profiles ${profiles}`);
      await interaction.reply({
        embeds: [makeEmbed(note ?? `Sentry options saved: environment \`${environment}\`, traces ${traces}, profiles ${profiles}.`, COLORS.success)],
        flags: 64,
      });
      return;
    }

    if (interaction.customId.startsWith("config_vault_")) {
      await this.handleVaultConfigModal(interaction);
      return;
    }

    if (interaction.customId === "config_temporal_certs_modal") {
      await this.handleTemporalCertsModal(interaction);
      return;
    }

    if (interaction.customId === "config_temporal_conn_modal") {
      const address = interaction.fields.getTextInputValue("address").trim();
      const namespace = interaction.fields.getTextInputValue("namespace").trim();
      const taskQueue = interaction.fields.getTextInputValue("task_queue").trim() || "support-bot";
      const deployment = interaction.fields.getTextInputValue("deployment").trim() || "support-bot";
      const tlsServerName = interaction.fields.getTextInputValue("tls_server_name").trim();
      if (address && !/^[\w.-]+:\d+$/.test(address)) {
        await interaction.reply({
          embeds: [makeEmbed("Address must be `host:port` (e.g. `10.0.0.5:7233`).", COLORS.danger)],
          flags: 64,
        });
        return;
      }
      await interaction.deferReply({ flags: 64 });
      await this.settingsStore.updateTemporal({
        temporalAddress: address || null,
        temporalNamespace: namespace || null,
        temporalTaskQueue: taskQueue,
        temporalDeploymentName: deployment,
        temporalTlsServerName: tlsServerName || null,
      });
      await this.temporalOps?.service.reconfigure();
      this.auditConfig(interaction, `Temporal connection → \`${address || "N/A"}\` / \`${namespace || "N/A"}\` (queue \`${taskQueue}\`)`);
      await interaction.editReply({
        embeds: [
          makeEmbed(
            [
              `Connection saved: address \`${address || "N/A"}\`, namespace \`${namespace || "N/A"}\`, task queue \`${taskQueue}\`, deployment \`${deployment}\`${tlsServerName ? `, TLS server name \`${tlsServerName}\`` : ""}.`,
              this.settingsStore.temporalEnabled() && this.temporalOps?.workerManager.running()
                ? "⚠️ The running worker keeps its old connection. Toggle Temporal off/on to apply the change."
                : "",
              this.envPinFootnote([
                "temporalAddress",
                "temporalNamespace",
                "temporalTaskQueue",
                "temporalDeploymentName",
                "temporalTlsServerName",
              ]).trim(),
            ]
              .filter(Boolean)
              .join("\n"),
            COLORS.success
          ),
        ],
      });
      return;
    }

    if (interaction.customId === "config_analytics_influx_modal") {
      const url = interaction.fields.getTextInputValue("url").trim();
      const org = interaction.fields.getTextInputValue("org").trim();
      const bucket = interaction.fields.getTextInputValue("bucket").trim();
      const token = interaction.fields.getTextInputValue("token").trim();
      if (url && !/^https?:\/\//.test(url)) {
        await interaction.reply({
          embeds: [makeEmbed("The URL must start with `http://` or `https://`.", COLORS.danger)],
          flags: 64,
        });
        return;
      }
      await this.settingsStore.updateAnalytics({
        influxUrl: url || null,
        influxOrg: org || null,
        influxBucket: bucket || null,
        // Blank token = leave the stored (encrypted) one unchanged.
        ...(token ? { influxToken: token } : {}),
      });
      await reconfigureInflux(this.settingsStore.influxConfig());
      // Deliberately no token value in the audit line.
      this.auditConfig(
        interaction,
        `Influx connection updated (url ${url || "N/A"}, org ${org || "N/A"}, bucket ${bucket || "N/A"}${token ? ", token set" : ""})`
      );
      await interaction.reply({
        embeds: [
          makeEmbed(
            influxActive()
              ? "InfluxDB connection saved: exporter is **live**. Use *Send test point* to verify end-to-end."
              : "InfluxDB connection saved: exporter still inactive (need url + org + bucket + token, and the Influx toggle on).",
            influxActive() ? COLORS.success : COLORS.warn
          ),
        ],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_intercom_secrets_modal") {
      const accessTokenInput = interaction.fields.getTextInputValue("access_token").trim();
      const clientSecretInput = interaction.fields.getTextInputValue("client_secret").trim();

      // Secrets are never pre-filled (no-echo), so a blank field means "keep
      // current", not "clear". The client secret is disabled explicitly by
      // typing off/none/disable/-.
      const disableSecret = /^(off|none|disable|-)$/i.test(clientSecretInput);
      const update: { intercomAccessToken?: string; intercomClientSecret?: string | null } = {};
      if (accessTokenInput) update.intercomAccessToken = accessTokenInput;
      if (clientSecretInput) update.intercomClientSecret = disableSecret ? null : clientSecretInput;
      await this.settingsStore.updateIntercom(update);
      const clientSecret = this.settingsStore.intercomClientSecret();
      // Deliberately no secret values in the audit line.
      this.auditConfig(
        interaction,
        `Intercom secrets updated (access token ${accessTokenInput ? "set" : "unchanged"}, client secret ${
          clientSecretInput ? (disableSecret ? "disabled" : "set") : "unchanged"
        })`
      );
      await interaction.reply({
        embeds: [
          makeEmbed(
            [
              "Intercom secrets saved: probing the workspace…",
              clientSecret
                ? `Point the app's webhook at \`POST <public-url>/intercom/webhook\` and subscribe at least: ${INTERCOM_WEBHOOK_TOPICS.join(", ")}. Extra subscriptions are ignored at the door.`
                : "No client secret set; the inbound webhook endpoint stays disabled (needed for bi mode and the push-mode agent warning).",
            ].join("\n"),
            COLORS.success
          ),
        ],
        flags: 64,
      });

      // Post-save probe: verify the token, seed the fallback admin from the
      // token's owner, sanity-check the region, and auto-detect Operator/Fin.
      void (async () => {
        const notes: string[] = [];
        try {
          const me = await this.intercomClient.getMe();
          if (!this.settingsStore.intercomAdminId()) {
            await this.settingsStore.updateIntercom({ intercomAdminId: me.id });
            notes.push(`Fallback admin seeded from the token owner: **${me.name ?? me.id}**.`);
          }
          const region = this.settingsStore.intercomRegion();
          if (me.region && me.region.toLowerCase() !== region) {
            notes.push(`⚠️ Workspace region is **${me.region.toUpperCase()}** but the bridge is set to **${region.toUpperCase()}**. Fix it via the Region button.`);
          }
        } catch (e) {
          notes.push(`⚠️ Token check failed: ${e instanceof Error ? e.message : e}`);
        }
        try {
          const admins = await this.intercomClient.listAdmins();
          const operator = admins.find((a) => /^(operator|fin)(\s|$)/i.test(a.name ?? ""));
          if (operator) {
            await this.settingsStore.updateIntercom({ intercomOperatorAdminId: operator.id });
            notes.push(`Operator/Fin detected: **${operator.name}** (\`${operator.id}\`). The bridge authors as it (no seat needed).`);
          } else {
            notes.push("Operator/Fin bot not found in the admin list; the bridge authors as the fallback admin.");
          }
        } catch {
          // Token check above already reported the failure.
        }
        if (notes.length > 0) {
          await interaction.followUp({ embeds: [makeEmbed(notes.join("\n"), COLORS.neutral)], flags: 64 }).catch(() => {});
        }
      })();
      return;
    }

    if (interaction.customId === "config_limits_modal") {
      const maxRaw = interaction.fields.getTextInputValue("max_open").trim();
      const cooldownRaw = interaction.fields.getTextInputValue("cooldown").trim();
      const max = /^\d+$/.test(maxRaw) ? Number(maxRaw) : NaN;
      const cooldown = /^\d+$/.test(cooldownRaw) ? Number(cooldownRaw) : NaN;
      if (!Number.isInteger(max) || max < 0 || max > 100 || !Number.isInteger(cooldown) || cooldown < 0 || cooldown > 1440) {
        await interaction.reply({
          embeds: [makeEmbed("Enter a valid max (0-100) and cooldown in minutes (0-1440). 0 disables a limit.", COLORS.danger)],
          flags: 64,
        });
        return;
      }
      await this.settingsStore.updateGeneral({ maxOpenTicketsPerUser: max, ticketCooldownMinutes: cooldown });
      this.auditConfig(interaction, `Ticket limits → max ${max || "∞"} open, ${cooldown || "no"} min cooldown`);
      await interaction.reply({
        embeds: [
          makeEmbed(
            `Ticket limits updated: ${max > 0 ? `max ${max} open ticket(s) per user` : "no open-ticket cap"}, ${cooldown > 0 ? `${cooldown}m cooldown between tickets` : "no cooldown"}.`,
            COLORS.success
          ),
        ],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_billing_limits_modal") {
      const amountRaw = interaction.fields.getTextInputValue("amount").trim();
      const currencyRaw = interaction.fields.getTextInputValue("currency").trim().toLowerCase();
      const velocityRaw = interaction.fields.getTextInputValue("velocity").trim();
      const velocityUserRaw = interaction.fields.getTextInputValue("velocity_user").trim();
      const memberAgeRaw = interaction.fields.getTextInputValue("member_age").trim();

      // Whole currency units, stored in minor units (cents).
      const amountNum = amountRaw ? Number(amountRaw) : null;
      if (amountRaw && (!Number.isFinite(amountNum!) || amountNum! <= 0)) {
        await interaction.reply({ embeds: [makeEmbed("Max refund must be a positive number (or blank to disable).", COLORS.danger)], flags: 64 });
        return;
      }
      if (currencyRaw && !/^[a-z]{3}$/.test(currencyRaw)) {
        await interaction.reply({ embeds: [makeEmbed("Currency must be a 3-letter code like `usd` or `eur`.", COLORS.danger)], flags: 64 });
        return;
      }
      const velocityNum = velocityRaw ? Number(velocityRaw) : null;
      if (velocityRaw && (!Number.isInteger(velocityNum!) || velocityNum! < 1)) {
        await interaction.reply({ embeds: [makeEmbed("Max refunds per 24h must be a positive whole number (or blank to disable).", COLORS.danger)], flags: 64 });
        return;
      }
      const velocityUserNum = velocityUserRaw ? Number(velocityUserRaw) : null;
      if (velocityUserRaw && (!Number.isInteger(velocityUserNum!) || velocityUserNum! < 1)) {
        await interaction.reply({ embeds: [makeEmbed("Max refunds per 24h per user must be a positive whole number (or blank to disable).", COLORS.danger)], flags: 64 });
        return;
      }
      const memberAgeNum = memberAgeRaw ? Number(memberAgeRaw) : null;
      if (memberAgeRaw && (!Number.isInteger(memberAgeNum!) || memberAgeNum! < 1 || memberAgeNum! > 3650)) {
        await interaction.reply({ embeds: [makeEmbed("Min membership age must be 1-3650 days (or blank to disable).", COLORS.danger)], flags: 64 });
        return;
      }

      await this.settingsStore.updateBilling({
        refundMaxAmount: amountNum != null ? Math.round(amountNum * 100) : null,
        ...(currencyRaw ? { refundMaxAmountCurrency: currencyRaw } : {}),
        refundMaxPer24h: velocityNum,
        refundMaxPer24hPerUser: velocityUserNum,
        refundMinMemberAgeDays: memberAgeNum,
      });
      this.auditConfig(interaction, "Refund guardrails updated");
      await interaction.reply({ embeds: [makeEmbed("Refund guardrails updated.", COLORS.success)], flags: 64 });
      return;
    }

    if (interaction.customId === "config_billing_eligibility_modal") {
      const ageRaw = interaction.fields.getTextInputValue("charge_age").trim();
      const ageNum = ageRaw ? Number(ageRaw) : null;
      if (ageRaw && (!Number.isInteger(ageNum!) || ageNum! < 1 || ageNum! > 365)) {
        await interaction.reply({ embeds: [makeEmbed("Max charge age must be 1-365 days (or blank to disable).", COLORS.danger)], flags: 64 });
        return;
      }
      await this.settingsStore.updateBilling({ refundMaxChargeAgeDays: ageNum });
      this.auditConfig(
        interaction,
        `Refund eligibility updated → max charge age ${ageNum != null ? `${ageNum}d` : "off"}`
      );
      await interaction.reply({ embeds: [makeEmbed("Refund eligibility updated.", COLORS.success)], flags: 64 });
      return;
    }

    if (interaction.customId === "config_disputes_limits_modal") {
      const daysRaw = interaction.fields.getTextInputValue("reminder_days").trim();
      const urgentRaw = interaction.fields.getTextInputValue("urgent_hours").trim();
      const warnRaw = interaction.fields.getTextInputValue("warn_pct").trim();
      const criticalRaw = interaction.fields.getTextInputValue("critical_pct").trim();

      const days = Number(daysRaw);
      if (!Number.isInteger(days) || days < 1 || days > 30) {
        await interaction.reply({ embeds: [makeEmbed("Reminder lead must be a whole number of days between 1 and 30.", COLORS.danger)], flags: 64 });
        return;
      }
      const urgentHours = Number(urgentRaw);
      if (!Number.isInteger(urgentHours) || urgentHours < 1 || urgentHours > 168) {
        await interaction.reply({ embeds: [makeEmbed("The urgent window must be a whole number of hours between 1 and 168.", COLORS.danger)], flags: 64 });
        return;
      }
      const warn = Number(warnRaw);
      const critical = Number(criticalRaw);
      if (!Number.isFinite(warn) || warn <= 0 || !Number.isFinite(critical) || critical <= 0) {
        await interaction.reply({ embeds: [makeEmbed("Thresholds must be positive percentages, e.g. `0.5` and `0.9`.", COLORS.danger)], flags: 64 });
        return;
      }
      if (warn >= critical) {
        await interaction.reply({ embeds: [makeEmbed("The warn threshold must be LOWER than the critical threshold.", COLORS.danger)], flags: 64 });
        return;
      }

      await this.settingsStore.updateDisputes({
        disputeReminderDays: days,
        disputeUrgentHours: urgentHours,
        disputeRatioWarnPct: warn,
        disputeRatioCriticalPct: critical,
      });
      this.auditConfig(
        interaction,
        `Dispute thresholds updated → remind ${days}d, urgent <${urgentHours}h, warn ${warn}%, critical ${critical}%`
      );
      await interaction.reply({ embeds: [makeEmbed("Dispute thresholds updated.", COLORS.success)], flags: 64 });
      return;
    }

    if (interaction.customId === "config_stripe_webhook_url_modal") {
      const raw = interaction.fields.getTextInputValue("url").trim();
      let origin: string | null = null;
      if (raw) {
        try {
          origin = new URL(raw).origin;
        } catch {
          await interaction.reply({
            embeds: [makeEmbed("Enter a valid URL like `https://bot.example.com`, or leave blank.", COLORS.danger)],
            flags: 64,
          });
          return;
        }
      }
      await interaction.deferReply({ flags: 64 });
      await this.settingsStore.updateStripeWebhook({ publicBaseUrl: origin });
      this.auditConfig(interaction, `Stripe webhook public URL → ${origin ?? "callback-url fallback"}`);
      if (this.settingsStore.stripeWebhookEnabled()) {
        await this.stripeWebhook.ensureEndpoint().catch(() => {});
      }
      await interaction.editReply({
        embeds: [
          makeEmbed(`Public URL ${origin ? `set to \`${origin}\`` : "cleared (using callback URL)"}.`, COLORS.success),
        ],
      });
      return;
    }

    if (interaction.customId.startsWith("config_tier_rename_modal:")) {
      const tierId = interaction.customId.split(":")[1];
      const tier = this.tierStore.byId(tierId);
      if (!tier) {
        await interaction.reply({ embeds: [makeEmbed("That tier no longer exists.", COLORS.warn)], flags: 64 });
        return;
      }
      const name = interaction.fields.getTextInputValue("name").trim();
      if (!name) {
        await interaction.reply({ embeds: [makeEmbed("Tier name is required.", COLORS.danger)], flags: 64 });
        return;
      }
      await this.tierStore.rename(tier.id, name);
      this.auditConfig(interaction, `Escalation tier renamed → ${tier.name} → ${name}`);
      await interaction.reply({ embeds: [makeEmbed(`Tier renamed to **${name}**.`, COLORS.success)], flags: 64 });
      return;
    }

    if (interaction.customId === "config_ai_model_modal") {
      const model = interaction.fields.getTextInputValue("model").trim();
      if (!model) {
        await interaction.reply({ embeds: [makeEmbed("Model name is required.", COLORS.danger)], flags: 64 });
        return;
      }
      await this.settingsStore.updateGeneral({ aiModel: model });
      this.auditConfig(interaction, `AI model → \`${model}\``);
      await interaction.reply({
        embeds: [makeEmbed(`AI model updated: \`${model}\`. Applies to the next evidence draft.`, COLORS.success)],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_ai_perf_modal") {
      const effortAsk = interaction.fields.getTextInputValue("effort_ask").trim().toLowerCase();
      const budgetAsk = Number(interaction.fields.getTextInputValue("budget_ask").trim());
      const validEfforts = ["low", "medium", "high", "max"];
      if (!validEfforts.includes(effortAsk)) {
        await interaction.reply({
          embeds: [makeEmbed("Effort must be one of: low, medium, high, max.", COLORS.danger)],
          flags: 64,
        });
        return;
      }
      const okBudget = (n: number) => Number.isFinite(n) && n >= 0.05 && n <= 50;
      if (!okBudget(budgetAsk)) {
        await interaction.reply({
          embeds: [makeEmbed("Budget must be a number between 0.05 and 50 (USD per run).", COLORS.danger)],
          flags: 64,
        });
        return;
      }
      await this.settingsStore.updateGeneral({
        aiEffortAsk: effortAsk,
        aiMaxBudgetUsdAsk: budgetAsk,
      });
      this.auditConfig(interaction, `AI speed limits → effort ${effortAsk}, ≤ $${budgetAsk}/run`);
      await interaction.reply({
        embeds: [
          makeEmbed(`AI speed limits updated: effort \`${effortAsk}\`, ≤ $${budgetAsk}/run. Applies to the next evidence draft.`, COLORS.success),
        ],
        flags: 64,
      });
      return;
    }

    if (interaction.customId === "config_kb_interval_modal") {
      const hoursRaw = interaction.fields.getTextInputValue("hours").trim();
      const hours = /^\d+$/.test(hoursRaw) ? Number(hoursRaw) : NaN;
      if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
        await interaction.reply({ embeds: [makeEmbed("Enter a valid number of hours (1-168).", COLORS.danger)], flags: 64 });
        return;
      }
      await this.settingsStore.updateKnowledge({ kbRefreshIntervalHours: hours });
      this.auditConfig(interaction, `KB refresh interval → ${hours}h`);
      await interaction.reply({
        embeds: [makeEmbed(`Knowledge base will refresh every ${hours}h.`, COLORS.success)],
        flags: 64,
      });
      return;
    }

    const emoji = interaction.fields.getTextInputValue("emoji").trim();
    const label = interaction.fields.getTextInputValue("label").trim();
    const daysRaw = interaction.fields.getTextInputValue("days").trim();
    const autoRaw = interaction.fields.getTextInputValue("autoclose").trim();
    let targetRaw = "";
    try {
      targetRaw = interaction.fields.getTextInputValue("target").trim().toLowerCase();
    } catch {
      // edit modal has no target field
    }

    if (!isUnicodeEmoji(emoji)) {
      await interaction.reply({ embeds: [makeEmbed("Emoji must be a single standard (unicode) emoji.", COLORS.danger)], flags: 64 });
      return;
    }
    if (!label) {
      await interaction.reply({ embeds: [makeEmbed("Label is required.", COLORS.danger)], flags: 64 });
      return;
    }

    const daysNum = daysRaw ? parseInt(daysRaw, 10) : NaN;
    const autoNum = autoRaw ? parseInt(autoRaw, 10) : NaN;
    const reminderDays = Number.isFinite(daysNum) && daysNum > 0 ? daysNum : undefined;
    const autoCloseAfter = Number.isFinite(autoNum) && autoNum > 0 ? autoNum : null;
    const reminderTarget: ReminderTarget | undefined =
      targetRaw === "customer" ? "CUSTOMER" : targetRaw === "support" ? "SUPPORT" : undefined;

    try {
      if (interaction.customId === "config_tag_add_modal") {
        await this.settingsStore.addTag({
          emoji,
          label,
          reminderEnabled: reminderDays != null,
          reminderDays: reminderDays ?? 3,
          reminderTarget,
          autoCloseAfter,
        });
        this.auditConfig(interaction, `Status tag added → ${emoji} ${label}`);
        await interaction.reply({ embeds: [makeEmbed(`Added ${emoji} ${label}.`, COLORS.success)], flags: 64 });
      } else if (interaction.customId.startsWith("config_tag_edit_modal:")) {
        const tagId = interaction.customId.split(":")[1];
        await this.settingsStore.editTag(tagId, {
          emoji,
          label,
          ...(reminderDays != null ? { reminderDays } : {}),
          autoCloseAfter,
        });
        this.auditConfig(interaction, `Status tag edited → ${emoji} ${label}`);
        await interaction.reply({ embeds: [makeEmbed(`Updated ${emoji} ${label}.`, COLORS.success)], flags: 64 });
      }
    } catch (error) {
      await interaction.reply({ embeds: [makeEmbed((error as Error).message || "Failed to save the tag.", COLORS.danger)], flags: 64 });
    }
  }

  private async handleTagDelete(interaction: ButtonInteraction, tagId: string): Promise<void> {
    await interaction.deferUpdate();
    try {
      const tag = this.settingsStore.tagById(tagId);
      // Tickets on the deleted tag are reassigned to the initial tag inside
      // removeTag; titles no longer encode tags, so no renames.
      await this.settingsStore.removeTag(tagId);
      if (tag) this.auditConfig(interaction, `Status tag deleted → ${tag.emoji} ${tag.label}`);
      await interaction.editReply(this.buildTagsPanel());
    } catch (error) {
      await interaction.followUp({ embeds: [makeEmbed((error as Error).message || "Failed to delete the tag.", COLORS.danger)], flags: 64 });
    }
  }

  private async handleConfigTagPick(interaction: StringSelectMenuInteraction): Promise<void> {
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
      return;
    }
    const tag = this.settingsStore.tagById(interaction.values[0]);
    if (!tag) {
      await interaction.update(this.buildTagsPanel());
      return;
    }
    await interaction.update(this.buildTagEditPanel(tag));
  }

  private async handleConfigTierPick(interaction: StringSelectMenuInteraction): Promise<void> {
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
      return;
    }
    const tier = this.tierStore.byId(interaction.values[0]);
    if (!tier) {
      await interaction.update(this.buildEscalationPanel());
      return;
    }
    await interaction.update(this.buildTierEditPanel(tier));
  }

  private async handleRoleSelect(interaction: RoleSelectMenuInteraction): Promise<void> {
    if (
      interaction.customId !== "config_tier_add_role" &&
      interaction.customId !== "config_disputes_urgent_role" &&
      interaction.customId !== "config_ticketblock_roles"
    )
      return;
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
      return;
    }
    if (interaction.customId === "config_ticketblock_roles") {
      const result = validateBlockRoleSelection(interaction.values, {
        guildId: interaction.guildId,
        staffRoleIds: this.tierStore.staffRoleIds(this.settingsStore.supportRoleId()),
      });
      if (!result.ok) {
        // Re-render first so the menu drops the refused pick, then say why.
        await interaction.update(this.buildTicketBlockPanel());
        await interaction.followUp({ embeds: [makeEmbed(result.error, COLORS.danger)], flags: 64 });
        return;
      }
      await this.settingsStore.updateTicketBlockRoleIds(result.roleIds);
      this.auditConfig(
        interaction,
        `Ticket block roles → ${result.roleIds.length ? result.roleIds.map((id) => `<@&${id}>`).join(", ") : "none"}`
      );
      await interaction.update(this.buildTicketBlockPanel());
      return;
    }
    const roleId = interaction.values[0];
    if (interaction.customId === "config_disputes_urgent_role") {
      await this.settingsStore.updateDisputes({ disputeUrgentRoleId: roleId });
      this.auditConfig(interaction, `Urgent dispute role → <@&${roleId}>`);
      await interaction.update(this.buildDisputesConfigPanel());
      return;
    }
    const role = await interaction.guild?.roles.fetch(roleId).catch(() => null);
    // The tier name defaults to the Discord role name; rename it afterwards if needed.
    const tier = await this.tierStore.add(role?.name ?? "Tier", roleId);
    this.auditConfig(interaction, `Escalation tier added → ${tier.name} (<@&${roleId}>)`);
    await interaction.update(this.buildEscalationPanel());
  }

  private async handleChannelSelect(interaction: ChannelSelectMenuInteraction): Promise<void> {
    if (
      interaction.customId !== "config_set_channel" &&
      interaction.customId !== "config_set_billingauditchannel" &&
      interaction.customId !== "config_set_auditlogchannel"
    )
      return;
    if (!this.isAdmin(interaction)) {
      await interaction.reply({ embeds: [makeEmbed("Administrator permission required.", COLORS.danger)], flags: 64 });
      return;
    }
    if (interaction.customId === "config_set_billingauditchannel") {
      await this.settingsStore.updateBilling({ billingAuditChannelId: interaction.values[0] });
      this.auditConfig(interaction, `Billing audit channel → <#${interaction.values[0]}>`);
      await interaction.update(this.buildBillingPanel());
      return;
    }
    if (interaction.customId === "config_set_auditlogchannel") {
      await this.settingsStore.updateGeneral({ auditLogChannelId: interaction.values[0] });
      // Naturally the first entry in the newly configured channel.
      this.auditConfig(interaction, `Audit log channel → <#${interaction.values[0]}>`);
      await interaction.update(this.buildAuditPanel());
      return;
    }
    await this.settingsStore.updateGeneral({ threadsChannelId: interaction.values[0] });
    this.auditConfig(interaction, `Threads channel → <#${interaction.values[0]}>`);
    await interaction.update(this.buildGeneralPanel());
  }

  private async handleBackfill(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferReply({ flags: 64 });

    if (this.settingsStore.backfillDone()) {
      await interaction.editReply({ embeds: [makeEmbed("Backfill has already been completed.", COLORS.neutral)] });
      return;
    }

    const channel = await this.getThreadsChannel();
    const initial = this.settingsStore.initialTag();
    if (!channel || !initial) {
      await interaction.editReply({ embeds: [makeEmbed("Set the threads channel and at least one initial tag first.", COLORS.warn)] });
      return;
    }

    try {
      const threads = new Map<string, ThreadChannel>();
      const active = await channel.threads.fetchActive();
      active.threads.forEach((t) => threads.set(t.id, t as ThreadChannel));
      const archived = await channel.threads.fetchArchived({ type: "private", fetchAll: true }).catch(() => null);
      archived?.threads.forEach((t) => threads.set(t.id, t as ThreadChannel));

      let created = 0;
      for (const thread of threads.values()) {
        if (thread.ownerId !== this.client.user?.id) continue;
        if (await this.ticketStore.existsForThread(thread.id)) continue;

        const leadingEmoji = thread.name.split(" ")[0];
        const tag = this.settingsStore.tagByEmoji(leadingEmoji) ?? initial;
        const customer = await this.deriveCustomerId(thread);

        await this.ticketStore.create({
          threadId: thread.id,
          channelId: thread.parentId ?? thread.id,
          customerId: customer.id,
          customerDisplayName: customer.displayName,
          statusTagId: tag.id,
        });
        if (thread.archived || thread.locked || tag.closesThread) {
          await this.ticketStore.close(thread.id);
        }
        created++;
      }

      await this.settingsStore.markBackfillDone();
      await interaction.editReply({ embeds: [makeEmbed(`Backfill complete. Tracked ${created} existing ticket(s).`, COLORS.success)] });
    } catch (error) {
      log.child("discord:backfill").error("ticket backfill failed", error);
      await interaction.editReply({ embeds: [makeEmbed("Backfill failed; you can try again from /config.", COLORS.danger)] });
    }
  }

  // Intercom backfill: enqueue a full historical replay (ALL tickets, open and
  // closed) into the outbox. Idempotent: tickets that already have a link or a
  // pending ensure are skipped, so re-runs and crash-recovery are safe.
  // Enqueueing is DB-only and fast; the actual pushing happens in the outbox
  // drainer at its own pace. Runs after the mode switch none→push/bi and from
  // the panel's "Backfill tickets" button.
  // Preflight for enabling push/bi. Hard = the bridge cannot work (block);
  // soft = it works but a sync surface is dark (warn + confirm).
  // Applies a preflighted mode change + the transition side effects:
  // push→bi corrective notes, none→bi inbound gap heal.
  // none→bi gap heal: agent replies posted in Intercom during the off window
  // were dropped by the webhook handler (and Intercom does not redeliver).
  // Re-fetch parts newer than the off-window start for open bridged tickets and
  // feed them through the normal relay path; the part-id ledger makes anything
  // already relayed a no-op.
  // Reset/wipe: queued Intercom events live in workflow state and survive
  // IntercomStore.resetAll(), so they must be cleared by signal. Two phases:
  // collect BEFORE resetAll (it deletes the "b" backfill markers), signal
  // AFTER resetAll (a signal-with-started workflow's state load must see the
  // post-reset DB, or it re-latches hasIntercomLink from a stale link row).
  // Targets: linked threads + backfill-enqueued threads (deepest queues, often
  // link-less) + open tickets (live outboxes); closed unlinked tickets can't
  // hold meaningful queues.
  // "Heal Message Gaps": outage repair over OPEN tickets only (closed ones
  // are Backfill's job). Bridged → healMessageGaps re-enqueues human messages
  // missing from the delivered ledger, THEN the ticket's full Intercom part
  // history is re-fed through the inbound relay path (repairs agent replies
  // whose webhook relay was dropped, e.g. reply-and-assign shipping the body
  // on an `assignment` part). Unbridged mirrorable → backfillTicket (creates
  // the link + transcript: this is what un-wedges tickets whose creation
  // ensure was short-circuited by the old billing-wide gate). Idempotent end
  // to end: ledgers dedup messages, part-id claims dedup inbound relays,
  // claimBackfill dedups transcripts, so re-running after a partial failure
  // is safe.
  // Remote wipe: hard-deletes bridge-created tickets and conversations, and
  // ARCHIVES contacts (Intercom's DELETE /contacts is a permanent delete that
  // locks the external_id for a 7-day grace; that would block the next
  // backfill; archiving stays reusable, unarchived on re-backfill). Clears the
  // local bridge state too.
  // Local state goes FIRST so the outbox drainer can't race the wipe (an
  // in-flight event would otherwise 404-self-heal and recreate objects).
  // Failures are collected and reported, never fatal: leftovers can be
  // removed by hand in Intercom.
  // Full history of a thread, oldest first (paged; works on archived threads).
  private async fetchAllThreadMessages(thread: ThreadChannel): Promise<BridgeSourceMessage[]> {
    const collected: BridgeSourceMessage[] = [];
    let before: string | undefined;
    for (;;) {
      const batch = await thread.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
      if (!batch || batch.size === 0) break;
      for (const message of batch.values()) {
        collected.push(this.toBridgeMessage(message, message.member));
      }
      before = batch.last()?.id;
      if (batch.size < 100) break;
    }
    return collected.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  // Re-runnable reconciliation: walk every tracked ticket and repair its DB status/type/closed
  // state to match the live Discord thread. DB-only: never renames threads, posts audit lines,
  // or pings customers (so it's safe to run over old/migrated tickets whose categoryId defaulted
  // to null → "Other"). Idempotent: a second run over an unchanged guild writes ~nothing.
  private async handleReVerify(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferReply({ flags: 64 });

    const channel = await this.getThreadsChannel();
    if (!channel) {
      await interaction.editReply({
        embeds: [makeEmbed("Set the threads channel first (/config → General Settings).", COLORS.warn)],
      });
      return;
    }

    try {
      // Bulk-fetch threads once (same approach as backfill) so most tickets resolve with no
      // per-ticket REST call.
      const threadsById = new Map<string, ThreadChannel>();
      const active = await channel.threads.fetchActive();
      active.threads.forEach((t) => threadsById.set(t.id, t as ThreadChannel));
      const archived = await channel.threads.fetchArchived({ type: "private", fetchAll: true }).catch(() => null);
      archived?.threads.forEach((t) => threadsById.set(t.id, t as ThreadChannel));

      const tickets = await this.ticketStore.getAllWithTag();

      let checked = 0;
      let fixedStatus = 0;
      let fixedType = 0;
      let fixedClosed = 0;
      let threadsGone = 0;
      let undetermined = 0;

      for (const ticket of tickets) {
        checked++;

        // Prefer the bulk sets; fall back to a direct fetch for threads that weren't paginated
        // (individually archived, or living in another channel).
        let thread = threadsById.get(ticket.threadId) ?? null;
        if (!thread) {
          const fetched = await this.client.channels.fetch(ticket.threadId).catch(() => null);
          thread = fetched?.isThread() ? (fetched as ThreadChannel) : null;
        }

        // Thread gone entirely → reconcile it closed. Never stamp now() (that would spike the
        // report's "closed since" window); createdAt is a safe past timestamp.
        if (!thread) {
          threadsGone++;
          if (!ticket.closed) {
            await this.ticketStore
              .reconcile(ticket.threadId, { closed: true, closedAt: ticket.createdAt })
              .catch((e) =>
                log.child("discord:reverify").error("reconcile failed", e, { "ticket.thread_id": ticket.threadId })
              );
            fixedClosed++;
          }
          continue;
        }

        const derivedTag = this.deriveStatusTag(thread.name);
        const derivedCategoryId = this.deriveCategoryId(thread.name);
        const changes: ReconcileChanges = {};
        let isUndetermined = false;

        // Status from the leading emoji.
        if (!derivedTag) {
          isUndetermined = true;
        } else if (derivedTag.id !== ticket.statusTagId) {
          changes.statusTagId = derivedTag.id;
          fixedStatus++;
        }

        // Type from the trailing label.
        if (derivedCategoryId === undefined) {
          isUndetermined = true;
        } else if (derivedCategoryId !== ticket.categoryId) {
          changes.categoryId = derivedCategoryId;
          fixedType++;
        }

        // Closed state: use the derived tag if known, else the ticket's current tag so a stale
        // closed flag can still be repaired on an unknown-emoji thread.
        const effectiveTag = derivedTag ?? ticket.statusTag;
        const desiredClosed = thread.archived || thread.locked || (effectiveTag?.closesThread ?? false);
        if (desiredClosed !== ticket.closed) {
          changes.closed = desiredClosed;
          // false→true: safe past timestamp; true→false (reopened): clear it.
          changes.closedAt = desiredClosed ? (thread.archivedAt ?? ticket.createdAt) : null;
          fixedClosed++;
        }

        if (isUndetermined) undetermined++;

        await this.ticketStore
          .reconcile(ticket.threadId, changes)
          .catch((e) =>
            log.child("discord:reverify").error("reconcile failed", e, { "ticket.thread_id": ticket.threadId })
          );
      }

      const summary = new EmbedBuilder()
        .setTitle("Re-Verify complete")
        .setColor(COLORS.success)
        .setDescription(
          [
            `Checked **${checked}** ticket(s).`,
            `Fixed status: **${fixedStatus}**`,
            `Fixed type: **${fixedType}**`,
            `Fixed closed-state: **${fixedClosed}**`,
            `Threads gone (marked closed): **${threadsGone}**`,
            `Undetermined (status/type left unchanged): **${undetermined}**`,
          ].join("\n")
        )
        .setFooter({ text: "DB reconciled to match Discord. No threads were modified." });

      await interaction.editReply({ embeds: [summary] });
    } catch (error) {
      log.child("discord:reverify").error("re-verify failed", error);
      await interaction.editReply({
        embeds: [makeEmbed("Re-Verify failed; you can try again from /config.", COLORS.danger)],
      });
    }
  }

  async registerCommands(): Promise<void> {
    const commands = [
      {
        name: "setup",
        description: "Post the support panel in this channel (admin only)",
        default_member_permissions: "8", // ADMINISTRATOR
      },
      {
        name: "config",
        description: "Configure the support bot (admin only)",
        default_member_permissions: "8", // ADMINISTRATOR
      },
      {
        name: "search-tickets",
        description: "Search support tickets by type, status, user, or billing IDs (support/admin only)",
        options: [
          {
            type: 3, // STRING
            name: "type",
            description: "Ticket type",
            required: false,
            choices: this.categoryRegistry.getAll().map((c) => ({ name: c.label, value: c.id })),
          },
          {
            type: 3, // STRING
            name: "status",
            description: "Ticket status",
            required: false,
            autocomplete: true,
          },
          {
            type: 3, // STRING
            name: "state",
            description: "Open or closed tickets",
            required: false,
            choices: [
              { name: "Open", value: "open" },
              { name: "Closed", value: "closed" },
            ],
          },
          {
            type: 6, // USER
            name: "user",
            description: "Discord user who opened the ticket",
            required: false,
          },
          {
            type: 3, // STRING
            name: "postiz_id",
            description: "Postiz user ID, organization ID, or email address",
            required: false,
          },
          {
            type: 3, // STRING
            name: "stripe_id",
            description: "Stripe customer ID",
            required: false,
          },
          {
            type: 3, // STRING
            name: "text",
            description: "Free-text match on the ticket question or customer name",
            required: false,
          },
          {
            type: 3, // STRING
            name: "opened_after",
            description: "Only tickets opened on/after this date (YYYY-MM-DD)",
            required: false,
          },
          {
            type: 3, // STRING
            name: "opened_before",
            description: "Only tickets opened on/before this date (YYYY-MM-DD)",
            required: false,
          },
        ],
      },
      {
        name: "postiz",
        description: "Look up a Postiz account, or its recent errors (admin only)",
        options: [
          {
            type: 1, // SUB_COMMAND
            name: "lookup",
            description: "Find a Postiz account by user ID, organization ID, email or name",
            options: [
              {
                type: 3, // STRING
                name: "query",
                description: "User ID, organization ID, email address or name",
                required: true,
              },
            ],
          },
          {
            type: 1, // SUB_COMMAND
            name: "errors",
            description: "Recent Sentry errors for a Postiz account",
            options: [
              {
                type: 3, // STRING
                name: "query",
                description: "User ID, organization ID, email address or name",
                required: true,
              },
              {
                type: 4, // INTEGER
                name: "days",
                description: "How far back to look (default 7, max 30)",
                required: false,
              },
            ],
          },
        ],
      },
      // Support role + admins, checked at runtime on the command and on every
      // button: no default_member_permissions, or the support role could not
      // see it at all.
      EMAIL_COMMAND,
      TICKET_COMMAND,
      SUPPORT_COMMAND,
      {
        name: "charge",
        description: "Approve or deny a blocked self-service refund (support/admin only)",
        options: [
          {
            type: 1, // SUB_COMMAND
            name: "approve",
            description: "Approve the blocked refund in this ticket and execute it",
          },
          {
            type: 1, // SUB_COMMAND
            name: "deny",
            description: "Deny the blocked refund in this ticket",
            options: [
              {
                type: 3, // STRING
                name: "reason",
                description: "Reason shown to the customer",
                required: false,
                max_length: 500,
              },
            ],
          },
        ],
      },
      {
        name: "billing",
        description: "Stripe billing admin panel (admin only)",
        default_member_permissions: "8", // ADMINISTRATOR
      },
      {
        name: "intercom",
        description: "Intercom bridge, SLA and automation admin panel (admin only)",
        default_member_permissions: "8", // ADMINISTRATOR
      },
      {
        name: "debug-attribute",
        description: "Set a conversation custom attribute in Intercom (admin only)",
        default_member_permissions: "8", // ADMINISTRATOR
        options: [
          {
            type: 3, // STRING
            name: "name",
            description: "Attribute name (must exist in Intercom → Settings → Data → Conversations)",
            required: true,
            autocomplete: true,
            max_length: 100,
          },
          {
            type: 3, // STRING
            name: "value",
            description: "Value to write, typed to match the attribute; \"null\" clears it",
            required: true,
            max_length: 500,
          },
          {
            type: 3, // STRING
            name: "conversation_id",
            description: "Intercom conversation to write to (default: the one bridged to this thread)",
            required: false,
            max_length: 64,
          },
        ],
      },
    ];

    // Bulk overwrite with retry, NON-FATAL on exhaustion: Discord's API
    // intermittently 500s this PUT, and the commands from the last successful
    // registration stay live regardless; a transient Discord failure must
    // not take the whole bot down with it.
    const delays = [0, 2_000, 10_000];
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt] > 0) await new Promise((r) => setTimeout(r, delays[attempt]));
      try {
        await this.rest.put(Routes.applicationCommands(this.config.discord.clientId), {
          body: commands,
        });
        this.discordLog.info("slash commands registered", { "commands.count": commands.length });
        return;
      } catch (e) {
        const last = attempt === delays.length - 1;
        this.discordLog.error(
          last
            ? "slash command registration failed, continuing with previously registered commands"
            : "slash command registration failed, retrying",
          e,
          { "commands.attempt": attempt + 1 }
        );
      }
    }
  }

  async start(options?: { workerOnly?: boolean }): Promise<void> {
    // --worker-only: log in (Temporal activities need a live Discord client)
    // but leave slash-command registration and the HTTP surface to the main
    // bot process: this is the future split-deployment topology.
    if (options?.workerOnly) {
      await this.client.login(this.config.discord.token);
      return;
    }
    await this.registerCommands();
    await this.client.login(this.config.discord.token);

    const callbackServer = new CallbackServer(
      this.config,
      this.oauthManager,
      async (discordUserId: string, interactionToken: string | null) => {
        if (!interactionToken) return;

        const selectMenu = this.buildCategorySelectMenu();
        const selectRow = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(selectMenu);

        const logoutButton = new ButtonBuilder()
          .setCustomId(`auth_logout:${discordUserId}`)
          .setLabel("Logout")
          .setEmoji("🚪")
          .setStyle(ButtonStyle.Danger);

        const buttonRow = new ActionRowBuilder<ButtonBuilder>().addComponents(logoutButton);

        const webhook = new WebhookClient({ id: this.config.discord.clientId, token: interactionToken });
        await webhook.editMessage("@original", {
          embeds: [],
          components: [selectRow, buttonRow],
        });
      },
      {
        // Secret is read per request: it lives in BotSettings and can change live.
        getClientSecret: () => this.settingsStore.intercomClientSecret(),
        accept: (body) => this.intercomWebhook.accept(body),
      },
      this.intercomInboxApp
        ? {
            getClientSecret: () => this.settingsStore.intercomClientSecret(),
            initialize: (body) => this.intercomInboxApp!.initialize(body),
            submit: (body) => this.intercomInboxApp!.submit(body),
          }
        : undefined,
      {
        getSecret: () => this.stripeWebhook.getSecret(),
        constructEvent: (raw, sig, secret) => this.stripeWebhook.constructEvent(raw, sig, secret),
        handle: (event) => this.stripeWebhook.handle(event),
      },
      // Passed straight through, NOT re-wrapped: the panel is mounted at two
      // paths and page() needs the cookie and the mount's basePath to know
      // which one it is serving. A forwarding literal that names fewer
      // parameters still type-checks and silently drops the rest.
      this.adminPanel,
      this.dashboard
        ? {
            page: () => this.dashboard!.page(),
            api: (endpoint, sessionId, body, meta) => this.dashboard!.api(endpoint, sessionId, body, meta),
          }
        : undefined,
      {
        // Secret is read per request (BotSettings/Vault, changes live).
        getSecret: () => this.settingsStore.sentryWebhookSecret(),
        // Verified webhook → nudge the feedback-sync looper. The 20s debounce
        // only bounds Temporal signal chatter under a delivery burst; the
        // looper's runNow flag coalesces anyway, and the 1-min poll is the
        // delivery guarantee when Temporal is paused/unreachable.
        onEvent: (() => {
          let lastSignalAt = 0;
          return async () => {
            const now = Date.now();
            if (now - lastSignalAt < 20_000) return;
            lastSignalAt = now;
            await this.temporalOps?.producers.sentryFeedbackRunNow();
          };
        })(),
      },
      this.deliveryLog
        ? { handle: (raw, headers) => this.deliveryLog!.handleWebhook(raw, headers) }
        : undefined,
      this.queuePanel,
      this.supportPanel,
      this.webSignIn
    );
    callbackServer.start();
  }
}
