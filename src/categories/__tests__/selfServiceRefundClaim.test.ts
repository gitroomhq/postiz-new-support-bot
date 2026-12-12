import { test } from "node:test";
import assert from "node:assert/strict";
import { BillingCategory } from "../BillingCategory";
import type { StripeClient } from "../../bot/StripeClient";
import type { SessionStore } from "../../auth/SessionStore";
import type { RefundCoreService } from "../../bot/billing/RefundCoreService";
import type { RefundWorkflowInput } from "../../temporal/types";

// First-refund-only is checked before any lock, and the core only locks one
// charge. Two confirms for two different charges of one customer must not both
// get through.

function setup() {
  const claims = new Set<string>();
  const refundedUsers = new Set<string>();
  const refundedCustomers = new Set<string>();
  const refunds: string[] = [];

  const sessionStore = {
    async claimSelfServiceAction(cus: string) {
      if (claims.has(cus)) return false;
      claims.add(cus);
      return true;
    },
    async releaseSelfServiceAction(cus: string) {
      claims.delete(cus);
    },
    async hasEverBeenRefunded(user: string) {
      return refundedUsers.has(user);
    },
  } as unknown as SessionStore;

  const stripeClient = {
    async customerHasAnyRefund(cus: string) {
      return { hasRefund: refundedCustomers.has(cus), truncated: false };
    },
  } as unknown as StripeClient;

  // Stands in for the core: the refund row lands at claim time, Stripe takes a while.
  const refundCore = {
    async run(input: RefundWorkflowInput) {
      refundedUsers.add(input.customerId);
      await new Promise((r) => setTimeout(r, 20));
      refundedCustomers.add("cus_1");
      refunds.push(input.chargeId);
      return { outcome: "ok", refundId: `re_${input.chargeId}`, amount: 900, currency: "usd", cancelFailed: false, cancelledSubscriptionId: null };
    },
  } as unknown as RefundCoreService;

  const cat = new BillingCategory(
    stripeClient, sessionStore, {} as never,
    {} as never, {} as never, {} as never, {} as never, {} as never, refundCore
  );
  const refund = (user: string, chargeId: string) =>
    (cat as unknown as {
      refundUnderCustomerClaim(u: string, c: string, i: RefundWorkflowInput): Promise<{ outcome: string }>;
    }).refundUnderCustomerClaim(user, "cus_1", { customerId: user, chargeId, subscriptionId: null, threadId: null });

  return { refund, refunds, claims };
}

test("two concurrent self-service refunds of one customer: one is refused", async () => {
  const { refund, refunds, claims } = setup();

  const outcomes = (await Promise.all([refund("d1", "ch_x"), refund("d1", "ch_y")])).map((r) => r.outcome).sort();

  assert.deepEqual(outcomes, ["busy", "ok"]);
  assert.equal(refunds.length, 1);
  assert.equal(claims.size, 0, "the claim is released afterwards");
});

test("a second refund right after the first is refused by the re-run first-refund check", async () => {
  const { refund, refunds } = setup();

  assert.equal((await refund("d1", "ch_x")).outcome, "ok");
  const second = await refund("d1", "ch_y");

  assert.equal(second.outcome, "refused");
  assert.equal(refunds.length, 1);
});

test("another Discord account on the same Stripe customer is refused too", async () => {
  // The local ledger is per Discord user; the Stripe sweep under the claim catches it.
  const { refund, refunds } = setup();

  assert.equal((await refund("d1", "ch_x")).outcome, "ok");
  const second = await refund("d2", "ch_y");

  assert.equal(second.outcome, "refused");
  assert.equal(refunds.length, 1);
});
