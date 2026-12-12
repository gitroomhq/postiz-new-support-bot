import { test } from "node:test";
import assert from "node:assert/strict";
import { BillingCategory } from "../BillingCategory";
import { StripeClient } from "../../bot/StripeClient";
import type { SessionStore } from "../../auth/SessionStore";
import type { SettingsStore } from "../../config/SettingsStore";

// The self-service retention offer: the configured coupon is what reaches
// Stripe (the idempotency key stays derived from the charge), and a customer
// gets it once, whether the earlier one came through the bot or Stripe. A
// subscription that already has a discount is never offered it.

function setup(opts: { coupon?: string | null; stripeHad?: boolean; truncated?: boolean; hasDiscount?: boolean } = {}) {
  const applied: { subscriptionId: string; couponId: string; idempotencyKey?: string }[] = [];
  const discountRows = new Set<string>();
  const claims = new Set<string>();
  const couponId = opts.coupon === undefined ? "retain50" : opts.coupon;

  const stripeClient = {
    async getSubscriptionBillingContext() {
      return {
        status: "active",
        customerId: "cus_1",
        interval: "month",
        intervalCount: 1,
        monthsPerPeriod: 1,
        hasDiscount: !!opts.hasDiscount,
      };
    },
    retentionCouponId: () => couponId,
    async customerHasHadCoupon(_cus: string, coupon: string) {
      const had = !!opts.stripeHad || applied.some((a) => a.couponId === coupon);
      return { had, truncated: !!opts.truncated };
    },
    async applyDiscountCoupon(subscriptionId: string, couponId: string, idempotencyKey?: string) {
      applied.push({ subscriptionId, couponId, idempotencyKey });
    },
  } as unknown as StripeClient;

  const sessionStore = {
    async getSession() {
      return { stripeCustomerId: "cus_1" };
    },
    async claimSelfServiceAction(cus: string) {
      if (claims.has(cus)) return false;
      claims.add(cus);
      return true;
    },
    async releaseSelfServiceAction(cus: string) {
      claims.delete(cus);
    },
    async hasEverTakenDiscount(user: string) {
      return discountRows.has(user);
    },
    async claimBillingAction(user: string, chargeId: string) {
      if (discountRows.has(`${user}:${chargeId}`)) return false;
      discountRows.add(`${user}:${chargeId}`);
      discountRows.add(user);
      return true;
    },
    async releaseBillingAction() {},
  } as unknown as SessionStore;

  const settingsStore = {
    billingAuditChannelId: () => null,
    auditLogChannelId: () => null,
    closingTag: () => null,
    supportRoleId: () => null,
  } as unknown as SettingsStore;

  const cat = new BillingCategory(
    stripeClient, sessionStore, settingsStore,
    {} as never, { async getByThreadId() { return null; } } as never, {} as never,
    { newTicketRoleId: () => null } as never, {} as never, {} as never
  );

  const replies: string[] = [];
  const accept = (user: string, chargeId: string) => {
    const interaction = {
      customId: `bill_disc_ok:${user}:sub_1:${chargeId}`,
      user: { id: user, displayName: "Customer" },
      channel: null,
      channelId: "t1",
      client: { channels: { fetch: async () => null } },
      message: { components: [], async edit() {} },
      async deferReply() {},
      async editReply(r: { embeds: { data: { title?: string; description?: string } }[] }) {
        replies.push(`${r.embeds[0].data.title ?? ""} ${r.embeds[0].data.description ?? ""}`);
      },
    };
    return cat.handleAcceptDiscount(interaction as never);
  };
  const eligibility = (user: string) =>
    (cat as unknown as { checkDiscountEligibility(s: string, u: string): Promise<string | null> }).checkDiscountEligibility(
      "sub_1",
      user
    );

  return { accept, eligibility, applied, replies };
}

test("the configured coupon reaches Stripe, keyed by the charge", async () => {
  const { accept, applied, replies } = setup();

  await accept("d1", "ch_1");

  assert.deepEqual(applied, [{ subscriptionId: "sub_1", couponId: "retain50", idempotencyKey: "discount-ch_1" }]);
  assert.match(replies.at(-1)!, /Discount Applied!/);
});

test("a second offer to the same customer is refused", async () => {
  const { accept, eligibility, applied, replies } = setup();

  await accept("d1", "ch_1");
  assert.match((await eligibility("d1"))!, /already had the retention discount/);

  await accept("d1", "ch_2");
  assert.equal(applied.length, 1);
  assert.match(replies.at(-1)!, /isn't available/);
});

test("a customer who had the coupon on Stripe is not offered it", async () => {
  // Another Discord account, a staff panel or the Stripe dashboard: only Stripe knows.
  const { eligibility } = setup({ stripeHad: true });
  assert.match((await eligibility("d2"))!, /already had the retention discount/);
});

test("an unverifiable history or no configured coupon means no offer", async () => {
  assert.match((await setup({ truncated: true }).eligibility("d1"))!, /could not be verified/);
  assert.match((await setup({ coupon: null }).eligibility("d1"))!, /no retention coupon/);
  assert.equal(await setup().eligibility("d1"), null);
});

test("a subscription that already has a discount is not offered the coupon", async () => {
  const { accept, eligibility, applied, replies } = setup({ hasDiscount: true });
  assert.match((await eligibility("d1"))!, /already has a discount/);

  await accept("d1", "ch_1");
  assert.equal(applied.length, 0);
  assert.match(replies.at(-1)!, /isn't available/);
});

test("a discount on the subscription, an item or the customer all count", async () => {
  const hasDiscount = async (opts: { sub?: string[]; item?: string[]; customer?: object | null }) => {
    const stripe = {
      subscriptions: {
        async retrieve(_id: string, params: { expand: string[] }) {
          assert.deepEqual(params.expand, ["customer"]);
          return {
            status: "active",
            customer: { id: "cus_1", discount: opts.customer ?? null },
            discounts: opts.sub ?? [],
            items: { data: [{ discounts: opts.item ?? [], price: { recurring: { interval: "month" } } }] },
          };
        },
      },
    };
    // `stripe` is a getter on the class, so the fake is defined over it.
    const client = Object.create(StripeClient.prototype, { stripe: { value: stripe } }) as StripeClient;
    return (await client.getSubscriptionBillingContext("sub_1"))!.hasDiscount;
  };

  assert.equal(await hasDiscount({}), false);
  assert.equal(await hasDiscount({ sub: ["di_1"] }), true);
  assert.equal(await hasDiscount({ item: ["di_1"] }), true);
  assert.equal(await hasDiscount({ customer: { id: "di_1" } }), true);
});
