import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  StringSelectMenuBuilder,
  TextChannel,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type ThreadChannel,
  ModalBuilder,
} from "discord.js";
import { BaseCategory, TicketContext } from "./BaseCategory";
import { embed as makeEmbed, COLORS } from "../util/embeds";
import { StripeClient } from "../bot/StripeClient";
import { SessionStore } from "../auth/SessionStore";
import { SettingsStore } from "../config/SettingsStore";
import { StatusService } from "../bot/StatusService";
import { TicketStore } from "../bot/TicketStore";
import { AuditLogger } from "../bot/AuditLogger";
import { EscalationTierStore } from "../config/EscalationTierStore";
import { BlockStore } from "../bot/billing/BlockStore";
import { RefundCoreService } from "../bot/billing/RefundCoreService";
import { log } from "../util/logger";
import { metricCount } from "../util/instrument";
import { exportBillingEvent } from "../metrics/MetricsExporter";
import type { TemporalProducers } from "../temporal/producers";
import type { RefundOutcome, RefundWorkflowInput } from "../temporal/types";

const billingLog = log.child("billing");

const DAY_MS = 24 * 60 * 60 * 1000;

export class BillingCategory extends BaseCategory {
  readonly id = "billing";
  readonly label = "Billing";
  readonly emoji = "💳";
  readonly description = "Questions about billing and subscriptions";

  constructor(
    private stripeClient: StripeClient,
    private sessionStore: SessionStore,
    private settingsStore: SettingsStore,
    private statusService: StatusService,
    private ticketStore: TicketStore,
    private audit: AuditLogger,
    private tierStore: EscalationTierStore,
    private blockStore: BlockStore,
    private refundCore: RefundCoreService
  ) {
    super();
  }

  // Temporal seam forwarding: the refund core moved to RefundCoreService (so
  // the Intercom canvas/panel shares the exact same path); the seam call site
  // in index.ts stays untouched.
  setTemporalProducers(producers: TemporalProducers): void {
    this.refundCore.setTemporalProducers(producers);
  }

  // Routes the refund core through Temporal when active (null result =
  // Temporal unreachable → run in-process, exactly the legacy behavior).
  private async runRefundCore(input: RefundWorkflowInput): Promise<RefundOutcome> {
    return this.refundCore.run(input);
  }

  // One-line delegate so the Temporal activity wiring (activities/index.ts →
  // billingCategory.executeRefundCore) stays untouched.
  async executeRefundCore(input: RefundWorkflowInput): Promise<RefundOutcome> {
    return this.refundCore.executeRefundCore(input);
  }

  // Staff role for the blocked-charge review ping: the ONE surviving Discord
  // staff ping: refund tickets are Discord-only until the customer types
  // (flipRefundTicket), and the mention is also what pulls staff into the
  // private thread so /charge works.
  private staffPingRoleFor(): string | null {
    return this.tierStore.newTicketRoleId(this.settingsStore.supportRoleId());
  }

  protected getInputLabel(): string {
    return "What's your billing question?";
  }

  protected getInputPlaceholder(): string {
    return "e.g. How do I upgrade my plan? I was charged twice...";
  }

  override async handleButtonPress(interaction: { showModal: (modal: ModalBuilder) => Promise<void> }): Promise<boolean> {
    // Cast to the actual interaction type to access reply()
    const selectInteraction = interaction as unknown as StringSelectMenuInteraction;

    const menu = new StringSelectMenuBuilder()
      .setCustomId("billing_suboption")
      .setPlaceholder("What do you need help with?")
      .addOptions([
        {
          label: "Refund & Cancel Subscription",
          value: "refund",
          description: "Request a refund and cancel your subscription",
          emoji: "💰",
        },
        {
          label: "Other Billing Question",
          value: "other",
          description: "Ask a general billing question",
          emoji: "❓",
        },
      ]);

    const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu);
    await selectInteraction.reply({ components: [row], flags: 64 });
    return true;
  }

  async handleBillingSubOption(
    interaction: StringSelectMenuInteraction,
    threadsChannel: TextChannel,
    ctx: TicketContext
  ): Promise<void> {
    const value = interaction.values[0];

    if (value === "other") {
      await interaction.showModal(this.buildModal());
      return;
    }

    if (value === "refund") {
      await this.handleRefundRequest(interaction, threadsChannel, ctx);
    }
  }

  private async handleRefundRequest(
    interaction: StringSelectMenuInteraction,
    threadsChannel: TextChannel,
    ctx: TicketContext
  ): Promise<void> {
    await interaction.deferReply({ flags: 64 });

    const blockReason = await ctx.guardTicketCreate(interaction.user.id, interaction.guild);
    if (blockReason) {
      await interaction.editReply({ embeds: [makeEmbed(blockReason, COLORS.warn)] });
      return;
    }

    const session = await this.sessionStore.getSession(interaction.user.id);
    if (!session?.stripeCustomerId) {
      await interaction.editReply({
        embeds: [makeEmbed("No Stripe account linked to your profile. Please contact support directly.", COLORS.danger)],
      });
      return;
    }

    try {
      const invoice = await this.stripeClient.getLastSubscriptionCharge(session.stripeCustomerId);

      if (!invoice) {
        await interaction.editReply({
          embeds: [
            makeEmbed(
              "No recent subscription charge found in the last month. If you believe this is an error, please contact support directly.",
              COLORS.warn
            ),
          ],
        });
        return;
      }

      // Check if this charge was already refunded/discounted
      if (await this.sessionStore.hasBillingAction(invoice.chargeId)) {
        await interaction.editReply({
          embeds: [
            makeEmbed(
              "This invoice has already been processed for a refund or discount. Please contact support directly for further assistance.",
              COLORS.warn
            ),
          ],
        });
        return;
      }

      // Create a private thread for this refund conversation. Truncation
      // (100-char thread-name cap) may only eat into the display name; the
      // trailing suffix stays intact, mirroring BaseCategory's ticket titles.
      const refundSuffix = " — Refund Request";
      const thread = await threadsChannel.threads.create({
        name: `${interaction.user.displayName.slice(0, 100 - refundSuffix.length)}${refundSuffix}`,
        type: ChannelType.PrivateThread,
        invitable: false,
      });

      await thread.members.add(interaction.user.id);
      // intercomExempt: refund threads start Discord-only (self-service +
      // /charge) and flip to mirrored when the customer sends a typed message
      // (the exact question string doubles as the legacy-ticket match in
      // ensureSchema's backfill AND the flip trigger predicate, so keep them
      // in sync).
      await ctx.onTicketCreated(thread, interaction.user.id, interaction.user.displayName, "Refund request", {
        intercomExempt: true,
      });

      await interaction.editReply({
        embeds: [makeEmbed(`Your refund request thread has been created: ${thread}`, COLORS.success)],
      });

      const amount = this.stripeClient.formatAmount(invoice.amountPaid, invoice.currency);
      const date = invoice.created.toLocaleDateString("en-US", {
        year: "numeric",
        month: "long",
        day: "numeric",
      });

      // The retention offer is only shown to customers it actually applies to
      // (see checkDiscountEligibility). Everyone else goes straight to the
      // refund path, where the guardrails decide self-service versus a human.
      const discountBlocked = await this.checkDiscountEligibility(invoice.subscriptionId, interaction.user.id);

      const invoiceEmbed = new EmbedBuilder()
        .setTitle("Subscription Charge Found")
        .setDescription(
          `We found your most recent subscription charge:\n\n` +
          `**Amount:** ${amount}\n` +
          `**Date:** ${date}\n\n` +
          (discountBlocked
            ? `Would you like to proceed with a refund and cancel your subscription?`
            : `Before processing a refund and cancelling your subscription, we'd like to offer you **50% off your next month** instead. Would you like that?`)
        )
        .setColor(0x5865f2);

      const declineButton = new ButtonBuilder()
        .setCustomId(`bill_disc_no:${interaction.user.id}:${invoice.chargeId}:${invoice.subscriptionId}`)
        .setLabel(discountBlocked ? "Refund & cancel" : "No thanks, refund & cancel")
        .setEmoji("💰")
        .setStyle(ButtonStyle.Danger);

      const buttons = discountBlocked
        ? [declineButton]
        : [
            new ButtonBuilder()
              .setCustomId(`bill_disc_ok:${interaction.user.id}:${invoice.subscriptionId}:${invoice.chargeId}`)
              .setLabel("Yes, 50% off next month")
              .setEmoji("✅")
              .setStyle(ButtonStyle.Success),
            declineButton,
          ];
      if (discountBlocked) {
        billingLog.info("billing.discount.not_offered", {
          "stripe.charge_id": invoice.chargeId,
          "stripe.subscription_id": invoice.subscriptionId,
          "discount.reason": discountBlocked,
          "discord.user_id": interaction.user.id,
        });
      }

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons);

      await thread.send({ embeds: [invoiceEmbed], components: [row] });
    } catch (error) {
      billingLog.error("billing lookup failed", error, { "discord.user_id": interaction.user.id });
      await interaction.editReply({
        embeds: [makeEmbed("Something went wrong while looking up your billing information. Please try again later.", COLORS.danger)],
      });
    }
  }

  async handleAcceptDiscount(interaction: ButtonInteraction): Promise<void> {
    const parts = interaction.customId.split(":");
    const subscriptionId = parts[2];
    const chargeId = parts[3];

    await interaction.deferReply();

    // Re-checked here, not just when the button was rendered: the ids ride in
    // the component custom_id, and the subscription can have changed state
    // between the offer and the click. Everything below runs BEFORE the claim,
    // because a claim consumes the charge and a refusal after it would strand
    // the customer with neither discount nor refund.
    const invokerCustomerId = (await this.sessionStore.getSession(interaction.user.id))?.stripeCustomerId ?? null;
    let subCustomerId: string | null = null;
    try {
      subCustomerId = (await this.stripeClient.getSubscriptionBillingContext(subscriptionId))?.customerId ?? null;
    } catch {
      subCustomerId = null;
    }
    // Ownership gate, same standard as the refund path: the subscription must
    // belong to the invoker's own linked Stripe customer.
    if (!invokerCustomerId || !subCustomerId || subCustomerId !== invokerCustomerId) {
      billingLog.warn("billing.discount.ownership_mismatch", {
        "stripe.subscription_id": subscriptionId,
        "discord.user_id": interaction.user.id,
      });
      await this.disableButtons(interaction);
      await interaction.editReply({
        embeds: [makeEmbed("This subscription can't be matched to your account. A support agent will take a look.", COLORS.warn)],
      });
      return;
    }

    // Once per customer: the eligibility check (which reads the discount
    // history) and the apply run under the per-customer claim, so two offers
    // accepted at once cannot both pass it.
    if (!(await this.sessionStore.claimSelfServiceAction(invokerCustomerId, interaction.user.id))) {
      await interaction.editReply({
        embeds: [makeEmbed("Another request for your account is being processed. Please try again in a few minutes.", COLORS.warn)],
      });
      return;
    }
    try {
      const ineligible = await this.checkDiscountEligibility(subscriptionId, interaction.user.id);
      if (ineligible) {
        billingLog.warn("billing.discount.refused", {
          "stripe.subscription_id": subscriptionId,
          "discount.reason": ineligible,
          "discord.user_id": interaction.user.id,
        });
        await this.disableButtons(interaction);
        await interaction.editReply({
          embeds: [
            makeEmbed(
              "This offer isn't available on your current subscription. A support agent will take a look at your request.",
              COLORS.warn
            ),
          ],
        });
        return;
      }

      // Claim the charge BEFORE calling Stripe: the unique index on the billing-action row
      // is the lock, so a second confirm (even from a parallel refund thread) loses here.
      if (!(await this.sessionStore.claimBillingAction(interaction.user.id, chargeId, "discount"))) {
        await this.disableButtons(interaction);
        await interaction.editReply({
          embeds: [makeEmbed("This charge has already been processed for a refund or discount.", COLORS.warn)],
        });
        return;
      }

      try {
        const couponId = this.stripeClient.retentionCouponId();
        if (!couponId) throw new Error("no retention coupon is configured");
        await this.stripeClient.applyDiscountCoupon(subscriptionId, couponId, `discount-${chargeId}`);
      } catch (error) {
        billingLog.error("discount apply failed", error, {
          "stripe.charge_id": chargeId,
          "stripe.subscription_id": subscriptionId,
        });
        // Release the lock so the customer can retry; the idempotency key makes a
        // succeeded-at-Stripe retry safe.
        await this.sessionStore.releaseBillingAction(chargeId).catch(() => {});
        await interaction.editReply({
          embeds: [makeEmbed("Failed to apply the discount. Please contact support directly.", COLORS.danger)],
        });
        return;
      }

      billingLog.info("billing.discount.applied", {
        "stripe.charge_id": chargeId,
        "stripe.subscription_id": subscriptionId,
        "discord.user_id": interaction.user.id,
      });
      exportBillingEvent({ event: "discount", chargeId, threadId: interaction.channel?.isThread() ? interaction.channelId : null });

      await this.disableButtons(interaction);

      const embed = new EmbedBuilder()
        .setTitle("Discount Applied!")
        .setDescription("A **50% discount** has been applied to your next billing cycle. Thank you for staying with us!")
        .setColor(0x57f287);

      await interaction.editReply({ embeds: [embed] });

      await this.notifyBillingAudit(interaction, {
        action: "Discount",
        outcome: "50% discount applied to the next billing cycle",
        amountText: "50% off next cycle",
        chargeId,
        customerId: interaction.user.id,
      });

      await this.closeTicketThread(interaction);
    } finally {
      await this.sessionStore.releaseSelfServiceAction(invokerCustomerId).catch((e) =>
        billingLog.error("self-service claim release failed", e, { "stripe.charge_id": chargeId })
      );
    }
  }

  async handleDeclineDiscount(interaction: ButtonInteraction): Promise<void> {
    const parts = interaction.customId.split(":");
    const chargeId = parts[2];
    const subscriptionId = parts[3] || "";

    await this.disableButtons(interaction);

    const confirmButton = new ButtonBuilder()
      .setCustomId(`bill_ref_ok:${interaction.user.id}:${chargeId}:${subscriptionId}`)
      .setLabel("Yes, process my refund and cancel my subscription")
      .setStyle(ButtonStyle.Danger);

    const cancelButton = new ButtonBuilder()
      .setCustomId(`bill_ref_no:${interaction.user.id}`)
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Secondary);

    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(confirmButton, cancelButton);

    await interaction.reply({
      embeds: [
        makeEmbed(
          "Are you sure you want to proceed with the refund and cancel your subscription? This action cannot be undone.",
          COLORS.warn
        ),
      ],
      components: [row],
    });
  }

  async handleConfirmRefund(interaction: ButtonInteraction): Promise<void> {
    const parts = interaction.customId.split(":");
    const chargeId = parts[2];
    const subscriptionId = parts[3] || "";

    await interaction.deferReply();

    // Fresh charge state: drives the amount/age guardrails and catches already-refunded charges.
    let charge: { amount: number; currency: string; refunded: boolean; created: Date; customerId: string | null };
    try {
      charge = await this.stripeClient.getChargeAmount(chargeId);
    } catch (error) {
      billingLog.error("charge lookup failed", error, { "stripe.charge_id": chargeId });
      await interaction.editReply({
        embeds: [makeEmbed("Something went wrong while looking up your charge. Please try again later.", COLORS.danger)],
      });
      return;
    }

    if (charge.refunded) {
      await this.disableConfirmButtons(interaction);
      await interaction.editReply({ embeds: [makeEmbed("This charge has already been refunded.", COLORS.warn)] });
      return;
    }

    // Ownership gate: the charge must belong to the invoker's own linked Stripe
    // customer. The chargeId rides in the button custom_id, so don't trust it
    // alone: the panel/registry path asserts this on every action
    // (customerIdOf(charge) !== cus → refuse); the self-service path must too,
    // or a crafted component interaction could refund another account's charge.
    const invokerCustomerId = (await this.sessionStore.getSession(interaction.user.id))?.stripeCustomerId ?? null;
    if (!invokerCustomerId || charge.customerId !== invokerCustomerId) {
      billingLog.warn("billing.refund.ownership_mismatch", {
        "stripe.charge_id": chargeId,
        "discord.user_id": interaction.user.id,
      });
      metricCount("billing.refunds", 1, { outcome: "ownership_mismatch" });
      await this.disableConfirmButtons(interaction);
      await interaction.editReply({
        embeds: [makeEmbed("This charge can't be matched to your account. A support agent will take a look.", COLORS.warn)],
      });
      return;
    }

    const amountText = this.stripeClient.formatAmount(charge.amount, charge.currency);

    // Guardrails: on breach, no Stripe call and no lock row; a human takes over.
    const breach = await this.checkRefundGuardrails(interaction, charge, chargeId, subscriptionId);
    if (breach) {
      billingLog.warn("billing.refund.blocked", {
        "stripe.charge_id": chargeId,
        "refund.reason": breach,
        "refund.amount": charge.amount,
        "refund.currency": charge.currency,
        "discord.user_id": interaction.user.id,
      });
      metricCount("billing.refunds", 1, { outcome: "blocked" });
      await this.convertToManualReview(interaction, breach, charge, chargeId, subscriptionId);
      return;
    }

    // Money movement via the shared core (Temporal refundWorkflow when active,
    // in-process otherwise): claim → refund → cancel, triple-idempotent.
    const result = await this.refundUnderCustomerClaim(interaction.user.id, invokerCustomerId, {
      customerId: interaction.user.id,
      chargeId,
      subscriptionId: subscriptionId || null,
      threadId: interaction.channel?.isThread() ? interaction.channelId : null,
    });

    if (result.outcome === "busy") {
      await interaction.editReply({
        embeds: [makeEmbed("Another refund for your account is being processed. Please try again in a few minutes.", COLORS.warn)],
      });
      return;
    }
    if (result.outcome === "refused") {
      billingLog.warn("billing.refund.blocked", {
        "stripe.charge_id": chargeId,
        "refund.reason": result.reason,
        "refund.amount": charge.amount,
        "refund.currency": charge.currency,
        "discord.user_id": interaction.user.id,
      });
      metricCount("billing.refunds", 1, { outcome: "blocked" });
      await this.convertToManualReview(interaction, result.reason, charge, chargeId, subscriptionId);
      return;
    }
    if (result.outcome === "already_processed") {
      await this.disableConfirmButtons(interaction);
      await interaction.editReply({
        embeds: [makeEmbed("This charge has already been processed for a refund or discount.", COLORS.warn)],
      });
      return;
    }
    if (result.outcome === "refund_failed") {
      await interaction.editReply({
        embeds: [makeEmbed("Failed to process the refund and cancellation. Please contact support directly.", COLORS.danger)],
      });
      return;
    }

    const { cancelFailed, cancelledSubscriptionId } = result;
    const refund = { refundId: result.refundId, amount: result.amount, currency: result.currency };
    const amount = this.stripeClient.formatAmount(refund.amount, refund.currency);

    await this.disableConfirmButtons(interaction);

    const embed = new EmbedBuilder()
      .setTitle(cancelFailed ? "Refund Processed" : "Refund & Subscription Cancellation Processed")
      .setDescription(
        `Your refund of **${amount}** has been processed${cancelFailed ? "" : " and your subscription has been cancelled"}.\n\n` +
        `Refund ID: \`${refund.refundId}\`\n\n` +
        (cancelFailed
          ? `We couldn't cancel your subscription automatically. A support member will take care of it shortly.\n\n`
          : "") +
        `It may take 5-10 business days to appear on your statement.`
      )
      .setColor(0x57f287);

    await interaction.editReply({ embeds: [embed] });

    await this.notifyBillingAudit(interaction, {
      action: "Refund",
      outcome: cancelFailed
        ? "⚠️ Refund processed, but subscription cancellation FAILED: manual action needed"
        : cancelledSubscriptionId
          ? `Refund processed, subscription \`${cancelledSubscriptionId}\` cancelled`
          : "Refund processed, subscription cancelled",
      amountText: amount,
      chargeId,
      customerId: interaction.user.id,
    });

    // Keep manual-follow-up threads open so staff actually handle the cancellation.
    if (!cancelFailed) {
      await this.closeTicketThread(interaction);
    }
  }

  // The guardrails above run before any lock, and the charge claim in the core
  // only covers one charge, so two confirms for different charges of one
  // customer could both pass the first-refund check. A per-customer claim is
  // taken first and the first-refund check runs again under it: whichever
  // confirm loses either finds the claim held ("busy") or, once the winner's
  // refund is recorded, a refund on file ("refused").
  private async refundUnderCustomerClaim(
    discordUserId: string,
    stripeCustomerId: string,
    input: RefundWorkflowInput
  ): Promise<RefundOutcome | { outcome: "busy" } | { outcome: "refused"; reason: string }> {
    if (!(await this.sessionStore.claimSelfServiceAction(stripeCustomerId, discordUserId))) {
      return { outcome: "busy" };
    }
    try {
      if (await this.sessionStore.hasEverBeenRefunded(discordUserId)) {
        return {
          outcome: "refused",
          reason: "User has already received a refund via the bot (self-service refunds are first-time only).",
        };
      }
      try {
        const history = await this.stripeClient.customerHasAnyRefund(stripeCustomerId);
        if (history.hasRefund) {
          return {
            outcome: "refused",
            reason: "Customer has already received a refund on Stripe (self-service refunds are first-time only).",
          };
        }
        if (history.truncated) return { outcome: "refused", reason: "Refund history could not be verified." };
      } catch (error) {
        billingLog.error("refund history lookup failed", error, { "stripe.charge_id": input.chargeId });
        return { outcome: "refused", reason: "Refund history could not be verified." };
      }
      return await this.runRefundCore(input);
    } finally {
      await this.sessionStore.releaseSelfServiceAction(stripeCustomerId).catch((e) =>
        billingLog.error("self-service refund claim release failed", e, { "stripe.charge_id": input.chargeId })
      );
    }
  }

  // Is the retention discount legitimate for this subscription?
  //
  // The offer is "50% off your next month", which only makes sense for a
  // customer who is actually paying monthly right now. A TRIALING subscriber
  // has not paid anything yet, so handing them 50% off discounts a bill they
  // have never been charged; and on an annual plan "next month" is not a
  // billing period at all, so the coupon would silently take half off a whole
  // year. Neither is verifiable from the charge, so both need the
  // subscription.
  //
  // The offer is once per customer: a customer who already had the retention
  // coupon (through the bot, or anywhere on Stripe) does not get it again, or
  // a refund request every month would buy 50% off every month.
  //
  // A subscription that already has a discount is not offered it either:
  // applying the coupon replaces the discounts that are there.
  //
  // Returns null when the discount is allowed, or a reason when it is not.
  private async checkDiscountEligibility(subscriptionId: string, discordUserId: string): Promise<string | null> {
    if (!subscriptionId) return "no subscription resolved for this charge";
    let customerId: string | null = null;
    try {
      const billing = await this.stripeClient.getSubscriptionBillingContext(subscriptionId);
      if (!billing) return "subscription could not be read";
      // Only a live paying subscription. Trialing has never been billed;
      // past_due/unpaid/incomplete/canceled are not states to discount into.
      if (billing.status !== "active") return `subscription is ${billing.status}, not an active paid subscription`;
      if (billing.monthsPerPeriod == null) return "billing period could not be determined";
      if (billing.monthsPerPeriod > 1) return "subscription is not billed monthly";
      if (billing.hasDiscount) return "subscription already has a discount";
      customerId = billing.customerId;
    } catch (error) {
      billingLog.error("discount eligibility lookup failed", error, {
        "stripe.subscription_id": subscriptionId,
      });
      return "subscription could not be read";
    }

    const couponId = this.stripeClient.retentionCouponId();
    if (!couponId) return "no retention coupon is configured";
    if (!customerId) return "customer could not be determined";
    if (await this.sessionStore.hasEverTakenDiscount(discordUserId)) return "customer already had the retention discount";
    try {
      const history = await this.stripeClient.customerHasHadCoupon(customerId, couponId);
      if (history.had) return "customer already had the retention discount";
      if (history.truncated) return "discount history could not be verified";
    } catch (error) {
      billingLog.error("discount history lookup failed", error, { "stripe.subscription_id": subscriptionId });
      return "discount history could not be verified";
    }
    return null;
  }

  // First tripped guardrail as a human-readable reason, or null when all pass.
  private async checkRefundGuardrails(
    interaction: ButtonInteraction,
    charge: { amount: number; currency: string; created: Date; customerId: string | null },
    chargeId: string,
    subscriptionId: string
  ): Promise<string | null> {
    // Blocklisted customers never self-serve money movement, straight to
    // manual review. Both identities are checked: the invoker's linked Stripe
    // customer AND the charge's customer (they can differ on stale links).
    const sessionCustomer = (await this.sessionStore.getSession(interaction.user.id))?.stripeCustomerId ?? null;
    const chargeCustomer = charge.customerId;
    let blockHit = sessionCustomer ? await this.blockStore.anyBlocked({ customerId: sessionCustomer }) : null;
    if (!blockHit && chargeCustomer && chargeCustomer !== sessionCustomer) {
      blockHit = await this.blockStore.anyBlocked({ customerId: chargeCustomer });
    }
    if (blockHit) {
      return `Customer is on the billing block list (${blockHit.kind}): ${blockHit.reason}`;
    }

    // Multi-month prepayments never self-serve.
    //
    // One annual charge buys a whole year, so refunding it in full hands back
    // far more than any monthly plan and is exactly the decision a human
    // should make. Nothing on the charge says how long a period it paid for,
    // so this has to come off the subscription's price. The amount cap below
    // is not a substitute: it is optional (blank = no cap), scoped to a single
    // currency, and a cap set high enough for a large monthly plan lets an
    // annual charge straight through.
    //
    // Unverifiable cases go to review, matching every other guardrail here.
    if (!subscriptionId) {
      return "The billing period for this charge could not be verified.";
    }
    try {
      const billing = await this.stripeClient.getSubscriptionBillingContext(subscriptionId);
      if (!billing || billing.monthsPerPeriod == null) {
        return "The billing period for this subscription could not be verified.";
      }
      if (billing.monthsPerPeriod > 1) {
        const period =
          billing.interval === "year" && billing.intervalCount === 1
            ? "annual"
            : `${billing.monthsPerPeriod}-month`;
        return `Charge covers an ${period} billing period; self-service refunds are limited to monthly subscriptions.`;
      }
    } catch (error) {
      billingLog.error("subscription billing context lookup failed", error, {
        "stripe.charge_id": chargeId,
        "stripe.subscription_id": subscriptionId,
      });
      return "The billing period for this subscription could not be verified.";
    }

    const maxAmount = this.settingsStore.refundMaxAmount();
    if (maxAmount != null) {
      const capCurrency = this.settingsStore.refundMaxAmountCurrency().toLowerCase();
      // Minor units are per-currency (JPY has no decimals), so the cap only compares
      // within its own currency; anything else fails safe to manual review.
      if (charge.currency.toLowerCase() !== capCurrency) {
        return `Charge currency (${charge.currency.toUpperCase()}) differs from the self-service limit currency (${capCurrency.toUpperCase()}).`;
      }
      if (charge.amount > maxAmount) {
        return `Charge amount ${this.stripeClient.formatAmount(charge.amount, charge.currency)} exceeds the self-service limit of ${this.stripeClient.formatAmount(maxAmount, capCurrency)}.`;
      }
    }

    // Charges must be young: "less than N days ago": age >= N days breaches.
    const maxAgeDays = this.settingsStore.refundMaxChargeAgeDays();
    if (maxAgeDays != null && Date.now() - charge.created.getTime() >= maxAgeDays * DAY_MS) {
      return `Charge is older than the self-service refund window of ${maxAgeDays} day(s).`;
    }

    const maxPer24h = this.settingsStore.refundMaxPer24h();
    if (maxPer24h != null) {
      const count = await this.sessionStore.countRefundsSince(new Date(Date.now() - DAY_MS));
      if (count >= maxPer24h) {
        return `Self-service refund velocity limit reached (${count} refund(s) in the last 24h, limit ${maxPer24h}).`;
      }
    }

    // Per-user cap, applied alongside the global one so a single abuser can't
    // exhaust the global budget for everyone else.
    const maxPer24hPerUser = this.settingsStore.refundMaxPer24hPerUser();
    if (maxPer24hPerUser != null) {
      const userCount = await this.sessionStore.countRefundsSinceForUser(
        interaction.user.id,
        new Date(Date.now() - DAY_MS)
      );
      if (userCount >= maxPer24hPerUser) {
        return `Per-user refund velocity limit reached (${userCount} refund(s) by you in the last 24h, limit ${maxPer24hPerUser}).`;
      }
    }

    const minAgeDays = this.settingsStore.refundMinMemberAgeDays();
    if (minAgeDays != null) {
      const member = interaction.guild
        ? await interaction.guild.members.fetch(interaction.user.id).catch(() => null)
        : null;
      const joinedAt = member?.joinedAt ?? null;
      // Unknown membership age fails safe to manual review.
      if (!joinedAt) return "Server membership age could not be verified.";
      if (Date.now() - joinedAt.getTime() < minAgeDays * DAY_MS) {
        return `Server membership is younger than ${minAgeDays} day(s).`;
      }
    }

    // First-refund-only: cheap local ledger check before the Stripe sweep.
    if (await this.sessionStore.hasEverBeenRefunded(interaction.user.id)) {
      return "User has already received a refund via the bot (self-service refunds are first-time only).";
    }

    // Stripe-side refund history catches dashboard/pre-bot/admin refunds the
    // local ledger can't see. Both identities are swept (stale links, same as
    // the blocklist above). Errors, truncated sweeps and missing identities all
    // fail safe to manual review.
    const historyCustomers = [...new Set([chargeCustomer, sessionCustomer].filter((c): c is string => !!c))];
    if (historyCustomers.length === 0) return "Refund history could not be verified.";
    try {
      for (const customerId of historyCustomers) {
        const history = await this.stripeClient.customerHasAnyRefund(customerId);
        if (history.hasRefund) {
          return "Customer has already received a refund on Stripe (self-service refunds are first-time only).";
        }
        if (history.truncated) return "Refund history could not be verified.";
      }
    } catch (error) {
      billingLog.error("refund history lookup failed", error, { "stripe.charge_id": chargeId });
      return "Refund history could not be verified.";
    }

    return null;
  }

  // A guardrail tripped: hand the thread to a human instead of touching Stripe.
  // The block is persisted so staff can later run /charge approve|deny in the thread.
  private async convertToManualReview(
    interaction: ButtonInteraction,
    reason: string,
    charge: { amount: number; currency: string },
    chargeId: string,
    subscriptionId: string
  ): Promise<void> {
    const amountText = this.stripeClient.formatAmount(charge.amount, charge.currency);
    await this.disableConfirmButtons(interaction, "Pending Manual Review");

    await interaction.editReply({
      embeds: [
        makeEmbed(
          "Your refund request needs a manual review by our team. A support member will follow up here shortly.",
          COLORS.warn
        ),
      ],
    });

    const thread = interaction.channel?.isThread() ? interaction.channel : null;
    if (thread) {
      await this.sessionStore
        .createPendingChargeReview({
          threadId: thread.id,
          chargeId,
          subscriptionId: subscriptionId || null,
          customerId: interaction.user.id,
          amount: charge.amount,
          currency: charge.currency,
          reason,
        })
        .catch((e) => billingLog.error("pending charge review persist failed", e, { "stripe.charge_id": chargeId }));
      exportBillingEvent({
        event: "charge_review_created",
        amountMinor: charge.amount,
        currency: charge.currency,
        chargeId,
        threadId: thread.id,
      });
    }

    const pingRoleId = this.staffPingRoleFor();
    if (thread) {
      await thread
        .send({
          content: pingRoleId ? `<@&${pingRoleId}>` : undefined,
          embeds: [
            makeEmbed(
              `Self-service refund blocked: manual review needed.\n\n**Reason:** ${reason}\n**Amount:** ${amountText}\n**Charge:** \`${chargeId}\`\n\nStaff: run \`/charge approve\` or \`/charge deny\` in this thread.`,
              COLORS.warn
            ),
          ],
          allowedMentions: pingRoleId ? { roles: [pingRoleId] } : { parse: [] },
        })
        .catch(() => {});
    }

    await this.notifyBillingAudit(interaction, {
      action: "Refund",
      outcome: `Blocked: manual review. ${reason}`,
      amountText,
      chargeId,
      customerId: interaction.user.id,
    });
  }

  // Staff audit trail for every executed or blocked billing action. Goes to the configured
  // audit channel; falls back to an in-thread support-role ping (staff are thread members
  // since addSupportMembers). Best-effort: never breaks the customer flow.
  private async notifyBillingAudit(
    interaction: ButtonInteraction | ChatInputCommandInteraction,
    payload: { action: string; outcome: string; amountText: string; chargeId: string; customerId: string }
  ): Promise<void> {
    try {
      const thread = interaction.channel?.isThread() ? interaction.channel : null;
      const embed = new EmbedBuilder()
        .setTitle(`Billing: ${payload.action}`)
        .setColor(COLORS.brand)
        .addFields(
          { name: "Customer", value: `<@${payload.customerId}>`, inline: true },
          { name: "Amount", value: payload.amountText, inline: true },
          { name: "Charge", value: `\`${payload.chargeId}\``, inline: true },
          { name: "Ticket", value: thread ? `<#${thread.id}>` : "N/A", inline: true },
          { name: "Outcome", value: payload.outcome, inline: false }
        )
        .setTimestamp();

      const channelId = this.settingsStore.billingAuditChannelId();
      if (channelId) {
        const channel = await interaction.client.channels.fetch(channelId).catch(() => null);
        if (channel?.isSendable()) {
          await channel.send({ embeds: [embed] });
          return;
        }
      }

      const pingRoleId = this.staffPingRoleFor();
      if (thread) {
        await thread.send({
          content: pingRoleId ? `<@&${pingRoleId}>` : undefined,
          embeds: [embed],
          allowedMentions: pingRoleId ? { roles: [pingRoleId] } : { parse: [] },
        });
      }
    } catch (error) {
      billingLog.warn("billing audit notification failed", {
        "error.message": error instanceof Error ? error.message : String(error),
      });
    } finally {
      // Mirror into the general audit trail, unless both settings point at the
      // same channel (the billing embed above already landed there).
      if (this.settingsStore.auditLogChannelId() !== this.settingsStore.billingAuditChannelId()) {
        void this.audit.log({
          title: `💳 Billing: ${payload.action}`,
          severity: "warn",
          threadId: interaction.channel?.isThread() ? interaction.channel.id : undefined,
          fields: [
            { name: "Customer", value: `<@${payload.customerId}>`, inline: true },
            { name: "Amount", value: payload.amountText, inline: true },
            { name: "Charge", value: `\`${payload.chargeId}\``, inline: true },
            { name: "Outcome", value: payload.outcome },
          ],
        });
      }
    }
  }

  // ---- /charge approve|deny: staff resolution of guardrail-blocked refunds ----

  // The pending review for the current thread. Only the PendingChargeReview row
  // counts: thread messages are never read back, since a customer's own
  // question is posted by the bot too and could imitate a block notice.
  private async findBlockedCharge(thread: ThreadChannel) {
    return this.sessionStore.getPendingChargeReview(thread.id);
  }

  // /charge approve shows what will actually move before it moves: the live
  // remaining amount on Stripe (the core refunds the full remainder, not the
  // amount recorded at block time) and whose charge it is. Ephemeral, so the
  // customer never sees the prompt; the result is posted to the thread.
  async approveBlockedCharge(interaction: ChatInputCommandInteraction, member: GuildMember): Promise<void> {
    const thread = interaction.channel?.isThread() ? interaction.channel : null;
    if (!thread) {
      await interaction.reply({ embeds: [makeEmbed("Use this inside a refund ticket thread.", COLORS.warn)], flags: 64 });
      return;
    }

    await interaction.deferReply({ flags: 64 });

    const review = await this.findBlockedCharge(thread);
    if (!review) {
      await interaction.editReply({ embeds: [makeEmbed("No blocked charge is pending review in this ticket.", COLORS.warn)] });
      return;
    }

    let charge: { amount: number; amountRefunded: number; currency: string; refunded: boolean; customerId: string | null };
    try {
      charge = await this.stripeClient.getChargeAmount(review.chargeId);
    } catch (error) {
      billingLog.error("charge lookup failed", error, { "stripe.charge_id": review.chargeId });
      await interaction.editReply({ embeds: [makeEmbed("Couldn't look up the charge on Stripe. Please try again later.", COLORS.danger)] });
      return;
    }

    if (charge.refunded) {
      await this.sessionStore.resolvePendingChargeReview(thread.id, "ALREADY_PROCESSED", member.id);
      await interaction.editReply({ embeds: [makeEmbed("This charge has already been refunded on Stripe. Nothing to do.", COLORS.warn)] });
      return;
    }

    const remaining = charge.amount - charge.amountRefunded;
    const linkedCustomerId =
      (await this.sessionStore.getSession(review.customerId).catch(() => null))?.stripeCustomerId ?? null;
    const sameCustomer = !!charge.customerId && charge.customerId === linkedCustomerId;

    const lines = [
      `**Refund:** ${this.stripeClient.formatAmount(remaining, charge.currency)}` +
        (charge.amountRefunded > 0
          ? ` (of ${this.stripeClient.formatAmount(charge.amount, charge.currency)}, ${this.stripeClient.formatAmount(charge.amountRefunded, charge.currency)} already refunded)`
          : ""),
      `**Charge:** \`${review.chargeId}\``,
      `**Charge customer:** ${charge.customerId ? `\`${charge.customerId}\`` : "none"}`,
      `**Ticket customer:** <@${review.customerId}>, linked to ${linkedCustomerId ? `\`${linkedCustomerId}\`` : "no Stripe customer"}`,
      `**Blocked because:** ${review.reason}`,
    ];
    if (!sameCustomer) {
      lines.push("", "⚠️ This charge does not belong to the ticket customer's linked Stripe account.");
    }

    await interaction.editReply({
      embeds: [
        new EmbedBuilder()
          .setTitle("Approve this refund?")
          .setDescription(lines.join("\n"))
          .setColor(sameCustomer ? COLORS.warn : COLORS.danger),
      ],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`charge_appr_ok:${member.id}:${review.chargeId}:${remaining}`)
            .setLabel("Refund and cancel")
            .setStyle(ButtonStyle.Danger),
          new ButtonBuilder()
            .setCustomId(`charge_appr_no:${member.id}`)
            .setLabel("Cancel")
            .setStyle(ButtonStyle.Secondary)
        ),
      ],
    });
  }

  async cancelBlockedChargeApproval(interaction: ButtonInteraction): Promise<void> {
    await interaction.update({ embeds: [makeEmbed("Nothing was refunded.", COLORS.neutral)], components: [] });
  }

  // The confirm button from approveBlockedCharge. The prompt binds the charge
  // and the amount shown; if either changed since, nothing moves.
  async confirmBlockedCharge(interaction: ButtonInteraction, member: GuildMember): Promise<void> {
    const [, , chargeId, shownRaw] = interaction.customId.split(":");
    const shown = Number(shownRaw);
    const thread = interaction.channel?.isThread() ? interaction.channel : null;

    await interaction.deferUpdate();
    const finish = (text: string, color: number) =>
      interaction.editReply({ embeds: [makeEmbed(text, color)], components: [] });

    const review = thread ? await this.findBlockedCharge(thread) : null;
    if (!thread || !review || review.chargeId !== chargeId) {
      await finish("This charge is no longer pending review. Nothing was refunded.", COLORS.warn);
      return;
    }

    let charge: { amount: number; amountRefunded: number; refunded: boolean };
    try {
      charge = await this.stripeClient.getChargeAmount(review.chargeId);
    } catch (error) {
      billingLog.error("charge lookup failed", error, { "stripe.charge_id": review.chargeId });
      await finish("Couldn't look up the charge on Stripe. Please try again later.", COLORS.danger);
      return;
    }
    if (charge.refunded) {
      await this.sessionStore.resolvePendingChargeReview(thread.id, "ALREADY_PROCESSED", member.id);
      await finish("This charge has already been refunded on Stripe. Nothing to do.", COLORS.warn);
      return;
    }
    if (charge.amount - charge.amountRefunded !== shown) {
      await finish("The charge changed on Stripe since the prompt. Nothing was refunded; run `/charge approve` again.", COLORS.warn);
      return;
    }

    // Same lock as the self-service flow (inside the shared core): exactly one
    // refund per charge, ever. Runs through the Temporal refundWorkflow when
    // the regime is active.
    const result = await this.runRefundCore({
      customerId: review.customerId,
      chargeId: review.chargeId,
      subscriptionId: review.subscriptionId ?? null,
      threadId: thread.id,
    });

    if (result.outcome === "already_processed") {
      await this.sessionStore.resolvePendingChargeReview(thread.id, "ALREADY_PROCESSED", member.id);
      await finish("This charge has already been processed for a refund or discount.", COLORS.warn);
      return;
    }
    if (result.outcome === "refund_failed") {
      await finish("Failed to process the refund. Please try again or handle it in the Stripe dashboard.", COLORS.danger);
      return;
    }

    const { cancelFailed, cancelledSubscriptionId } = result;
    const refund = { refundId: result.refundId, amount: result.amount, currency: result.currency };
    billingLog.info("billing.refund.approved", {
      "stripe.charge_id": review.chargeId,
      "refund.approved_by": member.id,
      "refund.cancel_failed": cancelFailed,
      "stripe.subscription_id": cancelledSubscriptionId ?? "",
    });
    exportBillingEvent({
      event: "charge_review_approved",
      amountMinor: refund.amount,
      currency: refund.currency,
      chargeId: review.chargeId,
      threadId: thread.id,
    });

    await this.sessionStore.resolvePendingChargeReview(thread.id, "APPROVED", member.id);

    const amount = this.stripeClient.formatAmount(refund.amount, refund.currency);
    await finish(`Refunded ${amount}.`, COLORS.success);
    await thread
      .send({
        content: `<@${review.customerId}>`,
        embeds: [
          new EmbedBuilder()
            .setTitle(cancelFailed ? "Refund Approved" : "Refund Approved & Subscription Cancelled")
            .setDescription(
              `After manual review, your refund of **${amount}** has been approved and processed${cancelFailed ? "" : ", and your subscription has been cancelled"}.\n\n` +
                `Refund ID: \`${refund.refundId}\`\n\n` +
                (cancelFailed ? "We couldn't cancel your subscription automatically. A support member will take care of it shortly.\n\n" : "") +
                `It may take 5-10 business days to appear on your statement.`
            )
            .setColor(0x57f287),
        ],
        allowedMentions: { users: [review.customerId] },
      })
      .catch((e) => billingLog.error("refund approval notice failed", e, { "stripe.charge_id": review.chargeId }));

    await this.notifyBillingAudit(interaction, {
      action: "Refund (manual approval)",
      outcome: `Approved by ${member.displayName}${
        cancelFailed
          ? ": ⚠️ subscription cancellation FAILED, manual action needed"
          : cancelledSubscriptionId
            ? `, subscription \`${cancelledSubscriptionId}\` cancelled`
            : ", subscription cancelled"
      }`,
      amountText: amount,
      chargeId: review.chargeId,
      customerId: review.customerId,
    });

    // Keep manual-follow-up threads open so staff actually handle the cancellation.
    if (!cancelFailed) {
      await this.closeTicketThread(interaction);
    }
  }

  async denyBlockedCharge(interaction: ChatInputCommandInteraction, member: GuildMember): Promise<void> {
    const thread = interaction.channel?.isThread() ? interaction.channel : null;
    if (!thread) {
      await interaction.reply({ embeds: [makeEmbed("Use this inside a refund ticket thread.", COLORS.warn)], flags: 64 });
      return;
    }

    await interaction.deferReply();

    const review = await this.findBlockedCharge(thread);
    if (!review) {
      await interaction.editReply({ embeds: [makeEmbed("No blocked charge is pending review in this ticket.", COLORS.warn)] });
      return;
    }

    const reason = interaction.options.getString("reason")?.trim() || null;
    await this.sessionStore.resolvePendingChargeReview(thread.id, "DENIED", member.id);
    exportBillingEvent({
      event: "charge_review_denied",
      amountMinor: review.amount,
      currency: review.currency,
      chargeId: review.chargeId,
      threadId: thread.id,
    });

    const amountText = this.stripeClient.formatAmount(review.amount, review.currency);
    // The thread stays open so the conversation can continue; staff close it via /status set.
    await interaction.editReply({
      content: `<@${review.customerId}>`,
      embeds: [
        makeEmbed(
          `After manual review, we're unable to process this refund automatically.${reason ? `\n\n**Reason:** ${reason}` : ""}\n\nA support member can help you further here.`,
          COLORS.warn
        ),
      ],
      allowedMentions: { users: [review.customerId] },
    });

    await this.notifyBillingAudit(interaction, {
      action: "Refund (manual review)",
      outcome: `Denied by ${member.displayName}${reason ? `: ${reason}` : ""}`,
      amountText,
      chargeId: review.chargeId,
      customerId: review.customerId,
    });
  }

  async handleCancelRefund(interaction: ButtonInteraction): Promise<void> {
    await this.disableConfirmButtons(interaction);
    await interaction.reply({ embeds: [makeEmbed("Refund cancelled. If you change your mind, please start a new request.", COLORS.neutral)] });
  }

  // Closes the refund/discount thread once the action succeeds. Routed through
  // StatusService so the Ticket row is marked closed too (it used to bypass the DB and
  // leave refund tickets open in reports forever). silent: the result embed already
  // explains the outcome, and self-service closures shouldn't trigger follow-up prompts.
  private async closeTicketThread(interaction: ButtonInteraction | ChatInputCommandInteraction): Promise<void> {
    const thread = interaction.channel;
    if (!thread?.isThread()) return;

    const ticket = await this.ticketStore.getByThreadId(thread.id).catch(() => null);
    const closing = this.settingsStore.closingTag();
    if (ticket && closing) {
      await this.statusService
        .applyStatus(thread, ticket, closing, { actorName: interaction.user.displayName, silent: true })
        .catch(() => {});
      return;
    }

    // No closing tag configured or untracked thread: still close what we can.
    if (ticket) await this.ticketStore.close(thread.id).catch(() => {});
    await thread.setLocked(true).catch(() => {});
    await thread.setArchived(true).catch(() => {});
  }

  private async disableConfirmButtons(interaction: ButtonInteraction, label?: string): Promise<void> {
    const disabledRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId("refund_done")
        .setLabel(
          label ??
            (interaction.customId.startsWith("bill_ref_ok:") ? "Refund & Cancellation Processed" : "Cancelled")
        )
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(true)
    );
    await interaction.message.edit({ components: [disabledRow] });
  }

  private async disableButtons(interaction: ButtonInteraction): Promise<void> {
    const components = interaction.message.components[0];
    if (!components || !("components" in components)) return;

    const disabledRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
      (components.components as any[]).map((btn: any) =>
        new ButtonBuilder()
          .setCustomId(btn.customId || "disabled")
          .setLabel(btn.label || "")
          .setStyle(btn.style || ButtonStyle.Secondary)
          .setDisabled(true)
      )
    );

    await interaction.message.edit({ components: [disabledRow] });
  }
}
