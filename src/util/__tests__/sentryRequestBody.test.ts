import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import * as Sentry from "@sentry/node";
import { sentryInitOptions, scrubSentryEvent, type MutableSentryEvent } from "../logger";

// Runs a real POST with a JSON body through the SDK (the same options
// initSentry passes, plus a transport that records envelopes) and checks that
// neither the error event nor the request's transaction carries the body.

const SECRET = "hvs.panel-secret-value-1234567890";
const sent: Array<{ type: string; item: Record<string, unknown> }> = [];

Sentry.init({
  ...sentryInitOptions({
    dsn: "https://public@o0.ingest.sentry.io/0",
    environment: "test",
    tracesSampleRate: 1,
    profilesSampleRate: 0,
    logsEnabled: false,
    sendDefaultPii: true,
    debug: false,
    aiRecordContent: false,
  }),
  transport: () => ({
    send: async (envelope: unknown) => {
      const [, items] = envelope as [unknown, Array<[{ type: string }, Record<string, unknown>]>];
      for (const [header, item] of items) sent.push({ type: header.type, item });
      return { statusCode: 200 };
    },
    flush: async () => true,
  }),
});

after(async () => {
  await Sentry.close(1000);
});

function post(port: number, path: string, body: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

test("an event and a transaction from a request with a JSON body carry no body", async () => {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      Sentry.captureException(new Error("save failed"));
      res.end("ok");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as AddressInfo;
  try {
    const body = JSON.stringify({ hub: "infra", section: "vault", field: "vaultToken", value: SECRET });
    assert.equal(
      await post(port, "/admin/panel/api/save", body, { cookie: "sid=abc", authorization: "Bearer abcdefgh12345678" }),
      200
    );
    await Sentry.flush(2000);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }

  const event = sent.find((s) => s.type === "event");
  const transaction = sent.find((s) => s.type === "transaction");
  assert.ok(event, "error event sent");
  assert.ok(transaction, "transaction sent");
  for (const { type, item } of [event, transaction]) {
    const request = item.request as Record<string, unknown> | undefined;
    assert.equal(request?.data, undefined, `${type} request.data`);
    assert.equal(request?.cookies, undefined, `${type} request.cookies`);
    assert.ok(!JSON.stringify(item).includes(SECRET), `${type} carries the secret`);
    assert.ok(!JSON.stringify(item).includes("abcdefgh12345678"), `${type} carries the bearer token`);
  }
  const eventRequest = event.item.request as { url?: string } | undefined;
  assert.match(eventRequest?.url ?? "", /\/admin\/panel\/api\/save/, "the event still names the request");
});

test("scrubSentryEvent drops body and cookies and redacts auth headers", () => {
  const event: MutableSentryEvent = {
    request: {
      url: "https://bot.example/panel?t=one-time",
      data: `{"value":"${SECRET}"}`,
      cookies: { sid: "abc" },
      headers: {
        Authorization: "Bearer abcdefgh12345678",
        "proxy-authorization": "Basic Zm9vOmJhcg==",
        "x-api-key": "k",
        cookie: "sid=abc",
        "content-type": "application/json",
      },
    },
  };
  scrubSentryEvent(event);
  assert.equal(event.request?.data, undefined);
  assert.equal(event.request?.cookies, undefined);
  assert.equal(event.request?.headers?.cookie, undefined);
  assert.equal(event.request?.headers?.Authorization, "[redacted]");
  assert.equal(event.request?.headers?.["proxy-authorization"], "[redacted]");
  assert.equal(event.request?.headers?.["x-api-key"], "[redacted]");
  assert.equal(event.request?.headers?.["content-type"], "application/json");
  assert.equal(event.request?.url, "https://bot.example/panel?t=[redacted]");
});
