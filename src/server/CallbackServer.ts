import express, { type Express, type Request } from "express";
import * as Sentry from "@sentry/node";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type Stripe from "stripe";
import { BotConfig } from "../config";
import { OAuthManager } from "../auth/OAuthManager";
import { log } from "../util/logger";
import { metricCount } from "../util/instrument";
import { exportIntercomWebhook } from "../metrics/MetricsExporter";
import { TemporalBufferedError } from "../temporal/producers";
import { mountPanel, parseCookies, PANEL_SECURITY_HEADERS, sameOriginApiRequest, type MountedPanelRoute } from "./panelMount";
import { renderLinkPage } from "./linkPage";
import type { QueueRoute } from "../queue/QueuePanel";
import type { QueueRedirect } from "../queue/QueueAuth";
import { renderQueueNavigation } from "../queue/html/queueNavigation";

const httpLog = log.child("http");

// A legacy panel URL carries its query string across the redirect: the link
// token and any deep-link parameters have to survive the hop.
function queryStringOf(req: Request): string {
  const q = req.originalUrl.indexOf("?");
  return q === -1 ? "" : req.originalUrl.slice(q);
}

// Inbound Intercom webhook wiring. The client secret lives in BotSettings
// (editable via /config), so it's read per request through the getter.
// accept() must only do a durable insert (single DB write) — real handling
// runs in the IntercomInboxScheduler.
export interface IntercomWebhookRoute {
  getClientSecret: () => string | null;
  accept: (body: unknown) => Promise<boolean>;
}

// Canvas Kit inbox app (live context sidebar card in the Intercom inbox).
// Signed with the same app client secret, but HMAC-SHA256 in X-Body-Signature.
export interface IntercomCanvasRoute {
  getClientSecret: () => string | null;
  initialize: (body: unknown) => Promise<object>;
  submit: (body: unknown) => Promise<object>;
}

// Inbound Stripe webhook. constructEvent needs the RAW body (captured via the
// express.json verify hook, same as Intercom). The signing secret lives in
// BotSettings (set at programmatic registration), so it's read per request.
export interface StripeWebhookRoute {
  getSecret: () => string | null;
  constructEvent: (raw: Buffer, signature: string, secret: string) => Stripe.Event;
  handle: (event: Stripe.Event) => Promise<void>;
}

// Inbound Sentry webhook (internal integration) — a pure accelerator for the
// feedback-sync looper: after signature verification the payload is DISCARDED
// and onEvent() just fires the looper's run-now signal (the 1-min poll is
// the delivery guarantee). Secret lives in BotSettings/Vault; unset = the
// endpoint rejects everything.
export interface SentryWebhookRoute {
  getSecret: () => string | null;
  onEvent: () => Promise<void>;
}

// Resend delivery webhook (Svix-signed). The handler verifies the signature
// itself against the stored signing secret and stores the event.
export interface ResendWebhookRoute {
  handle: (
    raw: Buffer,
    headers: { id?: string | null; timestamp?: string | null; signature?: string | null }
  ) => Promise<"stored" | "duplicate" | "ignored" | "forbidden">;
}

// Admin web panel (/config + /intercom): token→cookie exchange on GET,
// cookie-authed API, with its own route prefixes and cookies so no two panels'
// sessions collide. The transport belts (per-IP throttle, security headers
// with a per-response CSP nonce, CSRF checks) live in panelMount.ts. Mounted
// twice: the standalone bootstrap path and /panel/config inside the merged
// surface, which is why page() may serve without minting a session cookie.
export type AdminPanelRoute = MountedPanelRoute;

// Stripe dashboard (account-wide, standing web surface). Same transport
// contract; page() additionally receives the session cookie so a standing
// session can resume without a fresh link token.
export type DashboardRoute = MountedPanelRoute;

type RawBodyRequest = Request & { rawBody?: Buffer };

const PANEL_IP_LIMIT_PER_MIN = 60;
const PANEL_IP_WINDOW_MS = 60_000;
const PANEL_IP_MAX_KEYS = 2000;

export class CallbackServer {
  private app: Express;
  // Pre-authentication throttle for the panel routes: bounds token-guessing /
  // log-replay bursts before any HMAC or session work happens.
  private panelIpHits = new Map<string, number[]>();

  constructor(
    private config: BotConfig,
    private oauthManager: OAuthManager,
    // Fires once the browser holds a link code: Discord asks for it.
    private onLinkPending?: (discordUserId: string, interactionToken: string | null) => Promise<void>,
    private intercomWebhook?: IntercomWebhookRoute,
    private intercomCanvas?: IntercomCanvasRoute,
    private stripeWebhook?: StripeWebhookRoute,
    private adminPanel?: AdminPanelRoute,
    private dashboard?: DashboardRoute,
    private sentryWebhook?: SentryWebhookRoute,
    private resendWebhook?: ResendWebhookRoute,
    private queue?: QueueRoute,
    private support?: MountedPanelRoute
  ) {
    this.app = express();
    // req.ip drives the panel per-IP throttle. Without this, req.ip is the
    // socket peer — behind a reverse proxy that is the proxy, collapsing the
    // throttle into one global bucket. Trust only proxies on loopback/private
    // ranges (a same-host or in-VPC LB): a public client's X-Forwarded-For is
    // never trusted (their source IP isn't in the set), so req.ip can't be
    // spoofed in either topology.
    this.app.set("trust proxy", "loopback, linklocal, uniquelocal");
    this.setupRoutes();
  }

  private setupRoutes(): void {
    // Postiz OAuth return. The state is bound to the Discord user who pressed
    // Start Here, not to this browser, so the GET only names that account and
    // asks; the same-origin POST exchanges the code and returns a code the
    // Discord user types back into Discord. Nothing is stored until then
    // (OAuthManager.completeLink).
    const linkHeaders = (nonce: string) => ({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; ` +
        "connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
      // The URL carries the authorization code: never leak it in a Referer.
      "Referrer-Policy": "no-referrer",
      ...PANEL_SECURITY_HEADERS,
    });
    const plain = (res: express.Response, status: number, text: string) => {
      res.status(status).set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", ...PANEL_SECURITY_HEADERS }).send(text);
    };

    this.app.get("/callback", async (req, res) => {
      const { code, state, error } = req.query;

      if (error) {
        plain(res, 400, "Authorization denied. You can close this window.");
        return;
      }

      if (typeof code !== "string" || typeof state !== "string" || !code || !state) {
        plain(res, 400, "Missing code or state parameter.");
        return;
      }
      if (!this.allowPanelIp(req.ip)) {
        plain(res, 429, "Too many requests.");
        return;
      }

      try {
        const target = await this.oauthManager.describeState(state);
        if (!target) {
          plain(res, 400, "This link has expired or was already used. Press Start Here in Discord again.");
          return;
        }
        const nonce = randomBytes(16).toString("base64");
        res.status(200).set(linkHeaders(nonce)).send(renderLinkPage({ code, state, ...target }, nonce));
      } catch (err) {
        httpLog.error("oauth callback page failed", err);
        plain(res, 500, "Authentication failed. Please try again.");
      }
    });

    this.app.post("/callback", express.json({ limit: "4kb" }), async (req, res) => {
      const json = (status: number, body: object) => {
        res.status(status).set({ "Cache-Control": "no-store", ...PANEL_SECURITY_HEADERS }).json(body);
      };
      if (!this.allowPanelIp(req.ip)) {
        json(429, { ok: false, error: "Too many requests." });
        return;
      }
      if (!sameOriginApiRequest(req)) {
        httpLog.warn("oauth callback cross-origin rejected", {
          "http.sec_fetch_site": req.header("sec-fetch-site") ?? "",
          "http.origin": req.header("origin") ?? "",
        });
        json(403, { ok: false, error: "forbidden" });
        return;
      }
      const body = (req.body ?? {}) as { code?: unknown; state?: unknown };
      const code = typeof body.code === "string" ? body.code.slice(0, 512) : "";
      const state = typeof body.state === "string" ? body.state.slice(0, 128) : "";
      if (!code || !state) {
        json(400, { ok: false, error: "Missing code or state parameter." });
        return;
      }

      let result: Awaited<ReturnType<OAuthManager["handleCallback"]>>;
      try {
        result = await this.oauthManager.handleCallback(code, state);
      } catch (err) {
        httpLog.error("oauth callback failed", err);
        json(400, { ok: false, error: "This link has expired or was already used. Press Start Here in Discord again." });
        return;
      }
      httpLog.info("oauth.callback.awaiting_code", { "discord.user_id": result.discordUserId });
      json(200, { ok: true, linkCode: result.linkCode });

      try {
        if (this.onLinkPending) {
          await this.onLinkPending(result.discordUserId, result.interactionToken);
        }
      } catch {
        // The interaction token may have expired; Start Here shows the code prompt again.
      }
    });

    this.app.get("/health", (_req, res) => {
      res.json({ status: "ok" });
    });

    // Endpoint-URL validation probes (defensive — Intercom's documented ping
    // arrives as a normal signed POST, but a plain HEAD must not 404).
    this.app.head("/intercom/webhook", (_req, res) => {
      res.sendStatus(200);
    });

    // Intercom signs every webhook: X-Hub-Signature = "sha1=" + hex(HMAC-SHA1
    // of the RAW request body, keyed with the app's client secret). The raw
    // body is captured via express.json's verify hook (route-scoped so the
    // OAuth /callback stays untouched). The handler durably queues the event
    // (one DB insert) inside Intercom's 5s window; a failed insert answers 500
    // so Intercom's single retry redelivers instead of the event being lost.
    this.app.post(
      "/intercom/webhook",
      express.json({
        limit: "2mb",
        verify: (req, _res, buf) => {
          (req as RawBodyRequest).rawBody = buf;
        },
      }),
      async (req, res) => {
        const secret = this.intercomWebhook?.getClientSecret();
        const signature = req.header("x-hub-signature");
        const raw = (req as RawBodyRequest).rawBody;
        const topic = typeof (req.body as { topic?: unknown })?.topic === "string" ? (req.body as { topic: string }).topic : "unknown";
        if (!this.intercomWebhook || !secret || !signature || !raw || !signatureMatches(raw, secret, signature)) {
          metricCount("intercom.webhooks", 1, { topic, accepted: false });
          // Influx counter for Grafana alerting: a rotated client secret 403s
          // EVERY delivery silently (Intercom does not retry 4xx).
          exportIntercomWebhook("rejected");
          res.status(403).send("Forbidden");
          return;
        }
        try {
          const accepted = await this.intercomWebhook.accept(req.body);
          httpLog.info("intercom.webhook.received", { "webhook.topic": topic, "webhook.accepted": accepted });
          metricCount("intercom.webhooks", 1, { topic, accepted: true });
          exportIntercomWebhook("accepted");
          res.status(200).send("ok");
        } catch (e) {
          httpLog.error("intercom webhook enqueue failed", e, { "webhook.topic": topic });
          metricCount("intercom.webhooks", 1, { topic, accepted: false });
          // Sustained 500s risk Intercom auto-disabling the subscription —
          // alert on this (see README runbook).
          exportIntercomWebhook(e instanceof TemporalBufferedError ? "buffered" : "error");
          res.status(500).send("queueing failed");
        }
      }
    );

    // Canvas Kit inbox app: Intercom POSTs when an agent opens the sidebar
    // card (initialize) or clicks a submit button (Refresh). Signed with
    // X-Body-Signature = hex(HMAC-SHA256 of the raw body, app client secret).
    // Responses must land fast — the handlers time-box their external fetches.
    for (const [path, kind] of [
      ["/intercom/inbox-app/initialize", "initialize"],
      ["/intercom/inbox-app/submit", "submit"],
    ] as const) {
      this.app.post(
        path,
        express.json({
          limit: "1mb",
          verify: (req, _res, buf) => {
            (req as RawBodyRequest).rawBody = buf;
          },
        }),
        async (req, res) => {
          const secret = this.intercomCanvas?.getClientSecret();
          const signature = req.header("x-body-signature");
          const raw = (req as RawBodyRequest).rawBody;
          if (!this.intercomCanvas || !secret || !signature || !raw || !canvasSignatureMatches(raw, secret, signature)) {
            res.status(403).send("Forbidden");
            return;
          }
          try {
            const canvas = await this.intercomCanvas[kind](req.body);
            res.json(canvas);
          } catch (e) {
            httpLog.error("intercom canvas request failed", e, { "canvas.kind": kind });
            res.status(500).json({});
          }
        }
      );
    }

    // Tokenized web panels — shared transport belt (panelMount.ts): per-IP
    // pre-auth throttle, CSP-nonced security headers, CSRF triple belt,
    // cookie-authed API. Panel semantics live in the mounted route objects.
    const allowIp = (ip: string | undefined) => this.allowPanelIp(ip);
    // The merged admin surface. It began life as the billing dashboard and has
    // absorbed the configuration panel, so it lives at a neutral /panel: it is
    // no longer "billing" in any meaningful sense.
    //
    // The legacy URLs redirect here and keep working, because they are pasted
    // in Discord history and sitting in bookmarks. A 302 rather than a 301: a
    // permanent redirect is cached by the browser forever and would be painful
    // to undo.
    //
    // ORDER MATTERS, twice over, and both orderings are covered by
    // __tests__/panelRoutes.test.ts because getting either wrong is silent:
    //  - Express matches in registration order, so these redirects have to be
    //    registered BEFORE the panel mounts they shadow, or they never run.
    //  - /panel mounts with spaWildcard, so its GET /panel/*splat would swallow
    //    /panel/config unless the config mount is registered first.
    this.app.get("/billing", (req, res) => {
      res.redirect(302, `/panel${queryStringOf(req)}`);
    });
    // /admin/panel keeps serving whenever it carries a link token, because that
    // is the bootstrap link /config hands out in Discord and the only way to
    // repair a box whose dashboard login is not configured yet. Without a
    // token it is just a stale bookmark, so it goes to the merged surface.
    this.app.get("/admin/panel", (req, res, next) => {
      if (typeof req.query.t === "string" && req.query.t) {
        next();
        return;
      }
      res.redirect(302, `/panel/config${queryStringOf(req)}`);
    });

    // Admin web panel (/config + /intercom): served locked, unlocks only after
    // the Discord-side passcode confirm (handled inside the route object).
    mountPanel(this.app, allowIp, {
      pagePath: "/admin/panel",
      apiPath: "/admin/panel/api/:endpoint",
      cookieName: "__Host-acpanel",
      metricName: "adminpanel.auth_failures",
      logLabel: "admin panel",
      route: () => this.adminPanel,
    });
    // The same panel inside the merged surface, reached from the dashboard's
    // Configuration nav item. It reads the DASHBOARD session cookie, which is
    // what makes one login cover the whole surface: AdminPanel bridges an
    // active admin dashboard session into a config session of its own.
    mountPanel(this.app, allowIp, {
      pagePath: "/panel/config",
      apiPath: "/panel/config/api/:endpoint",
      cookieName: "__Host-billing",
      metricName: "adminpanel.auth_failures",
      logLabel: "admin panel (merged)",
      route: () => this.adminPanel,
    });

    mountPanel(this.app, allowIp, {
      pagePath: "/panel",
      apiPath: "/panel/api/:endpoint",
      cookieName: "__Host-billing",
      metricName: "dashboard.auth_failures",
      logLabel: "billing dashboard",
      // Dispute evidence proofs (≤4MB) travel as base64 JSON on the normal
      // api route — never multipart — so this panel takes bigger bodies.
      jsonLimit: "8mb",
      // Real path URLs: /panel/customers/cus_… serves the shell so
      // copied links deep-load; the client router owns the path from there.
      spaWildcard: true,
      route: () => this.dashboard,
    });

    // Intercom Queue (/queue): its own shell, cookie and Intercom OAuth
    // sign-in, nothing shared with /panel. The two OAuth routes register
    // BEFORE the mount: its spaWildcard GET /queue/*splat would otherwise
    // answer them with the shell (covered by __tests__/panelRoutes.test.ts).
    const sendRedirect = (res: express.Response, r: QueueRedirect) => {
      if (r.status === 404) {
        res.status(404).set({ "Cache-Control": "no-store", ...PANEL_SECURITY_HEADERS }).send("Not found");
        return;
      }
      const nonce = randomBytes(16).toString("base64");
      res.status(200).set({
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`,
        // The callback URL carries the authorization code: never leak it
        // onward in a Referer.
        "Referrer-Policy": "no-referrer",
        ...PANEL_SECURITY_HEADERS,
      });
      if (r.setCookies.length) res.setHeader("Set-Cookie", r.setCookies);
      res.send(renderQueueNavigation(r.location, nonce));
    };
    this.app.get("/queue/oauth/start", (req, res) => {
      const queue = this.queue;
      if (!queue) {
        res.status(404).send("Not found");
        return;
      }
      if (!allowIp(req.ip)) {
        res.status(429).set("Cache-Control", "no-store").send("Too many requests.");
        return;
      }
      sendRedirect(res, queue.oauthStart());
    });
    this.app.get("/queue/oauth/callback", async (req, res) => {
      const queue = this.queue;
      if (!queue) {
        res.status(404).send("Not found");
        return;
      }
      if (!allowIp(req.ip)) {
        res.status(429).set("Cache-Control", "no-store").send("Too many requests.");
        return;
      }
      try {
        const r = await queue.oauthCallback(
          { code: req.query.code, state: req.query.state, error: req.query.error },
          parseCookies(req.headers.cookie)["__Host-queue-oauth"] ?? "",
          { ip: req.ip, ua: req.header("user-agent") }
        );
        sendRedirect(res, r);
      } catch (e) {
        httpLog.error("queue oauth callback failed", e);
        sendRedirect(res, { status: 302, location: "/queue?e=error", setCookies: [] });
      }
    });
    mountPanel(this.app, allowIp, {
      pagePath: "/queue",
      apiPath: "/queue/api/:endpoint",
      cookieName: "__Host-queue",
      metricName: "queue.auth_failures",
      logLabel: "intercom queue",
      jsonLimit: "32kb",
      spaWildcard: true,
      route: () => this.queue,
    });

    // Support dashboard (/support): its own shell and cookie; signed in with
    // a code from /support in Discord, a DM code and a password.
    mountPanel(this.app, allowIp, {
      pagePath: "/support",
      apiPath: "/support/api/:endpoint",
      cookieName: "__Host-support",
      metricName: "support.auth_failures",
      logLabel: "support dashboard",
      jsonLimit: "32kb",
      spaWildcard: true,
      route: () => this.support,
    });

    // Stripe webhook. Stripe signs with `Stripe-Signature` over the RAW body;
    // constructEvent verifies it with the endpoint's signing secret. We 200 fast
    // and process best-effort so a slow handler can't make Stripe retry (the
    // event-id dedup ledger also drops any redelivery). Raw body via the same
    // verify hook the Intercom route uses.
    this.app.head("/stripe/webhook", (_req, res) => {
      res.sendStatus(200);
    });
    this.app.post(
      "/stripe/webhook",
      express.json({
        limit: "1mb",
        verify: (req, _res, buf) => {
          (req as RawBodyRequest).rawBody = buf;
        },
      }),
      async (req, res) => {
        const secret = this.stripeWebhook?.getSecret();
        const signature = req.header("stripe-signature");
        const raw = (req as RawBodyRequest).rawBody;
        if (!this.stripeWebhook || !secret || !signature || !raw) {
          res.status(400).send("Bad Request");
          return;
        }
        let event: Stripe.Event;
        try {
          event = this.stripeWebhook.constructEvent(raw, signature, secret);
        } catch {
          metricCount("stripe.webhooks", 1, { accepted: false });
          res.status(400).send("Invalid signature");
          return;
        }
        metricCount("stripe.webhooks", 1, { accepted: true });
        // Awaited: the Temporal seam needs to answer 503 when it could only
        // buffer the event (server unreachable) so Stripe redelivers. The
        // legacy handler is quick (dedup claim + at most two embed sends) and
        // still fits Stripe's ack window; its own errors stay swallowed → 200.
        try {
          await this.stripeWebhook.handle(event);
          res.status(200).send("ok");
        } catch (e) {
          if (e instanceof TemporalBufferedError) {
            res.status(503).send("retry later");
            return;
          }
          httpLog.error("stripe webhook handle failed", e, { "stripe.event_type": event.type });
          res.status(200).send("ok");
        }
      }
    );

    // Sentry webhook (feedback-sync accelerator). Sentry signs internal-
    // integration deliveries with sentry-hook-signature = hex(HMAC-SHA256 of
    // the RAW body, integration client secret). Anything unverifiable → 403
    // (Sentry does not retry 4xx — the poll covers the gap). After a valid
    // signature the response is ALWAYS 200: onEvent is best-effort signaling,
    // and sustained 5xx would make Sentry auto-disable the webhook.
    this.app.head("/sentry/webhook", (_req, res) => {
      res.sendStatus(200);
    });
    this.app.post(
      "/sentry/webhook",
      express.json({
        limit: "1mb",
        verify: (req, _res, buf) => {
          (req as RawBodyRequest).rawBody = buf;
        },
      }),
      async (req, res) => {
        const secret = this.sentryWebhook?.getSecret();
        const signature = req.header("sentry-hook-signature");
        const raw = (req as RawBodyRequest).rawBody;
        if (!this.sentryWebhook || !secret || !signature || !raw || !sentrySignatureMatches(raw, secret, signature)) {
          metricCount("sentry.webhooks", 1, { accepted: false });
          res.status(403).send("Forbidden");
          return;
        }
        metricCount("sentry.webhooks", 1, { accepted: true });
        await this.sentryWebhook.onEvent().catch(() => {});
        res.status(200).send("ok");
      }
    );

    // Resend delivery webhook (the email delivery log). Svix signs the RAW
    // body; an unverifiable delivery is a 403. A storage failure is a 500 so
    // Resend retries it (the event row is keyed by svix-id, so a retry of a
    // half-stored delivery is harmless).
    this.app.post(
      "/resend/webhook",
      express.json({
        limit: "1mb",
        verify: (req, _res, buf) => {
          (req as RawBodyRequest).rawBody = buf;
        },
      }),
      async (req, res) => {
        const raw = (req as RawBodyRequest).rawBody;
        if (!this.resendWebhook || !raw) {
          res.status(403).send("Forbidden");
          return;
        }
        try {
          const outcome = await this.resendWebhook.handle(raw, {
            id: req.header("svix-id") ?? null,
            timestamp: req.header("svix-timestamp") ?? null,
            signature: req.header("svix-signature") ?? null,
          });
          if (outcome === "forbidden") {
            res.status(403).send("Forbidden");
            return;
          }
          res.status(200).send("ok");
        } catch (e) {
          httpLog.error("resend webhook store failed", e);
          res.status(500).send("retry later");
        }
      }
    );

    // Last middleware: reports unhandled route errors to Sentry (Express 5
    // forwards rejected async handlers here automatically). The route-level
    // try/catches above still own the HTTP response shape.
    Sentry.setupExpressErrorHandler(this.app);
  }

  private allowPanelIp(ip: string | undefined): boolean {
    const key = ip ?? "unknown";
    const now = Date.now();
    if (this.panelIpHits.size > PANEL_IP_MAX_KEYS) this.panelIpHits.clear(); // crude cap — throttle state, not audit data
    const hits = (this.panelIpHits.get(key) ?? []).filter((t) => now - t < PANEL_IP_WINDOW_MS);
    if (hits.length >= PANEL_IP_LIMIT_PER_MIN) {
      this.panelIpHits.set(key, hits);
      return false;
    }
    hits.push(now);
    this.panelIpHits.set(key, hits);
    return true;
  }

  start(): void {
    this.app.listen(this.config.server.port, () => {
      httpLog.info("callback server listening", { "server.port": this.config.server.port });
    });
  }
}

// Constant-time comparison over hashes so differing lengths don't throw.
function signatureMatches(raw: Buffer, secret: string, header: string): boolean {
  const expected = `sha1=${createHmac("sha1", secret).update(raw).digest("hex")}`;
  const a = createHash("sha256").update(header).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// Canvas Kit signs with plain hex HMAC-SHA256 (no prefix) in X-Body-Signature.
function canvasSignatureMatches(raw: Buffer, secret: string, header: string): boolean {
  const expected = createHmac("sha256", secret).update(raw).digest("hex");
  const a = createHash("sha256").update(header.trim().toLowerCase()).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

// Sentry internal integrations sign with plain hex HMAC-SHA256 (no prefix) in
// sentry-hook-signature. Exported for direct unit testing.
export function sentrySignatureMatches(raw: Buffer, secret: string, header: string): boolean {
  const expected = createHmac("sha256", secret).update(raw).digest("hex");
  const a = createHash("sha256").update(header.trim().toLowerCase()).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}
