import crypto from "crypto";
import { BotConfig } from "../config";
import { SessionStore } from "./SessionStore";

// The OAuth state is bound to the Discord user who pressed Start Here, not to
// the browser that finishes the flow, so anyone can send their link to someone
// else. The callback therefore stores nothing: it shows a code in the browser,
// and the link is stored only once the Discord user it is bound to types that
// code back into Discord. Whoever opened another person's link sees whose
// Discord account it is for and keeps the code.
const LINK_TTL_MS = 10 * 60_000;
const MAX_CODE_ATTEMPTS = 5;
const MAX_PENDING = 1000;
// Crockford base32 (no I/L/O/U): unambiguous when read off a screen and typed.
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

interface PendingLink {
  accessToken: string;
  postizUserId?: string;
  stripeCustomerId?: string;
  code: string;
  attempts: number;
  createdAt: number;
}

export type LinkOutcome = "linked" | "mismatch" | "locked_out" | "none";

export class OAuthManager {
  // Memory only on purpose: a restart drops half-finished links, and the
  // person presses Start Here again.
  private links = new Map<string, PendingLink>(); // by Discord user id
  private names = new Map<string, { name: string; at: number }>(); // by OAuth state

  constructor(
    private config: BotConfig,
    private sessionStore: SessionStore
  ) {}

  async generateAuthUrl(discordUserId: string, channelId: string, interactionToken?: string, discordName?: string): Promise<string> {
    const state = crypto.randomBytes(32).toString("hex");
    await this.sessionStore.addPendingAuth(state, discordUserId, channelId, interactionToken);
    if (discordName) {
      this.prune();
      this.names.set(state, { name: discordName.slice(0, 64), at: Date.now() });
    }

    const params = new URLSearchParams({
      client_id: this.config.postiz.clientId,
      response_type: "code",
      state,
    });

    return `${this.config.postiz.frontendUrl}/oauth/authorize?${params.toString()}`;
  }

  async exchangeCode(code: string): Promise<{ accessToken: string; postizUserId?: string; stripeCustomerId?: string }> {
    const response = await fetch(`${this.config.postiz.apiUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "authorization_code",
        code,
        client_id: this.config.postiz.clientId,
        client_secret: this.config.postiz.clientSecret,
      }),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(`Token exchange failed: ${(error as any).error || response.statusText}`);
    }

    const data = (await response.json()) as { access_token: string; id?: string; cus?: string };
    return { accessToken: data.access_token, postizUserId: data.id, stripeCustomerId: data.cus };
  }

  // The GET /callback page: whose Discord account this state links to. Reads
  // without consuming, so opening the page changes nothing.
  async describeState(state: string): Promise<{ discordUserId: string; discordName: string | null } | null> {
    const pending = await this.sessionStore.peekPendingAuth(state);
    if (!pending) return null;
    return { discordUserId: pending.discordUserId, discordName: this.names.get(state)?.name ?? null };
  }

  // The confirmed POST /callback: consumes the state, exchanges the code and
  // holds the result until the Discord user types the returned code.
  async handleCallback(
    code: string,
    state: string
  ): Promise<{ discordUserId: string; channelId: string; interactionToken: string | null; linkCode: string }> {
    const pending = await this.sessionStore.consumePendingAuth(state);
    this.names.delete(state);
    if (!pending) {
      throw new Error("Invalid or expired state parameter");
    }

    const { accessToken, postizUserId, stripeCustomerId } = await this.exchangeCode(code);
    this.prune();
    const linkCode = newLinkCode();
    this.links.delete(pending.discordUserId);
    this.links.set(pending.discordUserId, { accessToken, postizUserId, stripeCustomerId, code: linkCode, attempts: 0, createdAt: Date.now() });

    return { discordUserId: pending.discordUserId, channelId: pending.channelId, interactionToken: pending.interactionToken, linkCode };
  }

  hasPendingLink(discordUserId: string): boolean {
    this.prune();
    return this.links.has(discordUserId);
  }

  // Called from Discord with the invoker's own id, never one from a custom id.
  async completeLink(discordUserId: string, rawCode: string): Promise<LinkOutcome> {
    this.prune();
    const link = this.links.get(discordUserId);
    if (!link) return "none";
    if (!codesMatch(normalizeLinkCode(rawCode), link.code)) {
      link.attempts += 1;
      if (link.attempts >= MAX_CODE_ATTEMPTS) {
        this.links.delete(discordUserId);
        return "locked_out";
      }
      return "mismatch";
    }
    this.links.delete(discordUserId);
    await this.sessionStore.setSession(discordUserId, link.accessToken, link.postizUserId, link.stripeCustomerId);
    return "linked";
  }

  private prune(): void {
    const cutoff = Date.now() - LINK_TTL_MS;
    for (const [id, link] of this.links) if (link.createdAt < cutoff) this.links.delete(id);
    for (const [state, entry] of this.names) if (entry.at < cutoff) this.names.delete(state);
    while (this.links.size >= MAX_PENDING) {
      const oldest = this.links.keys().next().value;
      if (oldest === undefined) break;
      this.links.delete(oldest);
    }
    while (this.names.size >= MAX_PENDING) {
      const oldest = this.names.keys().next().value;
      if (oldest === undefined) break;
      this.names.delete(oldest);
    }
  }
}

function newLinkCode(): string {
  const bytes = crypto.randomBytes(8);
  let s = "";
  for (let i = 0; i < 8; i++) s += CROCKFORD[bytes[i] % 32];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

// Accepts the code with or without the hyphen, in any case.
export function normalizeLinkCode(raw: string): string {
  const s = raw.toUpperCase().replace(/[^0-9A-Z]/g, "");
  return s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

function codesMatch(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
