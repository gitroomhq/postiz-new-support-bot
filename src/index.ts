import "dotenv/config";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/prisma/client";
import { loadConfig } from "./config";
import { SettingsStore } from "./config/SettingsStore";
import { EscalationTierStore } from "./config/EscalationTierStore";
import { SessionStore } from "./auth/SessionStore";
import { OAuthManager } from "./auth/OAuthManager";
import { ClaudeCodeRunner } from "./bot/ClaudeCodeRunner";
import { GitHubClient } from "./bot/GitHubClient";
import { StripeClient } from "./bot/StripeClient";
import { StripeWebhookHandler } from "./bot/StripeWebhookHandler";
import { BillingAdmin } from "./bot/BillingAdmin";
import { CategoryRegistry } from "./bot/CategoryRegistry";
import { TicketStore } from "./bot/TicketStore";
import { StatusService } from "./bot/StatusService";
import { AuditLogger } from "./bot/AuditLogger";
import { AgentRipMigration } from "./bot/AgentRipMigration";
import { KnowledgeBaseScheduler } from "./bot/KnowledgeBaseScheduler";
import { DiscordBot } from "./bot/DiscordBot";
import { ensureSchema } from "./db/ensureSchema";
import { verifySchema } from "./db/verifySchema";
import { HowToCategory, BugsCategory, BillingCategory } from "./categories";
import { IntercomClient } from "./intercom/IntercomClient";
import { IntercomStore } from "./intercom/IntercomStore";
import { renderDiscordMarkdownToHtml } from "./intercom/renderDiscordMarkdown";
import { IntercomSyncService } from "./intercom/IntercomSyncService";
import { IntercomEventExecutor, escapeHtmlText } from "./intercom/IntercomEventExecutor";
import { IntercomWebhookHandler } from "./intercom/IntercomWebhookHandler";
import { IntercomInboxApp } from "./intercom/IntercomInboxApp";
import { ForwardConvertStore } from "./intercom/ForwardConvertStore";
import { ForwarderRoster } from "./intercom/forwarderRoster";
import { ForwarderDetacher } from "./intercom/ForwarderDetacher";
import { ForwardedEmailConverter } from "./intercom/ForwardedEmailConverter";
import { initSentry, shutdownSentry, captureFatal, log, reconfigureSentry } from "./util/logger";
import { safe, setAiRecordContent } from "./util/instrument";
import { initInflux, reconfigureInflux, shutdownInflux } from "./metrics/InfluxWriter";
import { VaultService } from "./vault/VaultService";
import { VaultMigrator } from "./vault/VaultMigrator";
import { SnapshotScheduler } from "./metrics/SnapshotScheduler";
import { AiRunStore } from "./bot/AiRunStore";
import { LightAiRunner } from "./bot/LightAiRunner";
import { DisputeStore } from "./bot/billing/DisputeStore";
import { DisputeEvidenceService } from "./bot/billing/DisputeEvidenceService";
import { BlockStore } from "./bot/billing/BlockStore";
import { BillingQolStore } from "./bot/billing/BillingQolStore";
import { BlockService } from "./bot/billing/BlockService";
import { RefundCoreService } from "./bot/billing/RefundCoreService";
import { ApprovalStore } from "./bot/billing/ApprovalStore";
import { BillingActionService } from "./bot/billing/actions/BillingActionService";
import { SlaRuleStore } from "./sla/SlaRuleStore";
import { SlaFactsLoader } from "./sla/facts";
import { SlaService } from "./sla/SlaService";
import { PostizClient } from "./postiz/PostizClient";
import { PostizIdentityService } from "./postiz/PostizIdentityService";
import { PostizOrgLinkStore } from "./postiz/PostizOrgLinkStore";
import { PostizCreditService } from "./postiz/PostizCreditService";
import { PostizCreditResetStore } from "./postiz/PostizCreditResetStore";
import { PostizDriftService } from "./postiz/PostizDriftService";
import { SentryFeedbackClient } from "./sentry/SentryFeedbackClient";
import { SentryFeedbackStore } from "./sentry/SentryFeedbackStore";
import { homeGuildId } from "./bot/homeGuild";
import { SentryFeedbackImporter } from "./sentry/SentryFeedbackImporter";
import { SlaSweeper } from "./intercom/SlaSweeper";
import { SlaEnforcer } from "./intercom/SlaEnforcer";
import { SlaBreachBoard } from "./sla/breachBoard";
import { AssignmentService } from "./intercom/AssignmentService";
import { ReplyStateService, formatReplySyncReport } from "./intercom/ReplyStateService";
import { CloseStateService, formatCloseSweep } from "./intercom/CloseStateService";
import { IntercomAdmin } from "./bot/IntercomAdmin";
import { AdminPanelTokens } from "./adminpanel/AdminPanelTokens";
import { AdminPanelSessions } from "./adminpanel/AdminPanelSessions";
import { AdminPanel } from "./adminpanel/AdminPanel";
import { AdminPanelDiscord } from "./adminpanel/AdminPanelDiscord";
import { DashboardTokens } from "./dashboard/DashboardTokens";
import { StandingDashboardAuth } from "./dashboard/DashboardAuth";
import { CredentialStore } from "./dashboard/auth/CredentialStore";
import { DashboardDbSessions } from "./dashboard/auth/DashboardDbSessions";
import { DashboardAudit } from "./dashboard/auth/DashboardAudit";
import { Dashboard } from "./dashboard/Dashboard";
import { DashboardDiscord } from "./dashboard/DashboardDiscord";
import { DashboardActionGateway } from "./dashboard/DashboardActions";
import { GlobalSearch } from "./dashboard/search/GlobalSearch";
import { HomeMetrics } from "./dashboard/metrics/HomeMetrics";
import { makeHomeSection } from "./dashboard/sections/homeSection";
import { makeBalancesSection } from "./dashboard/sections/balancesSection";
import { makeCustomersSection } from "./dashboard/sections/customersSection";
import { makePaymentsSection } from "./dashboard/sections/paymentsSection";
import { makeSubscriptionsSection } from "./dashboard/sections/subscriptionsSection";
import { makeInvoicesSection } from "./dashboard/sections/invoicesSection";
import { makeDisputesSection } from "./dashboard/sections/disputesSection";
import { makeCatalogSection } from "./dashboard/sections/catalogSection";
import { makeApprovalsSection } from "./dashboard/sections/approvalsSection";
import { makeBlocklistSection } from "./dashboard/sections/blocklistSection";
import { makeFraudSection } from "./dashboard/sections/fraudSection";
import { makeLinksSection } from "./dashboard/sections/linksSection";
import { makeQuotesSection } from "./dashboard/sections/quotesSection";
import { makeEventsSection } from "./dashboard/sections/eventsSection";
import { makeWebhooksSection } from "./dashboard/sections/webhooksSection";
import { makeMoneyOutSection } from "./dashboard/sections/moneyOutSection";
import { makeReportsSection } from "./dashboard/sections/reportsSection";
import { makeMetersSection } from "./dashboard/sections/metersSection";
import { makePortalSection } from "./dashboard/sections/portalSection";
import { makeBookmarksSection } from "./dashboard/sections/bookmarksSection";
import { makeSecuritySection } from "./dashboard/sections/securitySection";
import { FraudHuntService } from "./bot/billing/FraudHuntService";
import { GuildSnapshotProvider } from "./adminpanel/guildSnapshot";
import { generalHub } from "./adminpanel/sections/generalHub";
import { makeIntegrationsHub } from "./adminpanel/sections/integrationsHub";
import { makeAiAnalyticsHub } from "./adminpanel/sections/aiAnalyticsHub";
import { makeInfraHub } from "./adminpanel/sections/infraHub";
import { makeAuditBillingHub } from "./adminpanel/sections/auditBillingHub";
import { makeDisputesHub } from "./adminpanel/sections/disputesHub";
import { makeWorkflowHub } from "./adminpanel/sections/workflowHub";
import { makeAccessHub } from "./adminpanel/sections/accessHub";
import { makeDashboardHub } from "./adminpanel/sections/dashboardHub";
import { makeAutomationHub } from "./adminpanel/sections/automationHub";
import { makeBridgeHub } from "./adminpanel/sections/bridgeHub";
import { makeMaintenanceHub } from "./adminpanel/sections/maintenanceHub";
import { makeSlaHub } from "./adminpanel/sections/slaHub";
import { makeAssignmentHub } from "./adminpanel/sections/assignmentHub";
import { makeQueueHub } from "./adminpanel/sections/queueHub";
import { makeSupportHub } from "./adminpanel/sections/supportHub";
import { SupportSessions } from "./support/SupportSessions";
import { SupportActionLog, SupportCredentials, SupportLookupLog } from "./support/SupportStores";
import { SupportAuth, SUPPORT_BASE_PATH } from "./support/SupportAuth";
import { SupportData } from "./support/SupportData";
import { SupportViews } from "./support/supportViews";
import { SupportPanel } from "./support/SupportPanel";
import { SupportDiscord } from "./support/SupportDiscord";
import { QueueData } from "./queue/QueueData";
import { QueueSessions } from "./queue/QueueSessions";
import { QueueAuth } from "./queue/QueueAuth";
import { QueueViews } from "./queue/queueViews";
import { QueuePanel } from "./queue/QueuePanel";
import { QueueCacheStore } from "./queue/QueueCacheStore";
import { QueueResolutionStore } from "./queue/QueueResolutionStore";
import { CachedRatioEngine } from "./bot/billing/disputeRatio";
import { MoneyOutStore } from "./bot/billing/MoneyOutStore";
import { MoneyOutService } from "./bot/billing/MoneyOutService";
import { AnalyticsRebuildService } from "./bot/billing/AnalyticsRebuildService";
import { StripeSegmentResolver } from "./bot/billing/StripeSegmentResolver";
import { AutoResolveStore } from "./bot/billing/AutoResolveStore";
import { AutoResolveService } from "./bot/billing/AutoResolveService";
import { DiscordAutoResolveAlerts, StripeIntercomSideEffects } from "./bot/billing/AutoResolveAlerts";
import { PostizActivitySource } from "./postiz/PostizActivitySource";
import { DisputeEventStore } from "./bot/billing/DisputeEventStore";
import { TemplateStore } from "./bot/billing/evidence/TemplateStore";
import { EvidenceDocumentStore } from "./bot/billing/evidence/EvidenceDocumentStore";
import { EvidencePackBuilder } from "./bot/billing/evidence/EvidencePackBuilder";
import { SubscriptionEventStore } from "./bot/billing/SubscriptionEventStore";
import { SubscriptionEventService } from "./bot/billing/SubscriptionEventService";
import { DisputeMonitor } from "./bot/billing/DisputeMonitor";
import { DisputeVerdictService } from "./bot/billing/DisputeVerdictService";
import { ResendClient } from "./resend/ResendClient";
import { EmailDeliverabilityService } from "./resend/EmailDeliverabilityService";
import { DeliveryLogStore } from "./resend/DeliveryLogStore";
import { DeliveryLogService } from "./resend/DeliveryLogService";
import { AnnualChargeResolver } from "./bot/billing/annualCharge";
import { TemporalService } from "./temporal/TemporalService";
import { TemporalWorkerManager } from "./temporal/TemporalWorkerManager";
import { TemporalProducers } from "./temporal/producers";
import { createActivities } from "./temporal/activities";
import { resolveBuildId } from "./temporal/buildId";

const bootLog = log.child("bootstrap");

async function main() {
  const config = loadConfig();
  if (!process.env.DATABASE_URL) {
    throw new Error("Missing required environment variable: DATABASE_URL");
  }

  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
  const prisma = new PrismaClient({ adapter });
  await prisma.$connect();
  bootLog.info("database connected");

  await ensureSchema(prisma);
  bootLog.info("schema ensured");

  // One-time agent-rip migration, DB phase, BEFORE settingsStore.load() so
  // the tag cache (closingTag, tagById) sees the resolved→closing flip from
  // the first instruction. Idempotent; re-runs until the Discord phase stamps
  // the flag after bot.start().
  const ripPhase1 = await AgentRipMigration.runDbPhase(prisma).catch((e) => {
    bootLog.error("agent-rip DB migration failed: continuing, retried next boot", e);
    return { migrated: false, tagsFlipped: 0 };
  });

  const sessionStore = new SessionStore(prisma);
  const settingsStore = new SettingsStore(prisma);
  await settingsStore.load();
  const guildLockApplied = await settingsStore.applyGuildLockRevocation();
  // DSN + knobs live in BotSettings (the deploy has no editable .env), so
  // Sentry can only come up after settings load. Auto-instrumentation still
  // works because `--require @sentry/node/preload` registered the require
  // hooks before any module loaded. Everything before this logs to stdout.
  initSentry(settingsStore.sentryConfig());
  setAiRecordContent(settingsStore.sentryAiRecordContent());
  if (guildLockApplied) {
    bootLog.warn("home server lock applied: every dashboard and admin panel session made before it has ended", {
      "dashboard.epoch": settingsStore.dashboardEpoch(),
      "adminpanel.epoch": settingsStore.adminPanelEpoch(),
    });
  }
  // Vault comes up between Sentry (whose DSN is deliberately plaintext in the
  // DB, so error reporting never depends on Vault) and Influx (whose token may
  // live in Vault KV). init() is a bounded warm-up: a down Vault delays boot
  // by ≤5s and the bot starts degraded; the probe loop recovers it later.
  // AuditLogger moves up here because VaultService posts transition embeds
  // through it (it no-ops until the Discord client is bound below).
  const auditLogger = new AuditLogger(settingsStore);
  const vaultService = new VaultService(settingsStore, auditLogger);
  settingsStore.bindVault(vaultService);
  sessionStore.bindVault(vaultService);
  await vaultService.init();
  const vaultMigrator = new VaultMigrator(prisma, settingsStore, sessionStore, vaultService);
  // Temporal connection layer: certs come from the Vault KV cache (the
  // "temporal" integration entry), address/namespace from BotSettings via
  // /config → Temporal → Connection (env vars are first-boot fallbacks only;
  // the deploy has no .env access). init() is a bounded warm-up like Vault's:
  // a down/unconfigured Temporal means the probe loop keeps trying, never a
  // dead boot.
  const temporalService = new TemporalService(settingsStore, vaultService, auditLogger);
  const temporalProducers = new TemporalProducers(temporalService, settingsStore);
  await temporalService.init();
  temporalService.start();
  // On recovery: lift outage-fallback enc:v1 rows into Vault, then rebuild the
  // Influx exporter (its token resolves again once the KV cache is warm).
  // Under the Temporal regime the upgrade job runs as the vaultUpgradeWorkflow
  // (dedup by workflow id) instead of inline.
  vaultService.onRecovered(async () => {
    if (temporalProducers.enabled()) await temporalProducers.startVaultUpgrade();
    else await vaultMigrator.runUpgradeJob();
  });
  vaultService.onRecovered(() => reconfigureInflux(settingsStore.influxConfig()));
  // Certs may have (re)appeared with the recovered KV cache.
  vaultService.onRecovered(() => temporalService.reconfigure());
  vaultService.start();
  // Lift stragglers from a previous run (no-op when everything is clean).
  if (temporalProducers.enabled()) {
    safe(
      temporalProducers.startVaultUpgrade().then(() => undefined),
      "vault:upgrade"
    );
  } else {
    safe(vaultMigrator.runUpgradeJob(), "vault:upgrade");
  }
  // InfluxDB export follows the same DB-configured pattern; inert until the
  // /config → Analytics connection is complete and enabled.
  initInflux(settingsStore.influxConfig());
  // Warn (or throw under SCHEMA_DRIFT_STRICT) if ensureSchema fell out of sync
  // with schema.prisma. Placed after initSentry so the warning reaches Sentry.
  // Strict (dev/CI, via an env var prod can't set) fails loudly; otherwise it
  // only logs so it can never brick a deploy.
  const schemaStrict = process.env.SCHEMA_DRIFT_STRICT === "1";
  try {
    await verifySchema(prisma, { strict: schemaStrict });
  } catch (e) {
    if (schemaStrict) throw e;
    bootLog.error("schema verification failed", e);
  }
  const tierStore = new EscalationTierStore(prisma);
  await tierStore.load();
  if (await tierStore.seedFromLegacySupportRole(settingsStore.supportRoleId())) {
    bootLog.info("seeded escalation tier 1 from legacy support role");
  }
  const ticketStore = new TicketStore(prisma);
  const intercomStore = new IntercomStore(prisma);
  const intercomClient = new IntercomClient(settingsStore);
  const intercomSync = new IntercomSyncService(settingsStore, intercomStore, sessionStore, ticketStore);
  // Shared Intercom API executor: the Temporal delivery activity and the
  // sync service's unconfigured-bootstrap direct fallback both delegate to
  // this one instance (shared caches).
  const intercomExecutor = new IntercomEventExecutor(
    intercomClient,
    intercomStore,
    settingsStore,
    ticketStore,
    intercomSync,
    auditLogger
  );
  intercomSync.setExecutor(intercomExecutor);
  const aiRunStore = new AiRunStore(prisma);
  const statusService = new StatusService(ticketStore, auditLogger, settingsStore, intercomSync);
  const intercomWebhookHandler = new IntercomWebhookHandler(
    settingsStore,
    ticketStore,
    statusService,
    intercomStore,
    intercomSync,
    auditLogger,
    intercomClient
  );
  const oauthManager = new OAuthManager(config, sessionStore);
  // ORPHANED. The dispute console was the last consumer of both runners, and it
  // now writes evidence from the deterministic template corpus instead
  // (src/bot/billing/evidence). They are constructed but nothing calls them,
  // and they are kept only so the excision is one reviewable change of its own.
  //
  // That follow-up removes: ClaudeCodeRunner, LightAiRunner, AiRunStore and the
  // ai_runs table, KnowledgeBaseScheduler with its kbTick activity and
  // kbRefreshWorkflow, the kbRefresh* settings, the "AI (dispute evidence)"
  // section of the admin panel, and the postinstall clone of search/postiz-app
  // and search/postiz-docs. The docs clone is the design-time source for the
  // template corpus's policy wording, so it should outlive the runners.
  const claudeRunner = new ClaudeCodeRunner(process.cwd(), aiRunStore, () => settingsStore.stripeSecretKey());
  const lightAiRunner = new LightAiRunner(aiRunStore);
  const kbScheduler = new KnowledgeBaseScheduler(settingsStore, process.cwd());
  const githubClient = new GitHubClient(config);
  const stripeClient = new StripeClient(config, settingsStore);
  // Descriptive segments for the money analytics: which plan, which card, which
  // country, how long the customer had been paying. ONE instance shared by
  // everything that needs it, because its whole cost model is the cache: the
  // webhook path and the reconcile sweep touch the same charge within seconds
  // and must not each pay for it. Never carries PII: see segments.ts.
  const segmentResolver = new StripeSegmentResolver(stripeClient);
  // Dispute console: local dispute mirror, blocklist (+ Radar bridge), team
  // notes/bookmarks, the shared ratio cache and the looper tick body.
  const disputeStore = new DisputeStore(prisma);
  disputeStore.bindSegments(segmentResolver);
  // Per-dispute history: what happened, when, and who or what did it. Declared
  // before the services that write to it.
  const disputeEvents = new DisputeEventStore(prisma);
  // Fight or accept: decides from the evidence pack's facts (plus the
  // customer's Discord tickets) whether a dispute is worth answering. The
  // evidence service enforces it at submit; the looper keeps it current.
  const disputeVerdicts = new DisputeVerdictService(settingsStore, disputeStore, sessionStore, ticketStore, disputeEvents);
  // Shared dispute-evidence core: /billing → Disputes AND the web dashboard's
  // workbench run this one implementation (catalog, staging, submit claims).
  const disputeEvidenceService = new DisputeEvidenceService(
    stripeClient,
    disputeStore,
    sessionStore,
    disputeEvents,
    disputeVerdicts
  );
  // Deterministic evidence packs: template corpus plus operator overrides,
  // interpolated with real Stripe, platform and support facts. No model.
  // Read-only feed of the customer's real posting activity. Env-configured and
  // entirely optional: without it every usage claim is simply omitted.
  const postizActivity = new PostizActivitySource();
  const evidenceTemplateStore = new TemplateStore(prisma);
  const evidenceDocumentStore = new EvidenceDocumentStore(prisma);
  const evidencePackBuilder = new EvidencePackBuilder(
    stripeClient,
    settingsStore,
    sessionStore,
    disputeStore,
    disputeEvidenceService,
    evidenceTemplateStore,
    intercomClient,
    postizActivity,
    disputeEvents,
    evidenceDocumentStore
  );
  const blockStore = new BlockStore(prisma);
  const qolStore = new BillingQolStore(prisma);
  const blockService = new BlockService(settingsStore, stripeClient, blockStore);
  // Auto-resolve: refunding an inquiry-stage dispute closes it as prevented, so
  // it never reaches the chargeback numerator. Ships off; when on, it only
  // PROPOSES here and the disputes looper executes after a vetoable alert.
  const autoResolveStore = new AutoResolveStore(prisma);
  // The alert adapter is what makes the veto window real: the drain refuses to
  // execute any row it has not successfully posted an alert for.
  const autoResolveAlerts = new DiscordAutoResolveAlerts(settingsStore, stripeClient);
  const autoResolveService = new AutoResolveService(
    settingsStore,
    stripeClient,
    autoResolveStore,
    disputeStore,
    sessionStore,
    autoResolveAlerts,
    new StripeIntercomSideEffects(stripeClient, sessionStore, settingsStore, intercomClient),
    disputeEvents,
    new AnnualChargeResolver(stripeClient, disputeStore)
  );
  const ratioEngine = new CachedRatioEngine(stripeClient);
  const disputeMonitor = new DisputeMonitor(
    settingsStore,
    sessionStore,
    stripeClient,
    disputeStore,
    blockStore,
    ratioEngine,
    autoResolveService,
    evidencePackBuilder,
    disputeEvidenceService,
    disputeVerdicts
  );
  // Money-out ledger: every outflow (refunds, disputes, fees, concessions)
  // mirrored from Stripe's balance transactions, whatever surface caused it,
  // the Stripe Dashboard included.
  const moneyOutStore = new MoneyOutStore(prisma);
  const moneyOutService = new MoneyOutService(settingsStore, stripeClient, moneyOutStore, segmentResolver);
  // Churn analytics: subscription lifecycle movements as counts and signed MRR.
  // Separate from the money-out ledger on purpose: a cancellation moves no
  // money on the day it happens, it removes future revenue.
  const subscriptionEventStore = new SubscriptionEventStore(prisma);
  const subscriptionEventService = new SubscriptionEventService(settingsStore, stripeClient, subscriptionEventStore);
  const stripeWebhookHandler = new StripeWebhookHandler(settingsStore, sessionStore, stripeClient, disputeStore, blockService);
  stripeWebhookHandler.setMoneyOutService(moneyOutService);
  stripeWebhookHandler.setSubscriptionEventService(subscriptionEventService);
  stripeWebhookHandler.setAutoResolveService(autoResolveService);
  stripeWebhookHandler.setEvidencePackBuilder(evidencePackBuilder);
  stripeWebhookHandler.setDisputeVerdictService(disputeVerdicts);
  stripeWebhookHandler.setDisputeEventStore(disputeEvents);
  // Full analytics rebuild (/config → Analytics → Rebuild). Reaches across every
  // money mirror, so it is constructed here rather than owned by any one of
  // them.
  const analyticsRebuild = new AnalyticsRebuildService(
    prisma,
    settingsStore,
    stripeClient,
    moneyOutService,
    moneyOutStore,
    subscriptionEventService,
    subscriptionEventStore,
    disputeStore,
    segmentResolver
  );
  // A restart that landed mid-rebuild must come back with the emission gate
  // still closed, or the repair phase's half-corrected rows would start writing
  // points that the wipe then orphans.
  analyticsRebuild.restoreSuppression();
  // Intercom canvas/panel billing actions: approval queue + the shared
  // Discord-independent action brain (levels re-checked per request).
  const approvalStore = new ApprovalStore(prisma);
  const refundCoreService = new RefundCoreService(stripeClient, sessionStore);
  const billingActionService = new BillingActionService(
    approvalStore,
    settingsStore,
    stripeClient,
    sessionStore,
    blockService,
    refundCoreService,
    intercomStore,
    ticketStore,
    intercomExecutor,
    auditLogger
  );
  const billingAdmin = new BillingAdmin(config, stripeClient, sessionStore, settingsStore, auditLogger, {
    disputeStore,
    disputeEvidence: disputeEvidenceService,
    blockStore,
    blockService,
    qolStore,
    ratio: ratioEngine,
    evidencePack: evidencePackBuilder,
    autoResolveStore,
    autoResolve: autoResolveService,
    approvalStore,
    billingActions: billingActionService,
  });

  // Shared refund money-movement core: Discord self-service + /charge approve
  // and the Intercom canvas/panel all run this one idempotent path.
  const billingCategory = new BillingCategory(stripeClient, sessionStore, settingsStore, statusService, ticketStore, auditLogger, tierStore, blockStore, refundCoreService);
  const categoryRegistry = new CategoryRegistry()
    .register(new HowToCategory())
    .register(new BugsCategory())
    .register(billingCategory);

  // Temporal seams: with the regime active these services route their durable
  // side effects into workflows (signals/updates) instead of DB queues and
  // in-process chains; every call site stays untouched.
  statusService.setTemporalProducers(temporalProducers);
  intercomSync.setTemporalProducers(temporalProducers);
  intercomWebhookHandler.setTemporalProducers(temporalProducers);
  stripeWebhookHandler.setTemporalProducers(temporalProducers);
  billingCategory.setTemporalProducers(temporalProducers);

  // ---- SLA manager (rules → "SLA Target" conversation attribute; the
  // bot-native SlaEnforcer looper runs the clocks; Advanced tier has no
  // native SLAs) ----
  const slaRuleStore = new SlaRuleStore(prisma, settingsStore, () =>
    categoryRegistry.getAll().map((c) => ({ id: c.id, label: c.label }))
  );
  await slaRuleStore.load();
  const slaFactsLoader = new SlaFactsLoader(
    ticketStore,
    intercomStore,
    intercomClient,
    sessionStore,
    disputeStore,
    stripeClient,
    settingsStore
  );
  // Sentry feedback import ledger, also the exemption source for the
  // inactivity sweeper (notes-only) and the SLA engines (fully exempt).
  const sentryFeedbackStore = new SentryFeedbackStore(prisma);
  // Forwarded-email conversion (lite-seat forwards → conversation recreated
  // for the original sender): ledger + service. The ledger also exempts the
  // closed originals from native SLA evaluation when Intercom reopens them.
  const forwardConvertStore = new ForwardConvertStore(prisma);
  // One roster shared by both halves of the forwarded-email feature, so they
  // can never disagree about who counts as a forwarder (and share /admins).
  const forwarderRoster = new ForwarderRoster(settingsStore, intercomClient);
  const forwardedEmailConverter = new ForwardedEmailConverter(
    settingsStore,
    intercomClient,
    forwardConvertStore,
    auditLogger,
    forwarderRoster
  );
  // The other half: Intercom's NATIVE forward detection attaches the customer
  // but leaves the forwarder attached too; this removes them.
  const forwarderDetacher = new ForwarderDetacher(settingsStore, intercomClient, forwarderRoster, auditLogger);
  const slaService = new SlaService(
    prisma,
    settingsStore,
    slaRuleStore,
    slaFactsLoader,
    intercomStore,
    intercomClient,
    ticketStore,
    sessionStore,
    auditLogger,
    temporalProducers,
    sentryFeedbackStore,
    forwardConvertStore
  );
  slaRuleStore.setOnChange(() => slaService.onRulesChanged());
  intercomExecutor.setSlaService(slaService);
  statusService.setSlaService(slaService);
  stripeWebhookHandler.setSlaService(slaService);
  intercomWebhookHandler.setSlaService(slaService);
  intercomWebhookHandler.setSentryFeedbackStore(sentryFeedbackStore);
  intercomWebhookHandler.setForwardedEmailConverter(forwardedEmailConverter);
  intercomWebhookHandler.setForwarderDetacher(forwarderDetacher);
  sessionStore.setSlaHook((threadId) => slaService.onTicketTrigger(threadId, "refund_review"));

  // ---- Balanced assignment + bot-native SLA enforcement (Advanced tier:
  // native SLAs/workload management are gone, the bot owns both) ----
  const assignmentService = new AssignmentService(intercomClient, intercomStore, settingsStore, (fn) =>
    intercomExecutor.withAuthor(fn)
  );
  intercomExecutor.setAssignmentService(assignmentService);
  intercomWebhookHandler.setAssignmentService(assignmentService);
  // Which clock each conversation breached, for the queue's badge.
  const slaBreachBoard = new SlaBreachBoard();
  const slaEnforcer = new SlaEnforcer(
    prisma,
    intercomClient,
    intercomStore,
    settingsStore,
    (fn) => intercomExecutor.withAuthor(fn),
    assignmentService,
    sentryFeedbackStore,
    slaBreachBoard
  );
  intercomWebhookHandler.setSlaEnforcer(slaEnforcer);
  // Customer-responded ticket state (/intercom → Automation): native tickets
  // from the inbound webhooks, bridged ones through the ticket outbox.
  const replyStateService = new ReplyStateService(
    intercomClient,
    intercomStore,
    settingsStore,
    ticketStore,
    intercomSync,
    (fn) => intercomExecutor.withAuthor(fn)
  );
  intercomExecutor.setReplyStates(replyStateService);
  intercomWebhookHandler.setReplyStates(replyStateService);
  // Resolve on close (/intercom → Automation, ON by default): a closed ticket
  // left outside Resolved (Fin, Workflows, the customer-idle sweep) is moved
  // there, inline from the close webhook and the bridged closing push, with a
  // sweep on the SLA enforce tick as the backstop and one-time backfill.
  const closeStateService = new CloseStateService(
    intercomClient,
    intercomStore,
    settingsStore,
    ticketStore,
    () => replyStateService.listStates(),
    (fn) => intercomExecutor.withAuthor(fn)
  );
  intercomExecutor.setCloseStates(closeStateService);
  intercomWebhookHandler.setCloseStates(closeStateService);
  slaEnforcer.setCloseStates(closeStateService);

  // Intercom Queue (/queue): the tickets waiting on a teammate reply, signed
  // in with Intercom OAuth (its own Developer Hub app), data read with the
  // bridge's token. Ships off; configured in /intercom → Queue. The list is
  // kept live from the Intercom webhooks and saved for restarts.
  const queueData = new QueueData(intercomClient, settingsStore);
  queueData.setCache(new QueueCacheStore(prisma));
  queueData.setResolutions(new QueueResolutionStore(prisma));
  replyStateService.setQueueResolvedCheck((conversationId) => queueData.isResolved(conversationId));
  intercomWebhookHandler.setQueueListener((topic, itemId) => queueData.noteWebhook(topic, itemId));
  const queueSessions = new QueueSessions(prisma);
  const queueAuth = new QueueAuth(settingsStore, queueData, queueSessions, (event) => {
    const who = event.teammate
      ? [event.teammate.name ?? "unknown", event.teammate.email ? `(${event.teammate.email})` : "", event.teammate.id ? `· admin ${event.teammate.id}` : ""]
          .filter(Boolean)
          .join(" ")
      : "unknown (Intercom never named them)";
    void auditLogger.log({
      title: "🚫 Intercom Queue sign-in refused",
      severity: "warn",
      fields: [
        { name: "Teammate", value: who },
        { name: "Reason", value: event.reason },
        ...(event.ip ? [{ name: "IP", value: event.ip, inline: true }] : []),
      ],
    });
  });
  const queuePanel = new QueuePanel(settingsStore, queueAuth, new QueueViews(queueData, settingsStore, Date.now, slaBreachBoard));
  const queueOps = {
    liveSessions: () => queueSessions.countLive(settingsStore.queueEpoch()),
    signOutAll: async () => {
      await settingsStore.bumpQueueEpoch();
      return queueSessions.deleteAll();
    },
  };

  // /intercom admin panel (bridge/SLA/automation/maintenance hubs).
  const intercomAdmin = new IntercomAdmin(
    settingsStore,
    tierStore,
    () => categoryRegistry.getAll().map((c) => ({ id: c.id, label: c.label })),
    ticketStore,
    intercomStore,
    intercomClient,
    intercomSync,
    intercomWebhookHandler,
    auditLogger,
    temporalProducers,
    slaRuleStore,
    slaService,
    assignmentService,
    replyStateService,
    closeStateService,
    queueOps
  );

  // The bridge resolves category ids to their human labels via the registry
  // ("billing" → "💳 Billing" instead of the raw id in Intercom).
  const categoryLabelResolver = (id: string | null): string | null => {
    if (!id) return null;
    return categoryRegistry.getAll().find((c) => c.id === id)?.label ?? id;
  };
  intercomSync.setCategoryLabelResolver(categoryLabelResolver);
  // Human amounts in the refund-flip context note (zero-decimal aware).
  intercomSync.setAmountFormatter((amountMinor, currency) => stripeClient.formatAmount(amountMinor, currency));

  // Postiz platform lookup: turns a support contact into a known account.
  // Constructed here because the Intercom canvas app renders it; the bot and
  // billing panel pick it up by late-binding further down.
  const postizClient = new PostizClient(settingsStore);
  const postizIdentity = new PostizIdentityService(postizClient, settingsStore, sessionStore);
  const postizOrgLinks = new PostizOrgLinkStore(prisma);
  // AI credit reset from the sidebar's Postiz view (superadmin platform route,
  // recorded so the next reset shows the last).
  const postizCredits = new PostizCreditService(postizClient, settingsStore, new PostizCreditResetStore(prisma), auditLogger);

  // Resend, the provider Postiz sends its mail through: support can see when
  // an address is on the suppression list (so Postiz mail silently never
  // arrives) and take it off. Ships off; /config → Integrations → Resend.
  const resendClient = new ResendClient(settingsStore);
  const emailDelivery = new EmailDeliverabilityService(settingsStore, resendClient, auditLogger);
  // The delivery log: what happened to each email Resend sent (webhook fed,
  // one-month backfill, 180-day retention). /config → Resend → Register webhook.
  const deliveryLog = new DeliveryLogService(settingsStore, resendClient, new DeliveryLogStore(prisma), auditLogger);
  deliveryLog.bindBackfillStarter(async () => {
    if (!temporalProducers.enabled()) return false;
    const r = await temporalProducers.startResendBackfill();
    return r.ok || r.buffered || r.alreadyRunning === true;
  });
  // Internal notes from the sidebar: bridged conversations go through the
  // executor's echo-safe path so the note is never relayed back into Discord.
  const intercomNoteWriter = async (conversationId: string, text: string): Promise<void> => {
    const link = await intercomStore.getLinkByConversationId(conversationId).catch(() => null);
    if (link) {
      await intercomExecutor.postPanelNote(link.ticketThreadId, conversationId, text);
      return;
    }
    await intercomExecutor.withAuthor((adminId) =>
      intercomClient.replyAsAdmin(conversationId, { adminId, body: `<p>${escapeHtmlText(text)}</p>`, note: true })
    );
  };

  const intercomInboxApp = new IntercomInboxApp(
    settingsStore,
    intercomStore,
    ticketStore,
    sessionStore,
    stripeClient,
    categoryLabelResolver,
    billingActionService,
    intercomClient,
    postizIdentity,
    emailDelivery,
    intercomNoteWriter,
    deliveryLog,
    postizCredits
  );
  intercomInboxApp.bindBadgeSources({ disputes: disputeStore, blocks: blockStore });

  const bot = new DiscordBot(
    config,
    settingsStore,
    ticketStore,
    statusService,
    sessionStore,
    oauthManager,
    githubClient,
    categoryRegistry,
    auditLogger,
    tierStore,
    intercomSync,
    intercomStore,
    intercomClient,
    intercomWebhookHandler,
    billingAdmin,
    kbScheduler,
    stripeWebhookHandler,
    intercomInboxApp,
    { service: vaultService, migrator: vaultMigrator },
    { blockService, stripeClient, disputeStore, segments: segmentResolver },
    intercomAdmin,
    moneyOutService,
    subscriptionEventService
  );
  // The client exists as soon as the constructor ran; nothing fires before login.
  bot.setSlaService(slaService);
  bot.setPostizIdentity(postizIdentity, postizClient);
  bot.setEmailDelivery(emailDelivery, resendClient, deliveryLog);
  // Platform account facts for the evidence templates (org name, plan, login
  // method). Bound here because the identity service is built after the
  // billing stack.
  evidencePackBuilder.bindPostiz(postizIdentity);
  billingAdmin.setPostizIdentity(postizIdentity);
  billingActionService.bindPostizDrift(new PostizDriftService(postizIdentity, postizOrgLinks));
  billingActionService.bindMoneyOut(moneyOutService);
  bot.setSentryFeedbackStore(sentryFeedbackStore);
  auditLogger.bindClient(bot.client);
  billingActionService.bindClient(bot.client);
  intercomWebhookHandler.bindClient(bot.client);
  intercomInboxApp.bindClient(bot.client);
  stripeWebhookHandler.bindClient(bot.client);
  disputeMonitor.bindClient(bot.client);
  autoResolveAlerts.bindClient(bot.client);
  // Bridged customer-responded restore: moves the Discord status back. A
  // signal into the ticket workflow when Temporal is configured (never blocks
  // the outbox delivery that asks for it), the direct path otherwise.
  replyStateService.setDiscordStatusRequester(async (threadId, tagId, actorName) => {
    if (temporalProducers.routable()) {
      const r = await temporalProducers.requestStatusChange(threadId, { tagId, actorName });
      if (r.ok || r.buffered) return;
    }
    const ticket = await ticketStore.getByThreadId(threadId);
    const tag = settingsStore.tagById(tagId);
    const channel = await bot.client.channels.fetch(threadId).catch(() => null);
    if (!ticket || !tag || !channel?.isThread()) return;
    await statusService.applyStatus(channel, ticket, tag, { actorName });
  });
  intercomSync.setThreadUrlBuilder((threadId) => `https://discord.com/channels/${homeGuildId()}/${threadId}`);
  // Current Discord identity for the Intercom contact refresh (name drift,
  // avatar), resolved lazily per ensure.
  intercomSync.setCustomerInfoResolver(async (userId) => {
    const user = await bot.client.users.fetch(userId).catch(() => null);
    if (!user) return null;
    const guild = bot.client.guilds.cache.get(homeGuildId());
    const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
    return {
      displayName: member?.displayName ?? user.displayName ?? user.username,
      avatarUrl: user.displayAvatarURL({ extension: "png", size: 128 }),
    };
  });
  // Admin web panel (/config + /intercom): mirrors the Stripe-panel pattern.
  // Built after `bot` because the guild snapshot reads bot.client (created in the
  // DiscordBot constructor). Bound in before start() so CallbackServer gets the
  // route and the adminpanel_* interactions dispatch.
  const adminPanelTokens = new AdminPanelTokens(settingsStore);
  const adminPanelSessions = new AdminPanelSessions();
  const guildSnapshot = new GuildSnapshotProvider(() => bot.client);
  // Temporal worker-pause is defined after bot.start(); hold it late-bound so the
  // infra hub's toggle can reach it at request time.
  const temporalControl: {
    setEnabled: ((on: boolean) => Promise<void>) | null;
    tlsSource: (() => "vault" | "env-files" | null) | null;
  } = { setEnabled: null, tlsSource: null };
  // Dashboard credential reset is defined after the dashboard stack below,
  // held late-bound so the Dashboard hub's action can reach it at request time.
  const dashboardOps: { resetCredentials: ((userId: string) => Promise<number>) | null } = { resetCredentials: null };
  const fmtReport = (r: unknown): string =>
    r && typeof r === "object" ? Object.entries(r).map(([k, v]) => `${k}: ${v}`).join(", ") : String(r);
  const listIntercomAdmins = () => intercomClient.listAdmins().then((a) => a.map((x) => ({ id: x.id, name: x.name ?? x.id })));
  // The former inactivity sweep is folded into the SLA enforce tick, so both
  // "Run Now" buttons trigger the same merged sweep.
  const runSlaNow = async () => fmtReport(await temporalProducers.slaEnforceRunNow());
  const runInactivityNow = runSlaNow;

  // Support dashboard (/support): staff look customers up, refund, cancel,
  // change name, address and VAT ID, and take an address off Resend's
  // suppression list. Billing actions run at once, or queue for an admin in
  // /billing → Approvals while the hub's approval switch is on. Signed in with
  // a code from /support in Discord, a DM code and a password. Ships on;
  // switched in the web /config Support Dashboard hub.
  const supportSessions = new SupportSessions(prisma);
  const supportCredentials = new SupportCredentials(prisma);
  const supportLookups = new SupportLookupLog(prisma);
  const supportActions = new SupportActionLog(prisma, approvalStore);
  void supportActions
    .importLegacy()
    .catch((e) => bootLog.warn("support activity import failed", { "error.message": e instanceof Error ? e.message : String(e) }));
  const supportDiscord = new SupportDiscord(settingsStore, approvalStore, (id) => bot.staffMemberById(id));
  supportDiscord.bindClient(bot.client);
  supportDiscord.bindActivity(supportActions);
  const supportAuth = new SupportAuth(settingsStore, supportDiscord, supportSessions, supportCredentials);
  supportDiscord.bindAuth(supportAuth);
  billingActionService.bindOutcomeListener((approvalId) => supportDiscord.onOutcome(approvalId));
  const supportPanel = new SupportPanel(
    settingsStore,
    supportAuth,
    new SupportViews({
      data: new SupportData(stripeClient, postizIdentity),
      approvals: approvalStore,
      actions: billingActionService,
      lookups: supportLookups,
      activity: supportActions,
      settings: settingsStore,
      email: emailDelivery,
      money: stripeClient,
      intercom: {
        conversationForTicketNumber: (number) => queueData.conversationForTicketNumber(number),
        // A bridged conversation's note goes through the echo ledger, so the
        // bridge does not relay it back into the Discord thread.
        note: async (conversationId, body) => {
          const link = await intercomStore.getLinkByConversationId(conversationId);
          if (link) return intercomExecutor.postPanelNote(link.ticketThreadId, conversationId, body);
          await intercomExecutor.withAuthor((adminId) =>
            intercomClient.replyAsAdmin(conversationId, { adminId, body: renderDiscordMarkdownToHtml(body), note: true })
          );
        },
      },
    })
  );
  bot.bindSupport({ panel: supportPanel, discord: supportDiscord });

  const adminHubs = [
    generalHub,
    makeWorkflowHub({ tiers: tierStore }),
    makeIntegrationsHub({
      listIntercomAdmins,
      testPostiz: async () => {
        // The three gates fail with indistinguishable-looking errors, so the
        // probe names which one rejected us.
        const r = await postizClient.selfTest();
        postizClient.clearCache();
        return r.detail;
      },
      testResend: async () => {
        const r = await resendClient.selfTest();
        resendClient.clearCache();
        return r.detail;
      },
      resendWebhook: {
        registered: () => deliveryLog.webhookRegistered(),
        url: () => deliveryLog.webhookUrl(),
        register: async (actor) => (await deliveryLog.registerAndBackfill({ surface: "config", ...actor })).text,
        remove: async (actor) => {
          const r = await deliveryLog.removeWebhook({ surface: "config", ...actor });
          return r.ok ? "Webhook removed. The log keeps what it has and stops growing." : `Could not remove it: ${r.error}`;
        },
      },
      reconfigureSentry: async () => {
        const r = await reconfigureSentry(settingsStore.sentryConfig());
        switch (r.status) {
          case "started": return "Sentry started.";
          case "updated": return r.restartNeeded.length ? `Applied live; restart needed for: ${r.restartNeeded.join(", ")}.` : "Sentry updated live.";
          case "stopped": return "Sentry stopped (DSN cleared).";
          case "restart-required": return "Saved: a restart is required to apply the DSN change.";
          case "disabled": return "Sentry is disabled (no DSN set).";
        }
      },
    }),
    makeAiAnalyticsHub({ refreshKbNow: () => kbScheduler.refreshNow() }),
    makeInfraHub({
      vaultReconfigure: async () => { await vaultService.reconfigure(); return "Vault client reloaded."; },
      vaultMigrate: async () => fmtReport(await vaultMigrator.migrate()),
      vaultReverse: async () => fmtReport(await vaultMigrator.reverse()),
      setTemporalEnabled: async (on) => { if (temporalControl.setEnabled) await temporalControl.setEnabled(on); },
      temporalTlsSource: () => temporalControl.tlsSource?.() ?? null,
    }),
    makeAuditBillingHub({
      applyWebhook: async (on) => { if (on) await stripeWebhookHandler.ensureEndpoint(true); else await stripeWebhookHandler.disableEndpoint(); },
      registerWebhook: async () => { const r = await stripeWebhookHandler.ensureEndpoint(true); return r.detail ? `${r.status}: ${r.detail}` : r.status; },
    }),
    makeDisputesHub({
      postizReadSelfTest: () => postizActivity.selfTest(),
      provisionRadar: async () => {
        const rows = await blockService.ensureRadarLists();
        return rows.map((x) => `${x.kind}: ${x.created ? "created" : x.listId ? "exists" : "failed"}${x.error ? ` (${x.error})` : ""}`).join("; ");
      },
    }),
    makeDashboardHub({ resetCredentials: (userId) => dashboardOps.resetCredentials?.(userId) ?? Promise.resolve(0) }),
    makeAccessHub({ listIntercomAdmins }),
    makeBridgeHub({ listTeams: () => intercomClient.listTeams(), listTags: () => intercomClient.listTags() }),
    makeSlaHub({ ruleStore: slaRuleStore }),
    makeAssignmentHub({ listTeams: () => intercomClient.listTeams(), listIntercomAdmins, runSlaNow }),
    makeAutomationHub({
      runInactivityNow,
      listTicketStates: () => replyStateService.listStates(true),
      syncReplyStates: async () => formatReplySyncReport(await replyStateService.syncNow()),
      lastCloseSweep: () => formatCloseSweep(closeStateService.lastSweep()),
    }),
    makeMaintenanceHub({
      resetBridgeData: async () => fmtReport(await intercomStore.resetAll()),
      runSlaNow,
    }),
    makeQueueHub({
      listTeams: () => intercomClient.listTeams(),
      listTags: () => intercomClient.listTags(),
      listTicketTypes: () => intercomClient.listTicketTypes(),
      ...queueOps,
    }),
    makeSupportHub({
      liveSessions: () => supportSessions.countLive(settingsStore.supportDashEpoch()),
      signOutAll: async () => {
        await settingsStore.bumpSupportDashEpoch();
        return supportSessions.deleteAll();
      },
      listPasswords: (offset, limit) => supportCredentials.list(offset, limit),
      resetPassword: (id) => supportAuth.resetPassword(id),
      listLookups: (offset, limit) => supportLookups.list(offset, limit),
      listActions: (offset, limit) => supportActions.list(null, null, offset, limit),
      pageUrl: () => {
        const base = settingsStore.resolvedPublicBaseUrl();
        return base && base.startsWith("https://") ? `${base}${SUPPORT_BASE_PATH}` : null;
      },
    }),
  ];
  const adminPanel = new AdminPanel(settingsStore, adminPanelTokens, adminPanelSessions, guildSnapshot, adminHubs);
  const adminPanelDiscord = new AdminPanelDiscord(settingsStore, adminPanelTokens, adminPanelSessions);
  bot.bindAdminPanel({ panel: adminPanel, discord: adminPanelDiscord });

  // Stripe dashboard (/dashboard): the account-wide web surface replacing
  // /billing over time. Third panel on the panelMount substrate. Standing auth:
  // passkey → passphrase → Discord DM activation, DB-backed 7d/30d sessions;
  // the Discord-minted link + passcode stays as break-glass/bootstrap.
  const dashboardTokens = new DashboardTokens(settingsStore);
  const dashboardCredentials = new CredentialStore(prisma);
  dashboardCredentials.bindVault(vaultService);
  const dashboardDbSessions = new DashboardDbSessions(prisma);
  const dashboardAudit = new DashboardAudit(prisma);
  const dashboardAuth = new StandingDashboardAuth(
    settingsStore,
    dashboardTokens,
    dashboardDbSessions,
    dashboardCredentials,
    dashboardAudit
  );
  dashboardOps.resetCredentials = (userId) => dashboardAuth.resetCredentials(userId);
  // One login for the whole admin surface: the configuration panel accepts a
  // BILLING dashboard session instead of running a second passcode ceremony.
  // Its own token path stays as the bootstrap route for a box whose dashboard
  // is not yet configured.
  adminPanel.bindSharedAuth(
    { authenticate: (cookie) => dashboardAuth.authenticate(cookie) },
    (discordUserId) => bot.homeAdminById(discordUserId)
  );
  const dashboardGateway = new DashboardActionGateway(billingActionService, stripeClient, sessionStore);
  const dashboardStores = { session: sessionStore, dispute: disputeStore, block: blockStore, qol: qolStore, moneyOut: moneyOutStore };
  const dashboardMetrics = new HomeMetrics(stripeClient, settingsStore, disputeStore, moneyOutStore);
  const fraudHuntService = new FraudHuntService(stripeClient, sessionStore);
  const dashboardSections = [
    makeHomeSection({ metrics: dashboardMetrics }),
    makeBalancesSection(),
    makePaymentsSection(),
    makeCustomersSection({ postiz: postizIdentity, emailDelivery, deliveryLog }),
    makeSubscriptionsSection(),
    makeInvoicesSection(),
    makeDisputesSection({
      ratio: ratioEngine,
      evidence: disputeEvidenceService,
      evidencePack: evidencePackBuilder,
      evidenceDocuments: evidenceDocumentStore,
      autoResolveStore,
      autoResolve: autoResolveService,
      templateStore: evidenceTemplateStore,
      events: disputeEvents,
      verdicts: disputeVerdicts,
      moneyOut: moneyOutStore,
      runNow: () => temporalProducers.disputesRunNow(),
    }),
    makeCatalogSection(),
    makeLinksSection(),
    makeQuotesSection(),
    makeApprovalsSection(),
    makeBlocklistSection({ blockService }),
    makeFraudSection({ hunts: fraudHuntService }),
    makePortalSection(),
    makeMetersSection(),
    makeEventsSection(),
    makeWebhooksSection(),
    makeMoneyOutSection(),
    makeReportsSection(),
    makeBookmarksSection(),
    makeSecuritySection({ credentials: dashboardCredentials, sessions: dashboardDbSessions, audit: dashboardAudit }),
  ];
  const dashboard = new Dashboard(settingsStore, dashboardAuth, dashboardSections, {
    stripe: stripeClient,
    settings: settingsStore,
    stores: dashboardStores,
    billing: { actions: billingActionService, gateway: dashboardGateway, moneyOut: moneyOutService },
    search: new GlobalSearch(stripeClient, dashboardStores, postizIdentity),
    metrics: dashboardMetrics,
  });
  const dashboardDiscord = new DashboardDiscord(settingsStore, dashboardTokens, dashboardAuth);
  dashboardAuth.bindNotifier(dashboardDiscord);
  dashboardDiscord.bindClient(bot.client);
  bot.bindDashboard({ panel: dashboard, discord: dashboardDiscord });
  bot.bindQueue(queuePanel);

  // --worker-only: log the Discord client in (activities need it) but skip
  // slash-command registration + the HTTP surface; the Temporal worker always
  // runs. This is the future split-deployment topology.
  const workerOnly = process.argv.includes("--worker-only");
  await bot.start({ workerOnly });

  // The callback server is listening now (bot.start() started it), so the Stripe
  // endpoint can point at a reachable URL. Idempotent + non-fatal.
  if (!workerOnly) {
    stripeWebhookHandler.ensureEndpoint().catch((e) => bootLog.error("stripe webhook registration failed", e));
    // Outcome DMs for support change requests that expired (no event of
    // their own) or whose DM a restart dropped.
    supportDiscord.startSweep();
    // Restore the saved queue list and start its first scan before anyone
    // opens /queue.
    queueData.start();
  }

  // ---- Activity tick-providers (bodies driven by the Temporal loopers) ----

  // Influx gauge snapshot body for the metricsSnapshotWorkflow's snapshotTick.
  // The churn service is passed in so the hour-dampered plan-mix gauge rides
  // the 5-minute snapshot tick rather than needing a looper of its own.
  const snapshotScheduler = new SnapshotScheduler(prisma, settingsStore, subscriptionEventService, () =>
    autoResolveStore.countPending()
  );
  // SLA safety-sweep body (slaSweepWorkflow's slaSweepTick).
  const slaSweeper = new SlaSweeper(intercomClient, intercomStore, settingsStore, slaService, forwarderDetacher);
  // Sentry feedback → Intercom import body (sentryFeedbackWorkflow's tick).
  const sentryFeedbackClient = new SentryFeedbackClient(settingsStore);
  bot.setSentryFeedbackClient(sentryFeedbackClient);
  const sentryFeedbackImporter = new SentryFeedbackImporter(
    sentryFeedbackClient,
    intercomClient,
    sentryFeedbackStore,
    settingsStore
  );
  sentryFeedbackImporter.setAssignmentService(assignmentService);

  // ---- Temporal worker (all background work lives in workflows) ----

  const workerManager = new TemporalWorkerManager(temporalService, resolveBuildId());
  const activities = createActivities({
    settingsStore,
    ticketStore,
    statusService,
    sessionStore,
    auditLogger,
    tierStore,
    intercomStore,
    intercomSync,
    intercomExecutor,
    intercomWebhookHandler,
    slaSweeper,
    slaEnforcer,
    closeStates: closeStateService,
    sentryFeedbackImporter,
    kbScheduler,
    snapshotScheduler,
    stripeWebhookHandler,
    billingCategory,
    disputeMonitor,
    moneyOutService,
    analyticsRebuild,
    analyticsRebuildReporter: (stats, error) => bot.reportAnalyticsRebuild(stats, error),
    deliveryLog,
    vaultMigrator,
    client: bot.client,
    producers: temporalProducers,
  });

  // Worker pause switch (also the /config toggle handler). ON: reconcile
  // looper generations + ensure the baseline singletons BEFORE the worker
  // polls (a stale-generation terminate landing first means a bump deploy
  // never surfaces nondeterminism task failures), then start the worker.
  // OFF: drain the worker; background work pauses (fire-and-forget signals
  // keep landing server-side and process on resume; sync seams fall back to
  // their direct in-process paths).
  const setWorkerActive = async (enabled: boolean): Promise<void> => {
    if (enabled) {
      await temporalProducers.ensureBaseline().catch((e) => bootLog.error("temporal baseline setup failed", e));
      await workerManager.start(activities as unknown as Record<string, unknown>);
      void bot.reportStrandedRuns();
    } else {
      await workerManager.shutdown();
    }
  };
  temporalControl.setEnabled = setWorkerActive;
  temporalControl.tlsSource = () => temporalService.tlsSource();

  bot.bindTemporal({
    producers: temporalProducers,
    service: temporalService,
    workerManager,
    setEnabled: setWorkerActive,
  });

  // Temporal was down during boot (or the worker failed to start): once it
  // recovers, reconcile the baseline and bring the worker up if it should be.
  temporalService.onRecovered(async () => {
    if (!workerOnly && settingsStore.temporalEnabled() && !workerManager.running()) {
      await setWorkerActive(true);
    }
  });

  if (workerOnly) {
    // Worker role only: poll regardless of the pause switch (the flag exists so
    // a future split can run workers while the bot process owns the switch).
    await workerManager.start(activities as unknown as Record<string, unknown>);
    bootLog.info("running in --worker-only mode");
  } else if (settingsStore.temporalEnabled()) {
    try {
      await setWorkerActive(true);
      bootLog.info("temporal worker active", { "temporal.build_id": resolveBuildId() });
    } catch (e) {
      // Running workflow timers continue server-side; producers buffer; the
      // onRecovered hook above starts the worker when Temporal comes back.
      bootLog.error("temporal worker failed to start: background work is paused until it recovers", e);
      void auditLogger.log({
        title: "⏱️ Temporal worker failed to start",
        severity: "warn",
        description:
          "temporalEnabled is on but the worker could not start (Vault certs missing or server unreachable). " +
          "Background processing is paused. It resumes automatically when the connection recovers.",
        fields: [{ name: "Error", value: (e instanceof Error ? e.message : String(e)).slice(0, 1024), inline: false }],
      });
    }
  } else {
    bootLog.warn("temporal worker paused (temporalEnabled off): background work does not run until it is re-enabled");
  }

  // One-time agent-rip migration, Discord phase: lock+archive currently-
  // resolved threads and strip legacy title emojis. Fire-and-forget, paced,
  // idempotent; only the interactive process runs it (a split worker process
  // must not double-rename). Stamps agentRipMigratedAt when done.
  if (!workerOnly && !ripPhase1.migrated) {
    const ripMigration = new AgentRipMigration(prisma, settingsStore, bot.client, auditLogger);
    void ripMigration
      .runDiscordPhase(ripPhase1.tagsFlipped)
      .catch((e) => bootLog.error("agent-rip Discord migration failed: retried next boot", e));
  }

  // Graceful shutdown
  const shutdown = async () => {
    bootLog.info("shutting down");
    // Drain in-flight activities before tearing down the Discord client and
    // Prisma: activities use both.
    await workerManager.shutdown(15_000);
    await temporalService.shutdown();
    vaultService.stop();
    bot.client.destroy();
    // Flush the buffered Influx points before the DB/Sentry teardown.
    await shutdownInflux(2000);
    // The queue's latest list, so the next boot starts from it.
    await queueData.saveNow();
    await prisma.$disconnect();
    // Flush buffered events/spans/logs before the process dies.
    await shutdownSentry(2000);
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch(async (err) => {
  // Raw stderr (not console.*): the console bridge would double-capture, and
  // captureFatal below already reports + flushes the exception when Sentry is up.
  process.stderr.write(`Fatal error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  await captureFatal(err);
  process.exit(1);
});
