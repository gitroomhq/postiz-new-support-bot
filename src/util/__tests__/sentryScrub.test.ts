import { test } from "node:test";
import assert from "node:assert/strict";
import { scrubSentryEvent } from "../logger";

// The SDK's Http integration attaches incoming request bodies to every event
// and transaction of the request (request.data). Webhook bodies carry
// credential-shaped fields (Intercom's api.request.completed sent a usable
// token id) and panel POSTs carry typed secrets: none of it may leave.

const webhookBody = {
  type: "notification_event",
  topic: "api.request.completed",
  data: { item: { type: "api_request", token_id: "fake-token-id-0000", endpoint: "/conversations" } },
};

test("a transaction keeps its request url and method but loses the body", () => {
  const event = {
    type: "transaction",
    transaction: "POST /intercom/webhook",
    request: { url: "https://bot.example/intercom/webhook", method: "POST", data: webhookBody },
  };
  scrubSentryEvent(event);
  assert.equal(event.request.url, "https://bot.example/intercom/webhook");
  assert.equal(event.request.method, "POST");
  assert.equal("data" in event.request, false);
  assert.equal(JSON.stringify(event).includes("fake-token-id-0000"), false);
});

test("an error event loses a string body too", () => {
  const event = {
    request: { url: "https://bot.example/panel/config/api/save", data: JSON.stringify({ intercomAccessToken: "fake-secret" }) },
  };
  scrubSentryEvent(event);
  assert.equal("data" in event.request, false);
  assert.equal(JSON.stringify(event).includes("fake-secret"), false);
});
