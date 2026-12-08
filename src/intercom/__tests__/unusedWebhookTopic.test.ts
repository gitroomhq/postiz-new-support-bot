import { test } from "node:test";
import assert from "node:assert/strict";
import { IntercomWebhookHandler } from "../IntercomWebhookHandler";
import type { SettingsStore } from "../../config/SettingsStore";
import type { TicketStore } from "../../bot/TicketStore";
import type { StatusService } from "../../bot/StatusService";
import type { IntercomStore } from "../IntercomStore";
import type { IntercomSyncService } from "../IntercomSyncService";
import type { AuditLogger } from "../../bot/AuditLogger";
import type { IntercomClient } from "../IntercomClient";
import type { TemporalProducers } from "../../temporal/producers";

// A topic neither the bridge nor the queue uses (api.request.completed carried
// a usable token id until Intercom's 2026-11-30 fix) is dropped at the door:
// nothing reaches Temporal or the queue, and the operator is told once, by
// topic name only, to unsubscribe it in the Developer Hub.

function makeHandler() {
  const calls: string[] = [];
  const handler = new IntercomWebhookHandler(
    { setIntercomLastInboundAt: async () => {} } as unknown as SettingsStore,
    {} as unknown as TicketStore,
    {} as unknown as StatusService,
    {} as unknown as IntercomStore,
    {} as unknown as IntercomSyncService,
    {} as unknown as AuditLogger,
    {} as unknown as IntercomClient
  );
  handler.setTemporalProducers({
    routable: () => true,
    inboundIntercomEvent: async (key: string) => {
      calls.push(`temporal:${key}`);
      return { ok: true };
    },
  } as unknown as TemporalProducers);
  handler.setQueueListener((topic, id) => calls.push(`queue:${topic}:${id}`));
  return { handler, calls };
}

const apiRequestCompleted = {
  type: "notification_event",
  id: "notif_1",
  topic: "api.request.completed",
  data: { item: { id: "req_1", type: "api_request", token_id: "fake-token-id-0000", endpoint: "/contacts" } },
};

async function captureStderr(fn: () => Promise<void>): Promise<string> {
  const original = process.stderr.write.bind(process.stderr);
  let out = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    return true;
  }) as typeof process.stderr.write;
  try {
    await fn();
  } finally {
    process.stderr.write = original;
  }
  return out;
}

test("an unused topic reaches neither Temporal nor the queue", async () => {
  const { handler, calls } = makeHandler();
  await captureStderr(async () => {
    assert.equal(await handler.accept(apiRequestCompleted), true);
  });
  assert.deepEqual(calls, []);
});

test("an unused topic is named once, by topic only", async () => {
  const { handler } = makeHandler();
  const out = await captureStderr(async () => {
    await handler.accept(apiRequestCompleted);
    await handler.accept({ ...apiRequestCompleted, id: "notif_2" });
  });
  const lines = out.split("\n").filter((l) => l.includes("api.request.completed"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /unsubscribe/i);
  assert.equal(out.includes("fake-token-id-0000"), false);
  assert.equal(out.includes("/contacts"), false);
});

test("a queue-only conversation topic still reaches the queue without a warning", async () => {
  const { handler, calls } = makeHandler();
  const out = await captureStderr(async () => {
    await handler.accept({ topic: "conversation.priority.updated", data: { item: { id: "c9" } } });
  });
  assert.deepEqual(calls, ["queue:conversation.priority.updated:c9"]);
  assert.equal(out.includes("conversation.priority.updated"), false);
});
