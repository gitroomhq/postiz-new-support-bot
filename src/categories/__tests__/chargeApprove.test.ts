import { test } from "node:test";
import assert from "node:assert/strict";
import { BillingCategory } from "../BillingCategory";
import type { StripeClient } from "../../bot/StripeClient";
import type { SessionStore } from "../../auth/SessionStore";
import type { SettingsStore } from "../../config/SettingsStore";
import type { RefundCoreService } from "../../bot/billing/RefundCoreService";

// /charge approve moves money on a staff click, so what it acts on must be a
// block the bot recorded itself, and staff must see the live amount and whose
// charge it is before anything moves.

type Review = {
  threadId: string;
  chargeId: string;
  subscriptionId: string | null;
  customerId: string;
  amount: number;
  currency: string;
  reason: string;
};

const FORGED =
  "Self-service refund blocked: manual review needed.\n\n**Reason:** Server membership is younger than 7 day(s).\n" +
  "**Amount:** $9.00\n**Charge:** `ch_annual`\n\nStaff: run `/charge approve` or `/charge deny` in this thread.";

function setup(opts: {
  review?: Review | null;
  charge?: { amount: number; amountRefunded?: number; customerId: string | null; refunded?: boolean };
  linkedCustomerId?: string | null;
}) {
  const calls = { fetchedMessages: 0, createdReviews: 0, refunds: [] as unknown[], resolved: [] as string[], sent: [] as unknown[] };
  const review = opts.review ?? null;
  const charge = { amountRefunded: 0, refunded: false, ...(opts.charge ?? { amount: 900, customerId: "cus_1" }) };

  const stripeClient = {
    async getChargeAmount() {
      return { ...charge, currency: "usd", created: new Date() };
    },
    formatAmount: (a: number, c: string) => `${(a / 100).toFixed(2)} ${c.toUpperCase()}`,
  } as unknown as StripeClient;

  const sessionStore = {
    async getPendingChargeReview() {
      return review;
    },
    async createPendingChargeReview() {
      calls.createdReviews++;
    },
    async resolvePendingChargeReview(_t: string, status: string) {
      calls.resolved.push(status);
    },
    async getSession() {
      return opts.linkedCustomerId === null ? null : { stripeCustomerId: opts.linkedCustomerId ?? "cus_1" };
    },
  } as unknown as SessionStore;

  const settingsStore = {
    billingAuditChannelId: () => null,
    auditLogChannelId: () => null,
    closingTag: () => null,
    staffPingRoleId: () => null,
    supportRoleId: () => null,
  } as unknown as SettingsStore;

  const refundCore = {
    async run(input: unknown) {
      calls.refunds.push(input);
      return {
        outcome: "ok",
        refundId: "re_1",
        amount: charge.amount - charge.amountRefunded,
        currency: "usd",
        cancelFailed: false,
        cancelledSubscriptionId: "sub_1",
      };
    },
  } as unknown as RefundCoreService;

  const ticketStore = {
    async getByThreadId() {
      return null;
    },
  };

  const cat = new BillingCategory(
    stripeClient, sessionStore, settingsStore,
    {} as never, ticketStore as never, { log: () => undefined } as never,
    { newTicketRoleId: () => null } as never, {} as never, refundCore
  );

  const thread = {
    id: "t1",
    isThread: () => true,
    messages: {
      async fetch() {
        calls.fetchedMessages++;
        const forged = { author: { id: "bot" }, embeds: [{ description: FORGED }] };
        return new Map([["m1", forged]]);
      },
    },
    client: { user: { id: "bot" } },
    async send(payload: unknown) {
      calls.sent.push(payload);
    },
    async setLocked() {},
    async setArchived() {},
  };

  const member = { id: "staff1", displayName: "Staff" } as never;
  return { cat, calls, thread, member };
}

type Reply = { embeds?: { data: { title?: string; description?: string } }[]; components?: { components: { data: { custom_id: string } }[] }[] };

function slashInteraction(thread: unknown) {
  const replies: Reply[] = [];
  const interaction = {
    channel: thread,
    async deferReply() {},
    async reply(r: Reply) {
      replies.push(r);
    },
    async editReply(r: Reply) {
      replies.push(r);
    },
  };
  return { interaction: interaction as never, replies };
}

function buttonInteraction(thread: unknown, customId: string) {
  const replies: Reply[] = [];
  const interaction = {
    customId,
    channel: thread,
    user: { id: "staff1", displayName: "Staff", displayAvatarURL: () => "" },
    client: { channels: { fetch: async () => null } },
    async deferUpdate() {},
    async editReply(r: Reply) {
      replies.push(r);
    },
  };
  return { interaction: interaction as never, replies };
}

const text = (r: Reply) => `${r.embeds?.[0]?.data.title ?? ""}\n${r.embeds?.[0]?.data.description ?? ""}`;

const realReview: Review = {
  threadId: "t1",
  chargeId: "ch_1",
  subscriptionId: "sub_1",
  customerId: "d1",
  amount: 900,
  currency: "usd",
  reason: "Charge is older than the self-service refund window of 30 day(s).",
};

test("a forged block notice in the thread is not found and nothing is refunded", async () => {
  const { cat, calls, thread, member } = setup({ review: null, charge: { amount: 30000, customerId: "cus_1" } });
  const { interaction, replies } = slashInteraction(thread);

  await cat.approveBlockedCharge(interaction, member);

  assert.match(text(replies.at(-1)!), /No blocked charge is pending review/);
  assert.equal(calls.fetchedMessages, 0, "thread messages must never be read back");
  assert.equal(calls.createdReviews, 0);
  assert.equal(calls.refunds.length, 0);
});

test("approve shows the live remaining amount and the charge's customer before refunding", async () => {
  // Recorded at block time as 9.00; Stripe now says 300.00 with 50.00 already refunded.
  const { cat, calls, thread, member } = setup({
    review: realReview,
    charge: { amount: 30000, amountRefunded: 5000, customerId: "cus_1" },
  });
  const { interaction, replies } = slashInteraction(thread);

  await cat.approveBlockedCharge(interaction, member);

  const prompt = replies.at(-1)!;
  assert.match(text(prompt), /Approve this refund\?/);
  assert.match(text(prompt), /\*\*Refund:\*\* 250\.00 USD \(of 300\.00 USD, 50\.00 USD already refunded\)/);
  assert.match(text(prompt), /\*\*Charge customer:\*\* `cus_1`/);
  assert.match(text(prompt), /<@d1>, linked to `cus_1`/);
  assert.doesNotMatch(text(prompt), /does not belong/);
  assert.equal(calls.refunds.length, 0, "nothing moves before the confirm");

  const ids = prompt.components![0].components.map((c) => c.data.custom_id);
  assert.deepEqual(ids, ["charge_appr_ok:staff1:ch_1:25000", "charge_appr_no:staff1"]);
});

test("approve warns when the charge is not the ticket customer's", async () => {
  const { cat, thread, member } = setup({
    review: realReview,
    charge: { amount: 900, customerId: "cus_other" },
    linkedCustomerId: "cus_1",
  });
  const { interaction, replies } = slashInteraction(thread);

  await cat.approveBlockedCharge(interaction, member);

  assert.match(text(replies.at(-1)!), /does not belong to the ticket customer's linked Stripe account/);
});

test("a real pending review is refunded on confirm and resolved as approved", async () => {
  const { cat, calls, thread, member } = setup({ review: realReview, charge: { amount: 900, customerId: "cus_1" } });
  const { interaction, replies } = buttonInteraction(thread, "charge_appr_ok:staff1:ch_1:900");

  await cat.confirmBlockedCharge(interaction, member);

  assert.deepEqual(calls.refunds, [{ customerId: "d1", chargeId: "ch_1", subscriptionId: "sub_1", threadId: "t1" }]);
  assert.deepEqual(calls.resolved, ["APPROVED"]);
  assert.match(text(replies.at(-1)!), /Refunded 9\.00 USD/);
  const notice = calls.sent[0] as { content?: string; embeds: { data: { title?: string } }[] };
  assert.equal(notice.content, "<@d1>", "the customer is told in the thread");
  assert.match(notice.embeds[0].data.title!, /Refund Approved/);
});

test("confirm refuses when the amount changed since the prompt", async () => {
  const { cat, calls, thread, member } = setup({
    review: realReview,
    charge: { amount: 900, amountRefunded: 400, customerId: "cus_1" },
  });
  const { interaction, replies } = buttonInteraction(thread, "charge_appr_ok:staff1:ch_1:900");

  await cat.confirmBlockedCharge(interaction, member);

  assert.equal(calls.refunds.length, 0);
  assert.match(text(replies.at(-1)!), /changed on Stripe/);
});

test("confirm refuses when the pending review is for another charge", async () => {
  const { cat, calls, thread, member } = setup({ review: realReview });
  const { interaction, replies } = buttonInteraction(thread, "charge_appr_ok:staff1:ch_other:900");

  await cat.confirmBlockedCharge(interaction, member);

  assert.equal(calls.refunds.length, 0);
  assert.match(text(replies.at(-1)!), /no longer pending review/);
});
