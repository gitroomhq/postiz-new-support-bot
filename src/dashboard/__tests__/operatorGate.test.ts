import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Dashboard } from "../Dashboard";
import { DashboardAuthProvider, DashboardAuthResult } from "../DashboardAuth";
import { DashboardSectionModule } from "../sections/types";
import { OPERATOR_SECTION_ACTIONS } from "../operatorActions";
import type { SettingsStore } from "../../config/SettingsStore";
import type { StripeClient } from "../../bot/StripeClient";

// Every section action key the dashboard ships, read from the built or source
// files beside this spec, so an action added later is covered without editing
// this file.
function shippedSectionKeys(): string[] {
  const root = join(__dirname, "..");
  const keys = new Set<string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== "__tests__") walk(path);
        continue;
      }
      if (!/\.(ts|js)$/.test(name) || name.endsWith(".d.ts") || name.startsWith("operatorActions.")) continue;
      for (const m of readFileSync(path, "utf8").matchAll(/"(section:[a-z_]+\.[a-z_]+)"/g)) keys.add(m[1]);
    }
  };
  walk(root);
  return [...keys].sort();
}

function harness(role: "admin" | "operator") {
  const reached: string[] = [];
  const module: DashboardSectionModule = {
    nav: [],
    ownsPage: () => true,
    buildPage: async () => null,
    action: async (_ctx, req) => {
      reached.push(req.key);
      return { ok: true, text: "ran" };
    },
  };
  const auth: DashboardAuthResult = {
    actor: { id: "43", name: "Ola", role, isAdmin: role === "admin" },
    state: "active",
    sessionIdHash: "hash-1",
    authMethod: "passkey",
    stepUpFresh: () => true,
    consumeReverse: () => true,
    logout: async () => {},
  };
  const provider: DashboardAuthProvider = {
    enter: async () => ({ kind: "page" }),
    authenticate: async () => auth,
    publicEndpoint: async () => null,
    sessionEndpoint: async () => null,
  };
  const settings = {
    dashboardEpoch: () => 0,
    dashboardEnabled: () => true,
    resolvedPublicBaseUrl: () => "https://bot.example.com",
  } as unknown as SettingsStore;
  const dashboard = new Dashboard(settings, provider, [module], {
    stripe: { isTestMode: () => true } as unknown as StripeClient,
    settings,
    stores: {} as never,
    billing: {} as never,
  });
  const run = (key: string) =>
    dashboard.api("action", "cookie", { key, page: "anything", params: {}, confirmWord: "CONFIRM", reverseCode: "R" });
  return { reached, run };
}

test("operator: every section action outside the allowlist is refused before its module runs", async () => {
  const keys = shippedSectionKeys();
  assert.ok(keys.length > 50, `expected the shipped action keys, found ${keys.length}`);
  const { reached, run } = harness("operator");
  const refused: string[] = [];
  for (const key of keys) {
    const res = await run(key);
    const json = res.json as { ok: boolean; error?: string };
    if (OPERATOR_SECTION_ACTIONS.has(key)) {
      assert.equal(json.ok, true, `${key} is allowlisted and should reach its module`);
    } else {
      assert.equal(json.ok, false, `${key} should be refused`);
      assert.equal(json.error, "Only dashboard admins can run this action.");
      refused.push(key);
    }
  }
  assert.deepEqual(reached, keys.filter((k) => OPERATOR_SECTION_ACTIONS.has(k)));
  for (const key of [
    "section:webhooks.create",
    "section:catalog.coupon_create",
    "section:catalog.promo_create",
    "section:payments.payout_create",
    "section:payments.topup_create",
    "section:balances.payout_cancel",
    "section:customers.credit_grant",
    "section:customers.delete",
    "section:customers.link",
    "section:disputes.submit",
    "section:disputes.accept",
    "section:portal.config_update",
    "section:security.signout_everywhere",
  ]) {
    assert.ok(refused.includes(key), `${key} must be refused for an operator`);
  }
});

test("operator: an action key the build does not ship is refused (allowlist fails closed)", async () => {
  const { reached, run } = harness("operator");
  const res = await run("section:webhooks.something_new");
  assert.equal((res.json as { ok: boolean }).ok, false);
  assert.deepEqual(reached, []);
});

test("admin: every shipped section action still reaches its module", async () => {
  const keys = shippedSectionKeys();
  const { reached, run } = harness("admin");
  for (const key of keys) assert.equal((((await run(key)).json) as { ok: boolean }).ok, true, key);
  assert.deepEqual(reached, keys);
});

test("operator allowlist names only actions the build ships", () => {
  const keys = new Set(shippedSectionKeys());
  for (const key of OPERATOR_SECTION_ACTIONS) assert.ok(keys.has(key), `${key} is not a shipped action`);
});
