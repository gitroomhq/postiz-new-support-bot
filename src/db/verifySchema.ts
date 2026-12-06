import { PrismaClient } from "../generated/prisma/client";
import * as Sentry from "@sentry/node";
import { log } from "../util/logger";

const schemaLog = log.child("schema");

// Expected columns per table (DB table name → column names), hand-maintained to
// mirror prisma/schema.prisma + src/db/ensureSchema.ts. This is the third place a
// reviewer touches when adding a Prisma field, and that is the point: a column
// listed here but MISSING from the live database means an ensureSchema mirror was
// forgotten, which would break the no-CLI deploy at runtime. The check runs after
// ensureSchema on boot and is non-fatal by default (see verifySchema).
export const EXPECTED_COLUMNS: Record<string, string[]> = {
  user_sessions: ["id", "discordUserId", "accessToken", "postizUserId", "stripeCustomerId", "authenticatedAt", "updatedAt"],
  billing_actions: ["id", "discordUserId", "stripeInvoiceId", "action", "createdAt"],
  pending_charge_reviews: [
    "id", "threadId", "chargeId", "subscriptionId", "customerId", "amount", "currency", "reason", "status",
    "reviewerId", "resolvedAt", "createdAt",
  ],
  billing_approvals: [
    "id", "actionKey", "paramsJson", "summary", "conversationId", "origin", "ticketThreadId", "stripeCustomerId",
    "requestedById", "requestedByName", "status", "reviewerId", "reviewerName", "claimedAt", "resultText",
    "errorText", "reviewNote", "notifiedAt", "expiresAt", "resolvedAt", "createdAt",
  ],
  pending_auths: ["id", "state", "discordUserId", "channelId", "interactionToken", "createdAt"],
  dashboard_credentials: [
    "id", "discordUserId", "kind", "label", "credentialId", "publicKey", "signCount", "transports", "backupState",
    "secretEnc", "lastUsedStep", "hash", "trusted", "createdAt", "lastUsedAt", "revokedAt",
  ],
  dashboard_sessions: [
    "id", "discordUserId", "adminName", "epoch", "state", "authMethod", "credentialIdUsed", "activationCode",
    "activationAttempts", "uaFirst", "ipFirst", "ipLast", "stepUpAt", "createdAt", "lastSeenAt", "absoluteExpiresAt",
    "revokedAt", "email", "refreshToken", "role", "lastVerifiedAt", "areas",
  ],
  dashboard_audit_log: [
    "id", "at", "actorId", "actorName", "kind", "action", "targetId", "summary", "outcome", "ip", "sessionIdHash",
  ],
  bot_settings: [
    "id", "threadsChannelId", "supportRoleId", "githubRepo", "aiSolveEnabled", "aiCommandsEnabled", "backfillDone",
    "reportChannelId", "reportEnabled", "reportIntervalHours", "reportHour", "reportMinute", "reportTimezone",
    "reportLastRunAt", "reportLastSnapshot", "overdueThresholdDays", "maxOpenTicketsPerUser", "ticketCooldownMinutes",
    "ticketBlockRoleIds",
    "billingAuditChannelId", "refundMaxAmount", "refundMaxAmountCurrency", "refundMaxPer24h", "refundMinMemberAgeDays",
    "allowedPriceIds", "auditLogChannelId", "intercomMode", "intercomRegion", "intercomAccessToken",
    "intercomClientSecret", "intercomAdminId", "intercomOperatorAdminId", "intercomTicketTypeMap", "intercomTeamId",
    "intercomSnoozeStatusTagId", "intercomLastInboundAt", "intercomModeChangedAt", "sentryDsn", "sentryEnvironment", "sentryTracesSampleRate", "sentryProfilesSampleRate",
    "sentryLogsEnabled", "sentryDebug", "sentrySendDefaultPii", "sentryAiRecordContent",
    "sentryReadEnabled", "sentryReadToken", "sentryOrgSlug", "sentryProjectSlug", "sentryReadRegion",
    "sentryFeedbackTeamId", "sentryFeedbackWatermarkAt", "sentryFeedbackLastSyncAt", "sentryWebhookSecret",
    "sentryFeedbackTicketTypeId", "sentryFeedbackLastAttemptAt", "sentryFeedbackLastError",
    "postizLookupEnabled", "postizBaseUrl", "postizApiKey", "resendEnabled", "resendApiKey",
    "resendWebhookId", "resendWebhookSecret", "resendBackfillAt", "resendBackfillStatus",
    "forwardConvertEnabled", "forwardConvertTagName", "forwardConvertCloseNote", "forwardConvertExtraEmails",
    "forwardDetachForwarder",
    "aiModel", "aiModelLight",
    "aiEffortAsk", "aiEffortCause", "aiMaxBudgetUsdAsk", "aiMaxBudgetUsdCause", "aiPostizPrefetchEnabled",
    "aiPreviousRunsEnabled",
    "kbRefreshEnabled", "kbRefreshIntervalHours", "kbLastRefreshAt", "refundMaxPer24hPerUser", "stripeWebhookEnabled",
    "stripeWebhookEndpointId", "stripeWebhookSecret", "stripeSecretKey", "publicBaseUrl",
    "influxEnabled", "influxUrl", "influxOrg", "influxBucket", "influxToken",
    "analyticsRebuildPhase", "analyticsRebuildStartedAt", "analyticsRebuildDoneAt",
    "analyticsRebuildStatsJson",
    "moneyOutEnrichEnabled", "subscriptionEventsEnabled", "subscriptionReplayDoneAt",
    "scoringEnabled", "scoringIntervalHours", "scoringModel", "scoringMaxTicketsPerBatch",
    "scoringMaxBudgetUsdPerDay", "scoringLastRunAt", "scoringBackfillPending",
    "scoringEscalationEnabled", "scoringEscalationModel", "scoringEscalationIntervalHours",
    "scoringEscalationMaxTicketsPerBatch", "scoringEscalationLastRunAt",
    "vaultEnabled", "vaultAddr", "vaultToken", "vaultKvMount", "vaultKvBasePath",
    "vaultTransitMount", "vaultTransitKey", "vaultMigratedAt",
    "temporalEnabled", "temporalAddress", "temporalNamespace", "temporalTaskQueue",
    "temporalDeploymentName", "temporalTlsEnabled", "temporalTlsServerName", "temporalImportDoneAt",
    "disputeAutoCancelSub", "disputeAutoBlock", "disputeAutoAttachReceipt", "disputeReminderDays",
    "disputeRatioWarnPct", "disputeRatioCriticalPct", "disputeRatioLastLevel",
    "disputeUrgentHours", "disputeUrgentRoleId", "disputeBackfillDoneAt",
    "disputeResolveMode", "disputeAutoResolveEfw", "disputeAutoResolveMaxUsdMinor",
    "disputeAutoResolveVetoMinutes", "disputeAutoResolveRepeatDays", "disputeAutoResolveReasons",
    "disputeReconcileAt",
    "disputeEvidenceMode", "disputeAutoSubmitHours",
    "disputeAutoSubmitMinScore", "disputeAutoSubmitMaxMinor", "disputeTemplateIntercomEnabled",
    "disputeVerdictMinScore", "disputeBacktestRequestedAt",
    "moneyOutEnabled", "moneyOutSweepAt", "moneyOutBackfillDoneAt",
    "radarListCardId", "radarListEmailId", "radarListCustomerId", "radarListIpId",
    "inactivityEnabled", "inactivityAgentWaitDays", "inactivityCustomerWaitDays", "inactivityNagsBeforeClose",
    "inactivityNagText", "inactivityAgentNoteText", "replyStateEnabled", "replyStateCustomerStateId",
    "resolveOnCloseEnabled", "resolveOnCloseStateId", "resolveOnCloseBackfilledAt", "refundMaxChargeAgeDays",
    "agentRipMigratedAt", "intercomPanelAdminsJson", "billingActionLevelsJson", "dashboardEnabled", "dashboardEpoch",
    "authentikIssuer", "authentikClientId", "authentikClientSecret", "authentikGroupSupport", "authentikGroupQueue",
    "authentikGroupAdmin", "authentikGroupOperator",
    "supportDashEnabled", "supportDashEpoch", "supportDashApproval",
    "queueEnabled", "queueEpoch", "queueFinCountsAsReply",
    "queueNotesCountAsReply", "queueExclusionsJson",
    "slaEnabled", "slaNativeEnabled", "slaDefaultTarget", "slaAttributeName", "slaTargetsJson", "slaNoteKickEnabled", "slaNoteAdminId",
    "slaStatusAttributeName", "slaBreachTagName", "slaWarnPct", "slaNagRepeatMins", "slaNagNoteText",
    "officeHoursEnabled", "officeHoursJson",
    "assignEnabled", "assignExcludedAdminsJson", "assignRotationCursorsJson", "teamSettingsJson",
    "updatedAt",
  ],
  status_tags: [
    "id", "emoji", "label", "isInitial", "closesThread", "reminderEnabled", "reminderDays", "reminderTarget",
    "autoCloseAfter", "reminderTextCustomer", "reminderTextSupport", "reminderRepeatDays", "autoCloseMessage",
    "sortOrder", "isCustomerReplyTarget", "intercomTicketStateId",
  ],
  tickets: [
    "id", "threadId", "channelId", "customerId", "customerDisplayName", "categoryId", "statusTagId", "prevStatusTagId",
    "escalationTierId", "lastStatusChangeAt", "lastReminderAt", "reminderCount", "remindersPaused", "closed", "closedAt",
    "recloseAt", "question", "aiAnswer", "firstResponseAt", "csatScore", "csatComment", "csatPromptedAt", "csatRatedAt",
    "createdAt", "intercomExempt", "intercomExemptLiftedAt",
    "postizUserId", "postizOrgId", "postizTier", "postizRole", "postizLinkedAt", "blockClosedAt",
  ],
  ticket_notes: ["id", "ticketThreadId", "authorId", "authorName", "text", "createdAt"],
  ticket_tag_changes: [
    "id", "ticketThreadId", "kind", "fromEmoji", "fromLabel", "toEmoji", "toLabel", "actorId", "actorName", "createdAt",
  ],
  escalation_tiers: ["id", "name", "roleId", "position", "createdAt"],
  canned_responses: ["id", "name", "content", "ownerId", "createdAt"],
  intercom_links: [
    "id", "ticketThreadId", "contactId", "contactExternalId", "conversationId", "ticketId", "agentWarnedAt",
    "lastSyncedStateId", "lastSyncedOpen", "lastTagsJson", "lastAssigneeId", "createdAt",
  ],
  intercom_echo_parts: ["id", "kind", "partId", "ticketThreadId", "confirmed", "createdAt"],
  intercom_pending_posts: ["id", "ticketThreadId", "kind", "bodyHash", "createdAt"],
  intercom_sync_failures: ["ticketThreadId", "eventType", "error", "attempts", "failedAt"],
  intercom_message_maps: [
    "id", "ticketThreadId", "direction", "discordMessageId", "partId", "via", "redactedAt", "createdAt",
  ],
  intercom_sweep_state: [
    "id", "kind", "lastAgentRemindedAt", "customerNagCount", "lastCustomerNagAt", "sweepClosedAt", "updatedAt",
  ],
  intercom_reply_states: [
    "ticketId", "conversationId", "threadId", "baseStateId", "baseCategory", "baseTagId", "enteredAt",
  ],
  stripe_webhook_events: ["id", "type", "createdAt"],
  stripe_disputes: [
    "id", "chargeId", "paymentIntentId", "customerId", "amount", "currency", "reason", "status",
    "evidenceDueBy", "evidenceDraft", "evidenceFinal", "evidenceSubmittedAt", "lastReminderAt",
    "lastUrgentReminderAt", "disputeCreatedAt", "closedAt", "createdAt", "updatedAt",
    "planTier", "planPeriod", "cardBrand", "cardFunding", "cardCountry", "networkReason", "tenure",
    "evidenceAutoStagedAt", "evidenceAutoScore", "evidenceTemplateVersion", "evidenceAutoFields",
    "evidenceTouchedAt", "evidenceTouchedBy", "evidenceAutoSubmitAt", "evidenceAutoOptOut",
    "closedAtEstimated", "closedAtSource", "usdMinor", "fxRate",
    "verdict", "verdictDecisive", "verdictSignals", "verdictComplete", "verdictVersion", "verdictSource",
    "verdictAt", "verdictOverride", "verdictOverrideBy", "verdictOverrideReason", "verdictOverrideAt",
  ],
  stripe_money_out: [
    "id", "kind", "bucket", "category", "amountMinor", "feeMinor", "netMinor", "currency", "source",
    "reason", "stripeObjectId", "chargeId", "customerId", "occurredAt", "createdAt", "updatedAt",
    "planTier", "planPeriod", "cardBrand", "cardFunding", "cardCountry", "refundReason", "refundKind",
    "chargeAge", "tenure", "networkReason", "surface",
    "usdMinor", "feeUsdMinor", "netUsdMinor", "fxRate", "fxRatesAt", "invoiceId",
    "retiredAt", "retiredReason", "segmentsResolvedAt",
  ],
  stripe_subscription_events: [
    "id", "subscriptionId", "customerId", "event", "planTier", "planPeriod", "fromTier", "fromPeriod",
    "currency", "mrrMinor", "mrrDeltaMinor", "mrrAtRiskMinor", "churnType", "cancelReason",
    "cancelFeedback", "comment", "cardCountry", "source", "occurredAt", "createdAt",
    "mrrDeltaUsdMinor", "mrrAtRiskUsdMinor", "fxRate",
  ],
  blocked_entities: [
    "id", "kind", "value", "reason", "source", "actorId", "actorName", "customerId", "disputeId",
    "radarItemId", "createdAt",
  ],
  billing_notes: ["id", "objectType", "objectId", "authorId", "authorName", "text", "createdAt"],
  billing_bookmarks: ["id", "objectType", "objectId", "label", "addedById", "addedByName", "createdAt"],
  dispute_watches: ["id", "disputeId", "userId", "createdAt"],
  dispute_events: ["id", "disputeId", "at", "kind", "actorId", "actorName", "summary", "detail"],
  dispute_evidence_templates: [
    "id", "reason", "fieldKey", "body", "enabled", "updatedById", "updatedByName", "createdAt", "updatedAt",
  ],
  dispute_evidence_documents: [
    "slot", "stripeFileId", "fileName", "sizeBytes", "contentType", "uploadedById", "uploadedByName", "uploadedAt",
  ],
  dispute_auto_resolves: [
    "id", "stage", "sourceId", "disputeId", "chargeId", "customerId", "amountMinor", "currency",
    "usdMinor", "reason", "state", "guardrail", "fireAt", "alertedAt", "alertChannelId",
    "alertMessageId", "vetoedById", "vetoedByName", "vetoedAt", "executedAt", "refundId",
    "subsCancelledAt", "intercomNotedAt", "attempts", "lastError", "createdAt", "updatedAt",
    "blockedAt", "failedAt",
  ],
  sentry_feedback_imports: [
    "id", "sentryIssueId", "sentryShortId", "projectSlug", "status", "contactEmail", "contactName",
    "intercomContactId", "intercomConversationId", "intercomTicketId", "pageUrl", "feedbackAt", "importedAt",
    "postizUserId", "postizOrgId", "stripeCustomerId", "retriedAt", "attempts", "lastError",
  ],
  resend_emails: [
    "id", "recipient", "fromAddress", "subject", "category", "sentAt", "lastEvent", "lastEventAt", "detail", "source",
    "updatedAt",
  ],
  resend_email_events: ["id", "emailId", "type", "occurredAt", "detail"],
  postiz_org_links: ["id", "orgId", "stripeCustomerId", "firstSeenAt", "lastSeenAt", "observations"],
  postiz_credit_resets: [
    "id", "orgId", "orgName", "creditType", "email", "restored", "actorId", "actorName", "conversationId", "createdAt",
  ],
  queue_sessions: [
    "id", "adminId", "adminName", "epoch", "uaFirst", "ipFirst", "ipLast", "createdAt", "lastSeenAt", "lastVerifiedAt",
    "absoluteExpiresAt", "email", "refreshToken", "areas",
  ],
  queue_cache: ["id", "data", "savedAt"],
  support_credentials: ["discordUserId", "name", "passwordHash", "createdAt", "updatedAt", "lastLoginAt"],
  support_sessions: [
    "id", "discordUserId", "name", "epoch", "uaFirst", "ipFirst", "ipLast", "createdAt", "lastSeenAt", "lastVerifiedAt",
    "absoluteExpiresAt", "email", "refreshToken", "areas",
  ],
  support_lookups: ["id", "discordUserId", "actorName", "customerId", "customerName", "via", "createdAt"],
  support_actions: [
    "id", "discordUserId", "actorName", "customerId", "customerName", "kind", "summary", "status", "outcome", "approvalId",
    "reason", "intercomRef", "createdAt", "updatedAt",
  ],
  queue_resolutions: [
    "conversationId", "untilReply", "lastContactAt", "note", "title", "ticketNumber", "customer", "resolvedById",
    "resolvedByName", "resolvedAt",
  ],
  forwarded_email_converts: [
    "id", "originalConversationId", "newConversationId", "forwarderAdminId", "forwarderEmail", "customerEmail",
    "customerName", "intercomContactId", "contactRole", "trigger", "actorLabel", "attachmentsCount",
    "attachmentsReuploaded", "convertedAt",
  ],
  ai_runs: [
    "id", "agentName", "kind", "source", "model", "outcome", "sessionId", "batchId", "numTurns", "durationMs",
    "inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens", "costUsd", "toolCalls", "toolErrors",
    "createdAt",
  ],
  ticket_ai_runs: [
    "id", "ticketThreadId", "subcommand", "input", "result", "invokerId", "invokerName", "model", "createdAt",
  ],
  ticket_scores: [
    "id", "ticketThreadId", "status", "attempts", "batchId", "model", "cxScore", "cxRationale", "sentimentStart",
    "sentimentEnd", "agentTone", "agentClarity", "agentCorrectness", "resolution", "fcr", "escalationNeeded", "topic",
    "rootCause", "summary", "staffScores", "staffNames", "escalated", "escalationReason", "customerMessages",
    "transcriptChars", "inputTokens", "outputTokens", "costUsd", "error", "scoredAt", "createdAt",
  ],
  scoring_batches: [
    "id", "anthropicBatchId", "status", "purpose", "model", "requestCount", "succeededCount", "erroredCount",
    "expiredCount", "escalatedCount", "costUsd", "submittedAt", "endedAt",
  ],
  sla_rules: ["id", "name", "enabled", "position", "conditions", "expression", "target", "createdAt", "updatedAt"],
  sla_states: [
    "id", "kind", "conversationId", "lastTarget", "lastWrittenTarget", "lastRuleId", "lastEvaluatedAt",
    "lastWriteError", "lastKickPartId", "pinnedTarget", "pinnedById", "pinnedByName", "pinnedAt", "updatedAt",
    "frHumanReplyAt", "frVerifyNoneAt", "frWarnedAt", "frBreachedAt", "frLastNaggedAt", "nrCycleAnchor", "nrWarnedAt",
    "nrBreachedAt", "nrLastNaggedAt", "resWarnedAt", "resBreachedAt", "lastStatusWritten", "breachTagged", "lastEnforcedAt",
  ],
};

export interface VerifySchemaOptions {
  // strict throws on drift (dev/CI: prod can't set the env var, so it can never
  // brick a deploy). Default (non-strict) only warns + reports to Sentry.
  strict?: boolean;
}

// Compares the live database columns against EXPECTED_COLUMNS and surfaces any
// column the code expects but the DB lacks (the dangerous "forgot to mirror in
// ensureSchema" drift). Read-only; safe to run on every boot.
export async function verifySchema(prisma: PrismaClient, opts: VerifySchemaOptions = {}): Promise<void> {
  const rows = await prisma.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()"
  );
  const actual = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!actual.has(r.table_name)) actual.set(r.table_name, new Set());
    actual.get(r.table_name)!.add(r.column_name);
  }

  const problems: string[] = [];
  for (const [table, cols] of Object.entries(EXPECTED_COLUMNS)) {
    const present = actual.get(table);
    if (!present) {
      problems.push(`table "${table}" is missing`);
      continue;
    }
    const missing = cols.filter((c) => !present.has(c));
    if (missing.length) problems.push(`"${table}" missing: ${missing.join(", ")}`);
  }

  if (problems.length === 0) {
    schemaLog.info("schema.verified", { "schema.tables_checked": Object.keys(EXPECTED_COLUMNS).length });
    return;
  }

  const summary = problems.join("; ");
  schemaLog.warn("schema.drift.detected", { "schema.problems": summary });
  Sentry.captureMessage(`schema drift detected: ${summary}`, "warning");
  if (opts.strict) {
    throw new Error(`Schema drift detected (strict mode): ${summary}`);
  }
}
