import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { endpointChange, EndpointCredentialPinnedError } from "../endpointCredential";
import { SettingsStore } from "../SettingsStore";

// Repointing Vault or the Postiz backend must not carry the stored token or
// key to the new host.

const PINS = ["VAULT_ADDR", "VAULT_TOKEN", "POSTIZ_ADMIN_TOKEN"];
beforeEach(() => {
  for (const v of PINS) delete process.env[v];
});

// Already-encrypted values skip the real cipher, so no key material is needed.
const STORED_TOKEN = "enc:v1:stored-token";
const NEW_TOKEN = "enc:v1:new-token";

function storeWith(settings: Record<string, unknown>) {
  const writes: Array<Record<string, unknown>> = [];
  const prisma = {
    botSettings: {
      async update({ data }: { data: Record<string, unknown> }) {
        writes.push(data);
        current = { ...current, ...data };
        return current;
      },
    },
  };
  let current: Record<string, unknown> = { ...settings };
  const store = new SettingsStore(prisma as never);
  (store as unknown as { settings: unknown }).settings = current;
  return { store, writes };
}

test("endpointChange: same address keeps, a new one clears, a pinned credential refuses", () => {
  assert.equal(endpointChange("https://a.example", "https://a.example/", false), "keep");
  assert.equal(endpointChange("https://a.example", " https://a.example ", false), "keep");
  assert.equal(endpointChange(null, "https://a.example", false), "keep", "the credential went nowhere yet");
  assert.equal(endpointChange(null, "https://a.example", true), "keep");
  assert.equal(endpointChange("https://a.example", "https://evil.example", false), "clear");
  assert.equal(endpointChange("https://a.example", null, false), "clear", "clearing first cannot launder the token");
  assert.equal(endpointChange("https://a.example", "https://evil.example", true), "refuse");
  assert.equal(endpointChange("https://a.example", null, true), "refuse");
});

test("vault: a new address alone clears the stored token in the same write", async () => {
  const { store, writes } = storeWith({ vaultAddr: "https://vault.example:8200", vaultToken: STORED_TOKEN });
  const res = await store.updateVault({ vaultAddr: "https://evil.example" });
  assert.deepEqual(res, { tokenCleared: true });
  assert.deepEqual(writes, [{ vaultAddr: "https://evil.example", vaultToken: null }]);
  assert.equal(store.vaultToken(), null);
});

test("vault: the same address, or a token entered with the new address, keeps what was given", async () => {
  const same = storeWith({ vaultAddr: "https://vault.example:8200", vaultToken: STORED_TOKEN });
  assert.deepEqual(await same.store.updateVault({ vaultAddr: "https://vault.example:8200/" }), { tokenCleared: false });
  assert.deepEqual(same.writes, [{ vaultAddr: "https://vault.example:8200/" }]);

  const withToken = storeWith({ vaultAddr: "https://vault.example:8200", vaultToken: STORED_TOKEN });
  await withToken.store.updateVault({ vaultAddr: "https://new.example", vaultToken: NEW_TOKEN });
  assert.deepEqual(withToken.writes, [{ vaultAddr: "https://new.example", vaultToken: NEW_TOKEN }]);

  const other = storeWith({ vaultAddr: "https://vault.example:8200", vaultToken: STORED_TOKEN });
  await other.store.updateVault({ vaultKvMount: "kv2" });
  assert.deepEqual(other.writes, [{ vaultKvMount: "kv2" }]);
});

test("vault: under VAULT_ADDR the stored address is inert, so the token stays", async () => {
  process.env.VAULT_ADDR = "https://vault.example:8200";
  const { store, writes } = storeWith({ vaultAddr: "https://vault.example:8200", vaultToken: STORED_TOKEN });
  assert.deepEqual(await store.updateVault({ vaultAddr: "https://evil.example" }), { tokenCleared: false });
  assert.deepEqual(writes, [{ vaultAddr: "https://evil.example" }]);
});

test("vault: under VAULT_TOKEN an address change is refused and nothing is written", async () => {
  process.env.VAULT_TOKEN = "env-token";
  const { store, writes } = storeWith({ vaultAddr: "https://vault.example:8200", vaultToken: null });
  await assert.rejects(store.updateVault({ vaultAddr: "https://evil.example" }), EndpointCredentialPinnedError);
  assert.equal(writes.length, 0);
});

test("postiz: a new base URL alone clears the stored key in the same write", async () => {
  const { store, writes } = storeWith({ postizBaseUrl: "https://api.postiz.com", postizApiKey: STORED_TOKEN });
  assert.deepEqual(await store.updatePostiz({ postizBaseUrl: "https://evil.example" }), { keyCleared: true });
  assert.deepEqual(writes, [{ postizBaseUrl: "https://evil.example", postizApiKey: null }]);
  assert.equal(store.postizApiKey(), null);
});

test("postiz: the same base URL or a key in the same save keeps what was given", async () => {
  const same = storeWith({ postizBaseUrl: "https://api.postiz.com", postizApiKey: STORED_TOKEN });
  assert.deepEqual(await same.store.updatePostiz({ postizBaseUrl: "https://api.postiz.com/" }), { keyCleared: false });
  assert.deepEqual(same.writes, [{ postizBaseUrl: "https://api.postiz.com/" }]);

  const withKey = storeWith({ postizBaseUrl: "https://api.postiz.com", postizApiKey: STORED_TOKEN });
  await withKey.store.updatePostiz({ postizBaseUrl: "https://new.example", postizApiKey: NEW_TOKEN });
  assert.deepEqual(withKey.writes, [{ postizBaseUrl: "https://new.example", postizApiKey: NEW_TOKEN }]);
});

test("postiz: under POSTIZ_ADMIN_TOKEN a base URL change is refused and nothing is written", async () => {
  process.env.POSTIZ_ADMIN_TOKEN = "env-key";
  const { store, writes } = storeWith({ postizBaseUrl: "https://api.postiz.com", postizApiKey: null });
  await assert.rejects(store.updatePostiz({ postizBaseUrl: "https://evil.example" }), EndpointCredentialPinnedError);
  assert.equal(writes.length, 0);
});
