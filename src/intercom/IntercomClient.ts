import { SettingsStore } from "../config/SettingsStore";
import { bodyHash } from "./renderDiscordMarkdown";
import {
  IntercomAdmin,
  IntercomSweepConversation,
  IntercomSweepTicket,
  IntercomTicketState,
  IntercomTicketStateChange,
  IntercomTicketStateView,
  IntercomTicketType,
  IntercomWebhookPart,
} from "./types";

// Thrown for non-2xx responses so the outbox scheduler can classify transient
// (retry) vs permanent (dead-letter) failures by HTTP status.
export class IntercomHttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "IntercomHttpError";
  }
}

const API_VERSION = "2.15";

// Single-credential client: one access token (Bearer) for everything, pinned
// to a fixed API version. Contact-authored posts use the reply endpoint's
// `type:"user"` variant; admin-side actions carry an explicit admin_id (the
// author resolution (Operator first, configured admin fallback) lives in the
// outbox scheduler, not here).
//
// Settings come from SettingsStore (edited live via /config), so every call
// re-reads them and changes apply without a restart. No multipart anywhere:
// attachments are passed by URL only.
export class IntercomClient {
  constructor(private settingsStore: SettingsStore) {}

  private baseUrl(): string {
    switch (this.settingsStore.intercomRegion()) {
      case "eu":
        return "https://api.eu.intercom.io";
      case "au":
        return "https://api.au.intercom.io";
      default:
        return "https://api.intercom.io";
    }
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.settingsStore.intercomAccessToken() ?? ""}`,
      "Intercom-Version": API_VERSION,
      Accept: "application/json",
    };
  }

  // Every call gets a hard timeout: a single hung request must never freeze the
  // outbox drainer (its overlap guard would otherwise block all future ticks).
  private static readonly REQUEST_TIMEOUT_MS = 30_000;

  private async parse<T>(response: Response, what: string): Promise<T> {
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      const errors = (error as { errors?: Array<{ message?: string }> }).errors;
      const detail =
        errors?.map((e) => e.message).filter(Boolean).join("; ") ||
        (error as { message?: string }).message ||
        response.statusText;
      // Intercom rate limiting: no documented Retry-After; derive the wait from
      // X-RateLimit-Reset (unix seconds) when present.
      let retryAfterSeconds: number | undefined;
      const retryAfter = parseInt(response.headers.get("retry-after") ?? "", 10);
      if (Number.isFinite(retryAfter)) {
        retryAfterSeconds = retryAfter;
      } else if (response.status === 429) {
        const reset = parseInt(response.headers.get("x-ratelimit-reset") ?? "", 10);
        if (Number.isFinite(reset)) {
          retryAfterSeconds = Math.max(1, reset - Math.floor(Date.now() / 1000));
        }
      }
      throw new IntercomHttpError(response.status, `Intercom ${what} ${response.status}: ${detail}`, retryAfterSeconds);
    }
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async json<T>(path: string, method: string, body: unknown, what: string): Promise<T> {
    const response = await fetch(`${this.baseUrl()}${path}`, {
      method,
      headers: { ...this.headers(), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(IntercomClient.REQUEST_TIMEOUT_MS),
    });
    return this.parse<T>(response, what);
  }

  // ---- Identity ----

  async getMe(): Promise<{
    id: string;
    name?: string | null;
    email?: string | null;
    region?: string | null;
    appIdCode?: string | null;
  }> {
    const data = await this.json<{
      id?: string | number;
      name?: string;
      email?: string;
      app?: { region?: string; id_code?: string };
    }>("/me", "GET", undefined, "me");
    if (data.id == null) throw new IntercomHttpError(500, "Intercom me: missing id in response");
    return {
      id: String(data.id),
      name: data.name ?? null,
      email: data.email ?? null,
      region: data.app?.region ?? null,
      // The workspace id ("d7n4qsa4"): inbox links carry it, and the Intercom
      // Queue sign-in compares it with the teammate's own workspace.
      appIdCode: data.app?.id_code ?? null,
    };
  }

  async listAdmins(): Promise<IntercomAdmin[]> {
    // display_avatar=true: without it the endpoint omits avatars entirely
    // (defaults to false); the avatar arrives as a plain URL string here.
    const data = await this.json<{
      admins?: Array<{
        id?: string | number;
        name?: string;
        email?: string;
        avatar?: { image_url?: string | null } | string | null;
        away_mode_enabled?: boolean;
        away_mode_reassign?: boolean;
        has_inbox_seat?: boolean;
      }>;
    }>("/admins?display_avatar=true", "GET", undefined, "admins");
    return (data.admins ?? [])
      .filter((a) => a.id != null)
      .map((a) => ({
        id: String(a.id),
        name: a.name ?? null,
        email: a.email ?? null,
        avatarUrl: typeof a.avatar === "string" ? a.avatar : a.avatar?.image_url ?? null,
        awayModeEnabled: a.away_mode_enabled === true,
        hasInboxSeat: a.has_inbox_seat !== false, // absent field = assume seated
      }));
  }

  // Team membership (admin_ids): the assignment-pool source.
  async getTeam(teamId: string): Promise<{ id: string; name: string; adminIds: string[] } | null> {
    try {
      const data = await this.json<{ id?: string | number; name?: string; admin_ids?: Array<string | number> }>(
        `/teams/${encodeURIComponent(teamId)}`,
        "GET",
        undefined,
        "team"
      );
      if (data.id == null) return null;
      return {
        id: String(data.id),
        name: data.name ?? `Team ${data.id}`,
        adminIds: (data.admin_ids ?? []).map((x) => String(x)),
      };
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
  }

  async listTeams(): Promise<Array<{ id: string; name: string }>> {
    const data = await this.json<{ teams?: Array<{ id?: string | number; name?: string }> }>(
      "/teams",
      "GET",
      undefined,
      "teams"
    );
    return (data.teams ?? [])
      .filter((t) => t.id != null)
      .map((t) => ({ id: String(t.id), name: t.name ?? `Team ${t.id}` }));
  }

  private teamNameCache: { fetchedAt: number; byId: Map<string, string> } | null = null;

  // Team id → name via one cached /teams fetch (~5 min TTL, so a team created
  // or renamed mid-window resolves late). Never throws: team names only
  // decorate reminder notes and must not fail them.
  async getTeamNameCached(teamId: string): Promise<string | null> {
    const TTL_MS = 5 * 60_000;
    try {
      if (!this.teamNameCache || Date.now() - this.teamNameCache.fetchedAt >= TTL_MS) {
        const teams = await this.listTeams();
        this.teamNameCache = { fetchedAt: Date.now(), byId: new Map(teams.map((t) => [t.id, t.name])) };
      }
      return this.teamNameCache.byId.get(teamId) ?? null;
    } catch {
      return this.teamNameCache?.byId.get(teamId) ?? null;
    }
  }

  // ---- Contacts ----

  // A note on the CUSTOMER rather than on a conversation. The conversation-note
  // path (onTicketNote) silently does nothing when the customer has no open
  // ticket, which is the common case for somebody who disputed instead of
  // writing to us, so an auto-resolve needs this one to leave a trace support
  // will actually see.
  async addContactNote(contactId: string, body: string, adminId: string): Promise<boolean> {
    try {
      await this.json(`/contacts/${encodeURIComponent(contactId)}/notes`, "POST", { body, admin_id: adminId }, "contact note");
      return true;
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return false;
      throw e;
    }
  }

  async findContactByExternalId(externalId: string): Promise<{ id: string } | null> {
    try {
      const data = await this.json<{ id?: string | number }>(
        `/contacts/find_by_external_id/${encodeURIComponent(externalId)}`,
        "GET",
        undefined,
        "contact find"
      );
      return data.id != null ? { id: String(data.id) } : null;
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
  }

  // Fallback lookup for create-conflicts (find_by_external_id should normally hit).
  async searchContactByExternalId(externalId: string): Promise<{ id: string } | null> {
    const data = await this.json<{ data?: Array<{ id?: string | number }> }>(
      "/contacts/search",
      "POST",
      { query: { field: "external_id", operator: "=", value: externalId } },
      "contact search"
    );
    const hit = data.data?.[0];
    return hit?.id != null ? { id: String(hit.id) } : null;
  }

  // role "user" + external_id, deliberately NO email: the customer lives in
  // Discord and Intercom must never gain an email channel to them (delivery is
  // the webhook → Discord relay).
  async createContact(input: {
    externalId: string;
    name: string;
    customAttributes?: Record<string, unknown>;
    avatarUrl?: string;
  }): Promise<{ id: string }> {
    const data = await this.json<{ id?: string | number }>(
      "/contacts",
      "POST",
      {
        role: "user",
        external_id: input.externalId,
        name: input.name,
        ...(input.avatarUrl ? { avatar: input.avatarUrl } : {}),
        ...(input.customAttributes && Object.keys(input.customAttributes).length > 0
          ? { custom_attributes: input.customAttributes }
          : {}),
      },
      "contact create"
    );
    if (data.id == null) throw new IntercomHttpError(500, "Intercom contact create: missing id in response");
    return { id: String(data.id) };
  }

  // Email-identified contact for the Sentry feedback import: the ONE create
  // path that deliberately gives Intercom an email channel: agent replies to
  // these conversations fall back to email, and the submitter's email reply
  // threads back in. Role "user" (not "lead") so a returning submitter matches
  // the same record instead of accreting lead/user duplicate pairs. No
  // external_id: these are not Discord customers.
  async createEmailContact(input: { email: string; name?: string | null }): Promise<{ id: string }> {
    const data = await this.json<{ id?: string | number }>(
      "/contacts",
      "POST",
      { role: "user", email: input.email, ...(input.name ? { name: input.name } : {}) },
      "contact create"
    );
    if (data.id == null) throw new IntercomHttpError(500, "Intercom contact create: missing id in response");
    return { id: String(data.id) };
  }

  // Intercom's "delete contact" only ARCHIVES; find/search are blind to
  // archived records, so a re-created contact 409s ("...archived contact...
  // id=X"). Reactivating by id lets the contact author conversations again.
  // Idempotent for retries: unarchiving a live contact returns it, not an error.
  async unarchiveContact(contactId: string): Promise<void> {
    await this.json(`/contacts/${encodeURIComponent(contactId)}/unarchive`, "POST", undefined, "contact unarchive");
  }

  // Existence/archived probe for the 404 self-heal and the create-conflict
  // ladder: a merged or hard-deleted contact must be re-resolved, an archived
  // one merely unarchived. Role comes along because a conflict resolved by id
  // still has to pick the conversation's from-type.
  async getContact(contactId: string): Promise<{ id: string; archived: boolean; role: "user" | "lead" | null } | null> {
    try {
      const data = await this.json<{ id?: string | number; archived?: boolean; role?: string }>(
        `/contacts/${encodeURIComponent(contactId)}`,
        "GET",
        undefined,
        "contact get"
      );
      return data.id != null
        ? {
            id: String(data.id),
            archived: data.archived === true,
            role: data.role === "user" || data.role === "lead" ? data.role : null,
          }
        : null;
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
  }

  // Name and email of one contact. null when it is gone.
  async getContactIdentity(contactId: string): Promise<{ name: string | null; email: string | null } | null> {
    try {
      const data = await this.json<{ name?: string | null; email?: string | null }>(
        `/contacts/${encodeURIComponent(contactId)}`,
        "GET",
        undefined,
        "contact get"
      );
      return { name: data.name?.trim() || null, email: data.email?.trim().toLowerCase() || null };
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
  }

  // Primary contact behind a conversation, for the conversations this bot did
  // NOT create: email, website Messenger, Sentry feedback imports. The Discord
  // bridge knows its customer from its own link table; everything else only
  // has whoever Intercom attached, so the email here is the one identifier
  // available to resolve them against the platform.
  async getConversationContact(
    conversationId: string
  ): Promise<{ contactId: string | null; email: string | null; name: string | null } | null> {
    try {
      const data = await this.json<{
        contacts?: { contacts?: Array<{ id?: string | number; email?: string | null; name?: string | null }> };
        source?: { author?: { type?: string; id?: string | number; email?: string | null; name?: string | null } };
      }>(`/conversations/${encodeURIComponent(conversationId)}`, "GET", undefined, "conversation contact");

      // contacts[] is the attached customer and is authoritative. The source
      // author is the fallback, but only when it IS the customer: on a
      // teammate-authored conversation the author is the admin, not them.
      const attached = data.contacts?.contacts?.[0];
      const author = data.source?.author;
      const authorIsCustomer = author?.type === "user" || author?.type === "lead" || author?.type === "contact";

      const contactId = attached?.id != null ? String(attached.id) : authorIsCustomer && author?.id != null ? String(author.id) : null;
      const email = attached?.email?.trim() || (authorIsCustomer ? author?.email?.trim() : null) || null;
      const name = attached?.name?.trim() || (authorIsCustomer ? author?.name?.trim() : null) || null;
      if (!contactId && !email) return null;
      return { contactId, email, name };
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
  }

  // EVERY contact attached to a conversation, not just the primary one.
  // Intercom's native "detect customers in forwarded emails" attaches the real
  // sender alongside the forwarder, so a forwarded thread legitimately has two:
  // this is the read that makes the extra one visible.
  async listConversationParticipants(
    conversationId: string
  ): Promise<Array<{ id: string; email: string | null }>> {
    const data = await this.json<{
      contacts?: { contacts?: Array<{ id?: string | number; email?: string | null }> };
    }>(`/conversations/${encodeURIComponent(conversationId)}`, "GET", undefined, "conversation participants");
    return (data.contacts?.contacts ?? [])
      .filter((c) => c.id != null)
      .map((c) => ({ id: String(c.id), email: c.email?.trim().toLowerCase() || null }));
  }

  // Attach a contact to a conversation as a participant: replies email them
  // from then on.
  async addConversationParticipant(conversationId: string, contactId: string, adminId: string): Promise<void> {
    await this.json(
      `/conversations/${encodeURIComponent(conversationId)}/customers`,
      "POST",
      { admin_id: adminId, customer: { intercom_user_id: contactId } },
      "conversation participant add"
    );
  }

  // Detach one contact from a conversation. Intercom refuses to remove the last
  // participant, and so does the caller, but the API is the backstop.
  //
  // Returns "unsupported" instead of throwing on 404/405: the endpoint's
  // availability varies by API version, and a caller that retries every sweep
  // on an endpoint this workspace does not have would loop forever.
  async removeConversationParticipant(
    conversationId: string,
    contactId: string,
    adminId: string
  ): Promise<"removed" | "unsupported"> {
    try {
      await this.json(
        `/conversations/${encodeURIComponent(conversationId)}/customers/${encodeURIComponent(contactId)}`,
        "DELETE",
        { admin_id: adminId },
        "conversation participant remove"
      );
      return "removed";
    } catch (e) {
      if (e instanceof IntercomHttpError && (e.status === 404 || e.status === 405)) return "unsupported";
      throw e;
    }
  }

  // Refreshes display identity on an existing contact (Discord names drift;
  // avatar was never set at create time). Never adds an email.
  async updateContact(
    contactId: string,
    input: { name?: string | null; avatarUrl?: string | null; customAttributes?: Record<string, unknown> }
  ): Promise<void> {
    const body: Record<string, unknown> = {};
    if (input.name) body.name = input.name;
    if (input.avatarUrl) body.avatar = input.avatarUrl;
    // Attributes are merged by Intercom, so only the changed keys are sent.
    if (input.customAttributes && Object.keys(input.customAttributes).length > 0) {
      body.custom_attributes = input.customAttributes;
    }
    if (Object.keys(body).length === 0) return;
    await this.json(`/contacts/${encodeURIComponent(contactId)}`, "PUT", body, "contact update");
  }

  // Contact custom attributes must be predefined in the workspace; this creates
  // the definition (idempotence handled by the caller treating "exists" as ok).
  async createContactAttribute(name: string, description: string): Promise<void> {
    await this.json("/data_attributes", "POST", { name, description, model: "contact", data_type: "string" }, "data attribute create");
  }

  // Email lookup (an email can map to lead + user duplicates). Role lets the
  // feedback import prefer the user record; the dispute-evidence context just
  // collects the ids.
  async searchContactsByEmail(email: string): Promise<Array<{ id: string; role: "user" | "lead" | null }>> {
    const data = await this.json<{ data?: Array<{ id?: string | number; role?: string }> }>(
      "/contacts/search",
      "POST",
      { query: { field: "email", operator: "=", value: email }, pagination: { per_page: 10 } },
      "contact search by email"
    );
    return (data.data ?? [])
      .filter((c) => c.id != null)
      .map((c) => ({ id: String(c.id), role: c.role === "user" || c.role === "lead" ? c.role : null }));
  }

  // ---- Conversations ----

  // Newest conversations a contact participates in: the dispute-evidence
  // context pulls their transcripts as customer_communication material.
  async searchConversationsByContact(
    contactId: string,
    limit = 5
  ): Promise<Array<{ id: string; createdAt: Date | null }>> {
    const data = await this.json<{
      conversations?: Array<{ id?: string | number; created_at?: number }>;
    }>(
      "/conversations/search",
      "POST",
      {
        query: { field: "contact_ids", operator: "=", value: contactId },
        pagination: { per_page: Math.min(limit, 25) },
      },
      "conversation search"
    );
    return (data.conversations ?? [])
      .filter((c) => c.id != null)
      .map((c) => ({ id: String(c.id), createdAt: c.created_at ? new Date(c.created_at * 1000) : null }))
      .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))
      .slice(0, limit);
  }

  // Full conversation rendered as plaintext (display_as=plaintext strips
  // Intercom's HTML bodies): the opening message plus every human-authored
  // comment, in order. Notes and bot parts are skipped: evidence needs the
  // actual customer/agent exchange.
  async getConversationTranscript(
    conversationId: string
  ): Promise<Array<{ author: string; at: Date | null; text: string }>> {
    const data = await this.json<{
      created_at?: number;
      source?: { body?: string | null; author?: { type?: string; name?: string | null } };
      conversation_parts?: {
        conversation_parts?: Array<{
          part_type?: string;
          body?: string | null;
          created_at?: number;
          author?: { type?: string; name?: string | null };
        }>;
      };
    }>(`/conversations/${encodeURIComponent(conversationId)}?display_as=plaintext`, "GET", undefined, "conversation get");

    const authorLabel = (author?: { type?: string; name?: string | null }) =>
      author?.type === "admin" || author?.type === "team" ? `agent${author.name ? ` ${author.name}` : ""}` : "customer";
    const out: Array<{ author: string; at: Date | null; text: string }> = [];
    if (data.source?.body?.trim()) {
      out.push({
        author: authorLabel(data.source.author),
        at: data.created_at ? new Date(data.created_at * 1000) : null,
        text: data.source.body.trim(),
      });
    }
    for (const part of data.conversation_parts?.conversation_parts ?? []) {
      if (part.part_type !== "comment" || !part.body?.trim()) continue;
      if (part.author?.type === "bot") continue;
      out.push({
        author: authorLabel(part.author),
        at: part.created_at ? new Date(part.created_at * 1000) : null,
        text: part.body.trim(),
      });
    }
    return out;
  }

  // The ticket a conversation was converted into (null when never converted).
  // Used by attachTicket to adopt an existing conversion instead of degrading
  // to a standalone ticket when convert 4xxes with "already converted".
  async getConversationTicketId(conversationId: string): Promise<string | null> {
    const data = await this.json<{ ticket?: { id?: string | number } | null }>(
      `/conversations/${encodeURIComponent(conversationId)}`,
      "GET",
      undefined,
      "conversation get"
    );
    return data.ticket?.id != null ? String(data.ticket.id) : null;
  }

  // Customer-responded flow, conversation side: the linked ticket, whether the
  // conversation is open (a ticket write reopens a closed or snoozed one), and
  // the raw parts. Null when the conversation is gone.
  async getConversationReplyView(conversationId: string): Promise<{
    ticketId: string | null;
    state: string | null;
    parts: IntercomWebhookPart[];
  } | null> {
    try {
      const data = await this.json<{
        state?: string;
        ticket?: { id?: string | number } | null;
        conversation_parts?: { conversation_parts?: IntercomWebhookPart[] };
      }>(`/conversations/${encodeURIComponent(conversationId)}`, "GET", undefined, "conversation get");
      return {
        ticketId: data.ticket?.id != null ? String(data.ticket.id) : null,
        state: data.state ?? null,
        parts: data.conversation_parts?.conversation_parts ?? [],
      };
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
  }

  // Customer-responded flow, ticket side: the live state (custom id +
  // category), the states the ticket's type allows, and the state-change
  // history from the ticket parts. Null when the ticket is gone.
  async getTicketStateView(ticketId: string): Promise<IntercomTicketStateView | null> {
    let data: RawTicket;
    try {
      data = await this.json(`/tickets/${encodeURIComponent(ticketId)}`, "GET", undefined, "ticket get");
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
    return parseTicketStateView(data, ticketId);
  }

  // Resolve-on-close sweep: one page of closed Customer tickets whose state is
  // not in the Resolved category. updatedSinceSec null walks the whole history
  // (the one-time backfill); otherwise only tickets touched since then.
  async searchClosedUnresolvedTickets(
    updatedSinceSec: number | null,
    startingAfter?: string | null
  ): Promise<{ items: IntercomTicketStateView[]; nextStartingAfter: string | null }> {
    const data = await this.json<{
      tickets?: RawTicket[];
      pages?: { next?: { starting_after?: string } | null };
    }>(
      "/tickets/search",
      "POST",
      {
        query: {
          operator: "AND",
          value: [
            { field: "open", operator: "=", value: false },
            // Search uses "request" even though returned tickets say "Customer".
            { field: "category", operator: "=", value: "request" },
            { field: "state", operator: "!=", value: "resolved" },
            ...(updatedSinceSec != null ? [{ field: "updated_at", operator: ">", value: updatedSinceSec }] : []),
          ],
        },
        pagination: { per_page: 150, ...(startingAfter ? { starting_after: startingAfter } : {}) },
      },
      "ticket search (resolve on close)"
    );
    return {
      items: (data.tickets ?? []).filter((t) => t.id != null).map((t) => parseTicketStateView(t, String(t.id))),
      nextStartingAfter: data.pages?.next?.starting_after ?? null,
    };
  }

  // Raw conversation parts (HTML bodies, author ids, attachments) newer than
  // `sinceUnixSeconds`: the none→bi gap heal feeds these through the normal
  // webhook relay path.
  async getConversationPartsSince(
    conversationId: string,
    sinceUnixSeconds: number
  ): Promise<IntercomWebhookPart[]> {
    const data = await this.json<{
      conversation_parts?: { conversation_parts?: IntercomWebhookPart[] };
    }>(`/conversations/${encodeURIComponent(conversationId)}`, "GET", undefined, "conversation get");
    return (data.conversation_parts?.conversation_parts ?? []).filter(
      (p) => (p.created_at ?? 0) > sinceUnixSeconds
    );
  }

  // Source-level view of one conversation for the forwarded-email converter:
  // plaintext bodies (display_as=plaintext: no HTML stripping needed), the
  // opening message's author identity, attachments (signed URLs expire, so
  // fetch fresh right before re-uploading), and whether a human teammate
  // already engaged (comment/note part authored by admin/team: assignment and
  // state parts don't count as engagement).
  async getConversationSource(conversationId: string): Promise<{
    createdAt: Date | null;
    open: boolean;
    state: string | null;
    subject: string | null;
    authorType: string | null;
    authorId: string | null;
    authorEmail: string | null;
    bodyPlain: string;
    attachments: Array<{ name: string; url: string; contentType: string | null }>;
    teamAssigneeId: string | null;
    hasAgentPart: boolean;
  }> {
    const data = await this.json<{
      created_at?: number;
      open?: boolean;
      state?: string;
      team_assignee_id?: number | string | null;
      source?: {
        subject?: string | null;
        body?: string | null;
        author?: { type?: string; id?: string | number; email?: string | null };
        attachments?: Array<{ name?: string | null; url?: string | null; content_type?: string | null }>;
      };
      conversation_parts?: { conversation_parts?: IntercomWebhookPart[] };
    }>(`/conversations/${encodeURIComponent(conversationId)}?display_as=plaintext`, "GET", undefined, "conversation get");
    const parts = data.conversation_parts?.conversation_parts ?? [];
    return {
      createdAt: data.created_at ? new Date(data.created_at * 1000) : null,
      open: data.open === true,
      state: data.state ?? null,
      subject: data.source?.subject?.trim() || null,
      authorType: data.source?.author?.type ?? null,
      authorId: data.source?.author?.id != null ? String(data.source.author.id) : null,
      authorEmail: data.source?.author?.email?.trim().toLowerCase() || null,
      bodyPlain: data.source?.body ?? "",
      attachments: (data.source?.attachments ?? [])
        .filter((a): a is { name?: string | null; url: string; content_type?: string | null } => typeof a.url === "string" && a.url.length > 0)
        .map((a) => ({ name: a.name?.trim() || "attachment", url: a.url, contentType: a.content_type ?? null })),
      teamAssigneeId:
        data.team_assignee_id != null && String(data.team_assignee_id) !== "0" ? String(data.team_assignee_id) : null,
      hasAgentPart: parts.some(
        (p) =>
          (p.author?.type === "admin" || p.author?.type === "team") &&
          (p.part_type === "comment" || p.part_type === "note")
      ),
    };
  }

  // Contact-initiated conversation. The response is a Message object; the
  // conversation id lives in its conversation_id field. fromType must match
  // the contact's role: Intercom rejects type "user" with a lead id (the
  // feedback import passes "lead" when reusing a lead-role email match).
  async createConversation(contactId: string, body: string, createdAtIso?: string, fromType: "user" | "lead" = "user"): Promise<string> {
    const data = await this.json<{ conversation_id?: string | number }>(
      "/conversations",
      "POST",
      {
        from: { type: fromType, id: contactId },
        body,
        ...(createdAtIso ? { created_at: toUnix(createdAtIso) } : {}),
      },
      "conversation create"
    );
    if (data.conversation_id == null) {
      throw new IntercomHttpError(500, "Intercom conversation create: missing conversation_id in response");
    }
    return String(data.conversation_id);
  }

  async conversationExists(conversationId: string): Promise<boolean> {
    try {
      await this.json(`/conversations/${encodeURIComponent(conversationId)}`, "GET", undefined, "conversation get");
      return true;
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return false;
      throw e;
    }
  }

  // Posts as the contact (true attribution, no name prefix). Loop safety for
  // these rests on the webhook handler only relaying admin/bot-authored parts.
  // Returns the created part id (same body-hash resolution as replyAsAdmin) so
  // the message map can power later redaction; null when unresolvable.
  async replyAsContact(
    conversationId: string,
    input: { intercomUserId: string; body: string; createdAtIso?: string; attachmentUrls?: string[] }
  ): Promise<{ partId: string | null }> {
    const data = await this.json<{
      conversation_parts?: {
        conversation_parts?: Array<{ id?: string | number; body?: string | null; author?: { type?: string } }>;
      };
    }>(
      `/conversations/${encodeURIComponent(conversationId)}/reply`,
      "POST",
      {
        message_type: "comment",
        type: "user",
        intercom_user_id: input.intercomUserId,
        body: input.body,
        ...(input.createdAtIso ? { created_at: toUnix(input.createdAtIso) } : {}),
        ...(input.attachmentUrls?.length ? { attachment_urls: input.attachmentUrls } : {}),
      },
      "contact reply"
    );
    const parts = data.conversation_parts?.conversation_parts ?? [];
    const sentHash = bodyHash(input.body);
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i];
      const authorType = part.author?.type;
      if (part.id != null && (authorType === "user" || authorType === "lead") && bodyHash(part.body ?? "") === sentHash) {
        return { partId: String(part.id) };
      }
    }
    return { partId: null };
  }

  // Redacts (deletes) a conversation part: Intercom replaces the content with
  // a native "This message was deleted" tombstone. 404 = part/conversation
  // gone, 403 = token lacks the redact permission; both are the caller's cue
  // to fall back to the appended-note mirror.
  async redactConversationPart(conversationId: string, conversationPartId: string): Promise<void> {
    await this.json(
      "/conversations/redact",
      "POST",
      {
        type: "conversation_part",
        conversation_id: conversationId,
        conversation_part_id: conversationPartId,
      },
      "conversation part redact"
    );
  }

  // Admin comment or note. Returns the id of the just-created part so the
  // caller can record it in the echo ledger. Resolution: newest part authored
  // by this admin whose normalized body matches what we sent (per-ticket FIFO
  // means the bridge never has two in-flight posts per conversation, so
  // ambiguity only arises with a same-admin human: the body match resolves
  // it); falls back to the newest same-author part.
  async replyAsAdmin(
    conversationId: string,
    input: { adminId: string; body: string; note?: boolean; createdAtIso?: string; attachmentUrls?: string[] }
  ): Promise<{ partId: string | null }> {
    const data = await this.json<{
      conversation_parts?: {
        conversation_parts?: Array<{ id?: string | number; body?: string | null; author?: { id?: string | number } }>;
      };
    }>(
      `/conversations/${encodeURIComponent(conversationId)}/reply`,
      "POST",
      {
        message_type: input.note ? "note" : "comment",
        type: "admin",
        admin_id: input.adminId,
        body: input.body,
        ...(input.createdAtIso ? { created_at: toUnix(input.createdAtIso) } : {}),
        ...(input.attachmentUrls?.length ? { attachment_urls: input.attachmentUrls } : {}),
      },
      "admin reply"
    );
    const parts = data.conversation_parts?.conversation_parts ?? [];
    const sentHash = bodyHash(input.body);
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i];
      if (part.id != null && String(part.author?.id ?? "") === input.adminId && bodyHash(part.body ?? "") === sentHash) {
        return { partId: String(part.id) };
      }
    }
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i];
      if (part.id != null && String(part.author?.id ?? "") === input.adminId) {
        return { partId: String(part.id) };
      }
    }
    const last = parts[parts.length - 1];
    return { partId: last?.id != null ? String(last.id) : null };
  }

  // Find-or-create by name (tag names are case-insensitive unique per workspace).
  async findOrCreateTag(name: string): Promise<{ id: string }> {
    const data = await this.json<{ id?: string | number }>("/tags", "POST", { name }, "tag create");
    if (data.id == null) throw new IntercomHttpError(500, "Intercom tag create: missing id in response");
    return { id: String(data.id) };
  }

  async tagConversation(conversationId: string, tagId: string, adminId: string): Promise<void> {
    await this.json(
      `/conversations/${encodeURIComponent(conversationId)}/tags`,
      "POST",
      { id: tagId, admin_id: adminId },
      "conversation tag"
    );
  }

  // The DELETE variant requires the acting admin in the body. 404 = the tag is
  // already gone: that IS the desired end state, so it's swallowed.
  async untagConversation(conversationId: string, tagId: string, adminId: string): Promise<void> {
    try {
      await this.json(
        `/conversations/${encodeURIComponent(conversationId)}/tags/${encodeURIComponent(tagId)}`,
        "DELETE",
        { admin_id: adminId },
        "conversation untag"
      );
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return;
      throw e;
    }
  }

  // Conversation custom attributes must be predefined in Intercom's UI
  // (Settings → Data → Conversations): the data_attributes API only covers
  // contact/company models, so writes 4xx until the definitions exist.
  async setConversationAttributes(conversationId: string, attributes: Record<string, unknown>): Promise<void> {
    await this.json(
      `/conversations/${encodeURIComponent(conversationId)}`,
      "PUT",
      { custom_attributes: attributes },
      "conversation update"
    );
  }

  // Manage endpoint: route the conversation to a team inbox. Posting an
  // assignment part that re-routes to the team it is already on is rejected
  // with 422 "already assigned to the specified assignee", but that IS the
  // desired end state (idempotent re-run of the creation-time assignment), so
  // it's swallowed as success rather than surfaced as a failure.
  async assignConversationToTeam(conversationId: string, teamId: string, adminId: string): Promise<void> {
    try {
      await this.json(
        `/conversations/${encodeURIComponent(conversationId)}/parts`,
        "POST",
        { message_type: "assignment", type: "team", admin_id: adminId, assignee_id: teamId },
        "conversation assignment"
      );
    } catch (e) {
      if (isAlreadyAssignedError(e)) return;
      throw e;
    }
  }

  // Manage endpoint: assign the conversation to an individual teammate
  // (admin_id = acting assigner, assignee_id = recipient). Same idempotent 422
  // swallow as the team variant.
  async assignConversationToAdmin(conversationId: string, assigneeAdminId: string, actingAdminId: string): Promise<void> {
    try {
      await this.json(
        `/conversations/${encodeURIComponent(conversationId)}/parts`,
        "POST",
        { message_type: "assignment", type: "admin", admin_id: actingAdminId, assignee_id: assigneeAdminId },
        "conversation admin assignment"
      );
    } catch (e) {
      if (isAlreadyAssignedError(e)) return;
      throw e;
    }
  }

  // Manage endpoint: close/open the conversation (admin-authored part).
  async setConversationOpen(conversationId: string, open: boolean, adminId: string): Promise<void> {
    await this.json(
      `/conversations/${encodeURIComponent(conversationId)}/parts`,
      "POST",
      open
        ? { message_type: "open", admin_id: adminId }
        : { message_type: "close", type: "admin", admin_id: adminId },
      open ? "conversation open" : "conversation close"
    );
  }

  // ---- Tickets ----

  // Convert is the ONLY way to get a conversation-bound customer ticket
  // (create-with-conversation_to_link_id is invalid for customer types).
  async convertToTicket(
    conversationId: string,
    ticketTypeId: string,
    attributes?: Record<string, unknown>
  ): Promise<{ ticketId: string }> {
    const data = await this.json<{ id?: string | number }>(
      `/conversations/${encodeURIComponent(conversationId)}/convert`,
      "POST",
      {
        ticket_type_id: ticketTypeId,
        ...(attributes && Object.keys(attributes).length > 0 ? { attributes } : {}),
      },
      "convert to ticket"
    );
    if (data.id == null) throw new IntercomHttpError(500, "Intercom convert: missing ticket id in response");
    return { ticketId: String(data.id) };
  }

  // Fallback when convert is rejected. conversationToLinkId is valid for
  // back-office/tracker ticket types only (conversation↔customer-ticket links
  // can only be made by convert): callers retry without it on rejection, and
  // the link then only exists in our DB, cross-referenced via notes.
  async createTicket(input: {
    ticketTypeId: string;
    contactId: string;
    attributes?: Record<string, unknown>;
    createdAtIso?: string;
    conversationToLinkId?: string;
  }): Promise<{ ticketId: string }> {
    const data = await this.json<{ id?: string | number }>(
      "/tickets",
      "POST",
      {
        ticket_type_id: input.ticketTypeId,
        contacts: [{ id: input.contactId }],
        ...(input.attributes && Object.keys(input.attributes).length > 0 ? { ticket_attributes: input.attributes } : {}),
        ...(input.createdAtIso ? { created_at: toUnix(input.createdAtIso) } : {}),
        ...(input.conversationToLinkId ? { conversation_to_link_id: input.conversationToLinkId } : {}),
        skip_notifications: true,
      },
      "ticket create"
    );
    if (data.id == null) throw new IntercomHttpError(500, "Intercom ticket create: missing id in response");
    return { ticketId: String(data.id) };
  }

  // Custom state transitions, attribute writes and assignment. admin_id is
  // numeric in this endpoint's schema ("needed for workflows"); assigneeId
  // accepts an admin OR team id.
  async updateTicket(
    ticketId: string,
    input: {
      stateId?: string;
      attributes?: Record<string, unknown>;
      adminId?: string;
      assigneeId?: string;
      // Ticket open/closed flag: separate from the state; false fully closes
      // the ticket (state alone leaves it listed as an open ticket).
      open?: boolean;
    }
  ): Promise<{ open: boolean | null }> {
    const adminIdNum = input.adminId != null ? Number(input.adminId) : NaN;
    const attributes = input.attributes && Object.keys(input.attributes).length > 0 ? input.attributes : null;
    // The response is the updated ticket; its open flag tells the
    // resolve-on-close flow whether the write reopened the conversation.
    try {
      const data = await this.json<{ open?: boolean } | null>(
        `/tickets/${encodeURIComponent(ticketId)}`,
        "PUT",
        {
          ...(input.stateId ? { ticket_state_id: input.stateId } : {}),
          ...(attributes ? { ticket_attributes: attributes } : {}),
          ...(Number.isFinite(adminIdNum) ? { admin_id: adminIdNum } : {}),
          ...(input.assigneeId ? { assignee_id: input.assigneeId } : {}),
          ...(input.open !== undefined ? { open: input.open } : {}),
          skip_notifications: true,
        },
        "ticket update"
      );
      return { open: typeof data?.open === "boolean" ? data.open : null };
    } catch (e) {
      // An assignee-only write to the assignee the ticket already has: the
      // desired end state, as for the conversation assignments above. With
      // other fields in the same write the 422 says nothing about them.
      const assigneeOnly = input.assigneeId && !input.stateId && !attributes && input.open === undefined;
      if (assigneeOnly && isAlreadyAssignedError(e)) return { open: null };
      throw e;
    }
  }

  async ticketExists(ticketId: string): Promise<boolean> {
    try {
      await this.json(`/tickets/${encodeURIComponent(ticketId)}`, "GET", undefined, "ticket get");
      return true;
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return false;
      throw e;
    }
  }

  // ---- Inactivity sweeper reads/writes (native/unbridged objects) ----

  // Fresh idle-detection fields for ONE conversation: the sweeper's pre-close
  // re-check (its page snapshot can be minutes stale by the time a close
  // fires). Null on 404 (conversation deleted meanwhile).
  async getConversationIdleStats(conversationId: string): Promise<{
    state: string;
    createdAt: Date | null;
    lastContactReplyAt: Date | null;
    lastAdminReplyAt: Date | null;
    teamAssigneeId: string | null;
  } | null> {
    try {
      const data = await this.json<{
        state?: string;
        created_at?: number;
        team_assignee_id?: number | string | null;
        statistics?: {
          last_contact_reply_at?: number | null;
          last_admin_reply_at?: number | null;
        } | null;
      }>(`/conversations/${encodeURIComponent(conversationId)}`, "GET", undefined, "conversation get (idle stats)");
      return {
        state: data.state ?? "open",
        createdAt: data.created_at ? new Date(data.created_at * 1000) : null,
        lastContactReplyAt: data.statistics?.last_contact_reply_at
          ? new Date(data.statistics.last_contact_reply_at * 1000)
          : null,
        lastAdminReplyAt: data.statistics?.last_admin_reply_at
          ? new Date(data.statistics.last_admin_reply_at * 1000)
          : null,
        teamAssigneeId: data.team_assignee_id != null ? String(data.team_assignee_id) : null,
      };
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
  }

  // One page of open conversations with the idle-detection fields. The sweeper
  // pages through the whole workspace; per_page 150 is the search maximum.
  async searchOpenConversations(startingAfter?: string | null): Promise<{
    items: IntercomSweepConversation[];
    nextStartingAfter: string | null;
  }> {
    const data = await this.json<{
      conversations?: Array<{
        id?: string | number;
        state?: string;
        created_at?: number;
        waiting_since?: number | null;
        snoozed_until?: number | null;
        team_assignee_id?: number | string | null;
        admin_assignee_id?: number | string | null;
        custom_attributes?: Record<string, unknown> | null;
        contacts?: { contacts?: Array<{ id?: string | number }> } | null;
        statistics?: {
          first_admin_reply_at?: number | null;
          last_contact_reply_at?: number | null;
          last_admin_reply_at?: number | null;
        } | null;
      }>;
      pages?: { next?: { starting_after?: string } | null };
    }>(
      "/conversations/search",
      "POST",
      {
        query: { field: "open", operator: "=", value: true },
        pagination: { per_page: 150, ...(startingAfter ? { starting_after: startingAfter } : {}) },
      },
      "conversation search (inactivity sweep)"
    );
    return {
      items: (data.conversations ?? [])
        .filter((c) => c.id != null)
        .map((c) => ({
          id: String(c.id),
          state: c.state ?? "open",
          createdAt: c.created_at ? new Date(c.created_at * 1000) : null,
          waitingSince: c.waiting_since ? new Date(c.waiting_since * 1000) : null,
          snoozedUntil: c.snoozed_until ? new Date(c.snoozed_until * 1000) : null,
          firstAdminReplyAt: c.statistics?.first_admin_reply_at
            ? new Date(c.statistics.first_admin_reply_at * 1000)
            : null,
          lastContactReplyAt: c.statistics?.last_contact_reply_at
            ? new Date(c.statistics.last_contact_reply_at * 1000)
            : null,
          lastAdminReplyAt: c.statistics?.last_admin_reply_at
            ? new Date(c.statistics.last_admin_reply_at * 1000)
            : null,
          teamAssigneeId: c.team_assignee_id != null && String(c.team_assignee_id) !== "0" ? String(c.team_assignee_id) : null,
          adminAssigneeId: c.admin_assignee_id != null && String(c.admin_assignee_id) !== "0" ? String(c.admin_assignee_id) : null,
          customAttributes: c.custom_attributes ?? {},
          // Ids only: the search projection carries no emails. Two or more is
          // the cheap pre-filter that keeps the forwarder-detach check off the
          // overwhelming majority of conversations.
          participantIds: (c.contacts?.contacts ?? []).filter((p) => p.id != null).map((p) => String(p.id)),
        })),
      nextStartingAfter: data.pages?.next?.starting_after ?? null,
    };
  }

  // One page of open tickets (native back-office/tracker work items included).
  async searchOpenTickets(startingAfter?: string | null): Promise<{
    items: IntercomSweepTicket[];
    nextStartingAfter: string | null;
  }> {
    const data = await this.json<{
      tickets?: Array<{
        id?: string | number;
        open?: boolean;
        updated_at?: number;
        created_at?: number;
        category?: string;
        team_assignee_id?: number | string | null;
      }>;
      pages?: { next?: { starting_after?: string } | null };
    }>(
      "/tickets/search",
      "POST",
      {
        query: { field: "open", operator: "=", value: true },
        pagination: { per_page: 150, ...(startingAfter ? { starting_after: startingAfter } : {}) },
      },
      "ticket search (inactivity sweep)"
    );
    return {
      items: (data.tickets ?? [])
        .filter((t) => t.id != null)
        .map((t) => ({
          id: String(t.id),
          category: t.category ?? null,
          updatedAt: t.updated_at ? new Date(t.updated_at * 1000) : null,
          createdAt: t.created_at ? new Date(t.created_at * 1000) : null,
          teamAssigneeId: t.team_assignee_id != null ? String(t.team_assignee_id) : null,
        })),
      nextStartingAfter: data.pages?.next?.starting_after ?? null,
    };
  }

  // ---- Intercom Queue reads (src/queue): raw pages, parsed by queueModel ----

  // One page of open conversations (snoozed included: open stays true while
  // snoozed). Raw objects, because the queue reads a wider projection than
  // the sweeper (source author, title, tags, the linked ticket). `created`
  // narrows it to one created_at slice, so the queue can walk several slices
  // at once instead of one long cursor.
  async searchOpenConversationsRaw(startingAfter?: string | null, created?: QueueCreatedRange): Promise<QueueRawPage> {
    return this.queueSearch(
      "/conversations/search",
      "conversations",
      queueQuery([{ field: "open", operator: "=", value: true }, ...createdFilters(created)]),
      startingAfter,
      "conversation search (queue)"
    );
  }

  // One page of open Customer tickets: the state (custom id, category, label)
  // and type the queue joins onto its conversations.
  async searchOpenCustomerTicketsRaw(startingAfter?: string | null, created?: QueueCreatedRange): Promise<QueueRawPage> {
    return this.queueSearch(
      "/tickets/search",
      "tickets",
      queueQuery([
        { field: "open", operator: "=", value: true },
        // Search uses "request" even though returned tickets say "Customer".
        { field: "category", operator: "=", value: "request" },
        ...createdFilters(created),
      ]),
      startingAfter,
      "ticket search (queue)"
    );
  }

  // The queue's catch-up read: every conversation touched after sinceSec,
  // closed ones included (that is how a close leaves the list).
  async searchConversationsUpdatedRaw(sinceSec: number, startingAfter?: string | null): Promise<QueueRawPage> {
    return this.queueSearch(
      "/conversations/search",
      "conversations",
      queueQuery([{ field: "updated_at", operator: ">", value: sinceSec }]),
      startingAfter,
      "conversation search (queue catch-up)"
    );
  }

  // Customer tickets touched after sinceSec, open or not.
  async searchCustomerTicketsUpdatedRaw(sinceSec: number, startingAfter?: string | null): Promise<QueueRawPage> {
    return this.queueSearch(
      "/tickets/search",
      "tickets",
      queueQuery([
        { field: "category", operator: "=", value: "request" },
        { field: "updated_at", operator: ">", value: sinceSec },
      ]),
      startingAfter,
      "ticket search (queue catch-up)"
    );
  }

  // One conversation as the queue reads it (the search projection plus its
  // parts). null when it is gone.
  async getConversationRaw(conversationId: string): Promise<unknown | null> {
    try {
      return await this.json<unknown>(`/conversations/${encodeURIComponent(conversationId)}`, "GET", undefined, "conversation get (queue)");
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
  }

  // One page of conversations for any search query (raw objects).
  async searchConversationsByQueryRaw(query: object, startingAfter?: string | null): Promise<QueueRawPage> {
    return this.queueSearch("/conversations/search", "conversations", query, startingAfter, "conversation search");
  }

  // One ticket as the queue reads it (state and type). null when it is gone.
  async getTicketRaw(ticketId: string): Promise<unknown | null> {
    try {
      return await this.json<unknown>(`/tickets/${encodeURIComponent(ticketId)}`, "GET", undefined, "ticket get (queue)");
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
  }

  private async queueSearch(
    path: string,
    listKey: "conversations" | "tickets",
    query: object,
    startingAfter: string | null | undefined,
    what: string
  ): Promise<QueueRawPage> {
    const data = await this.json<{ conversations?: unknown[]; tickets?: unknown[]; pages?: { next?: { starting_after?: string } | null } }>(
      path,
      "POST",
      { query, pagination: { per_page: 150, ...(startingAfter ? { starting_after: startingAfter } : {}) } },
      what
    );
    return { items: data[listKey] ?? [], nextStartingAfter: data.pages?.next?.starting_after ?? null };
  }

  // Admin note on a ticket (the sweeper's agent-idle nag for native tickets:
  // notes never notify the contact).
  async replyTicketAsAdmin(ticketId: string, input: { adminId: string; body: string; note?: boolean }): Promise<void> {
    await this.json(
      `/tickets/${encodeURIComponent(ticketId)}/reply`,
      "POST",
      {
        message_type: input.note === false ? "comment" : "note",
        type: "admin",
        admin_id: input.adminId,
        body: input.body,
      },
      "ticket admin reply"
    );
  }

  // ---- Deletion (the /config "Wipe Intercom data" button) ----
  // Conversations and tickets are hard-deleted: they aren't keyed by
  // external_id, so they recreate cleanly on the next backfill. Contacts are
  // ARCHIVED, not deleted: DELETE /contacts is a *permanent* delete with a
  // 7-day grace during which the external_id can't be reused, which would block
  // the very next backfill. Archiving is reversible (see unarchiveContact), so a
  // re-backfill reuses the same contact via the create-409 → unarchive path.

  async deleteConversation(conversationId: string): Promise<void> {
    await this.json(`/conversations/${encodeURIComponent(conversationId)}`, "DELETE", undefined, "conversation delete");
  }

  async deleteTicket(ticketId: string): Promise<void> {
    await this.json(`/tickets/${encodeURIComponent(ticketId)}`, "DELETE", undefined, "ticket delete");
  }

  async archiveContact(contactId: string): Promise<void> {
    await this.json(`/contacts/${encodeURIComponent(contactId)}/archive`, "POST", undefined, "contact archive");
  }

  // ---- Workspace metadata (/config pickers + attribute bootstrap) ----

  async listTicketTypes(): Promise<IntercomTicketType[]> {
    const data = await this.json<{
      data?: Array<{
        id?: string | number;
        name?: string;
        category?: string;
        ticket_type_attributes?:
          | { data?: Array<{ id?: string | number; name?: string; archived?: boolean }> }
          | Array<{ id?: string | number; name?: string; archived?: boolean }>;
      }>;
    }>("/ticket_types", "GET", undefined, "ticket types");
    return (data.data ?? [])
      .filter((t) => t.id != null)
      .map((t) => {
        const rawAttrs = t.ticket_type_attributes;
        const attrList = Array.isArray(rawAttrs) ? rawAttrs : rawAttrs?.data ?? [];
        return {
          id: String(t.id),
          name: t.name ?? `Ticket type ${t.id}`,
          category: t.category ?? null,
          attributeNames: attrList.map((a) => a.name ?? "").filter(Boolean),
          attributes: attrList
            .filter((a) => a.id != null && a.name)
            .map((a) => ({ id: String(a.id), name: a.name as string, archived: a.archived === true })),
        };
      });
  }

  async listTicketStates(): Promise<IntercomTicketState[]> {
    const data = await this.json<{
      data?: Array<{ id?: string | number; category?: string; internal_label?: string; external_label?: string; archived?: boolean }>;
    }>("/ticket_states", "GET", undefined, "ticket states");
    return (data.data ?? [])
      .filter((s) => s.id != null)
      .map((s) => ({
        id: String(s.id),
        category: s.category ?? null,
        internalLabel: s.internal_label ?? s.external_label ?? `State ${s.id}`,
        archived: s.archived === true,
      }));
  }

  async createTicketTypeAttribute(ticketTypeId: string, name: string, description: string): Promise<void> {
    await this.json(
      `/ticket_types/${encodeURIComponent(ticketTypeId)}/attributes`,
      "POST",
      { name, description, data_type: "string", visible_on_create: false },
      "ticket type attribute create"
    );
  }

  async archiveTicketTypeAttribute(ticketTypeId: string, attributeId: string): Promise<void> {
    await this.json(
      `/ticket_types/${encodeURIComponent(ticketTypeId)}/attributes/${encodeURIComponent(attributeId)}`,
      "PUT",
      { archived: true },
      "ticket type attribute archive"
    );
  }

  // ---- SLA manager support ----

  // Workspace tag list (SLA rule builder picker). Read-only.
  async listTags(): Promise<Array<{ id: string; name: string }>> {
    const data = await this.json<{ data?: Array<{ id?: string | number; name?: string }> }>(
      "/tags",
      "GET",
      undefined,
      "tags list"
    );
    return (data.data ?? [])
      .filter((t) => t.id != null && t.name)
      .map((t) => ({ id: String(t.id), name: t.name as string }));
  }

  // Conversation-model data attributes (read-only: the API can list but NOT
  // create conversation attributes; creation is a manual Settings → Data →
  // Conversations step). Powers SlaService.verifySetup().
  // options: a List attribute's allowed values (empty for any other type).
  async listConversationDataAttributes(): Promise<Array<{ name: string; archived: boolean; dataType: string | null; options: string[] }>> {
    const data = await this.json<{
      data?: Array<{ name?: string; archived?: boolean; data_type?: string; options?: unknown }>;
    }>("/data_attributes?model=conversation", "GET", undefined, "conversation data attributes");
    return (data.data ?? [])
      .filter((a) => a.name)
      .map((a) => ({ name: a.name as string, archived: a.archived === true, dataType: a.data_type ?? null, options: listOptions(a.options) }));
  }

  private conversationAttrCache: { fetchedAt: number; defs: Array<{ name: string; archived: boolean; dataType: string | null; options: string[] }> } | null =
    null;

  // Same list behind a ~60s TTL: /debug-attribute autocompletes on it, and
  // Discord fires autocomplete on every keystroke. Throws on a cold miss so
  // the write path can report the API failure; a warm cache absorbs blips.
  async listConversationDataAttributesCached(): Promise<Array<{ name: string; archived: boolean; dataType: string | null; options: string[] }>> {
    const TTL_MS = 60_000;
    if (this.conversationAttrCache && Date.now() - this.conversationAttrCache.fetchedAt < TTL_MS) {
      return this.conversationAttrCache.defs;
    }
    try {
      const defs = await this.listConversationDataAttributes();
      this.conversationAttrCache = { fetchedAt: Date.now(), defs };
      return defs;
    } catch (e) {
      if (this.conversationAttrCache) return this.conversationAttrCache.defs;
      throw e;
    }
  }

  // Everything the SLA rule evaluator needs about a (native) conversation in
  // one GET: team, tags, source body, attributes, linked ticket, state, plus
  // the currently applied SLA (read-only, preview display only).
  async getConversationSlaFacts(conversationId: string): Promise<{
    state: string;
    open: boolean;
    createdAt: Date | null;
    waitingSince: Date | null;
    snoozedUntil: Date | null;
    firstAdminReplyAt: Date | null;
    teamAssigneeId: string | null;
    adminAssigneeId: string | null;
    tags: string[];
    sourceBody: string | null;
    customAttributes: Record<string, unknown>;
    ticketId: string | null;
    slaApplied: { name: string; status: string | null } | null;
  } | null> {
    try {
      const data = await this.json<{
        state?: string;
        open?: boolean;
        created_at?: number;
        waiting_since?: number | null;
        snoozed_until?: number | null;
        team_assignee_id?: number | string | null;
        admin_assignee_id?: number | string | null;
        tags?: { tags?: Array<{ id?: string | number; name?: string }> };
        source?: { body?: string | null } | null;
        custom_attributes?: Record<string, unknown> | null;
        ticket?: { id?: string | number } | null;
        sla_applied?: { sla_name?: string | null; sla_status?: string | null } | null;
        statistics?: { first_admin_reply_at?: number | null } | null;
      }>(`/conversations/${encodeURIComponent(conversationId)}`, "GET", undefined, "conversation get (sla facts)");
      return {
        state: data.state ?? "open",
        open: data.open !== false && data.state !== "closed",
        createdAt: data.created_at ? new Date(data.created_at * 1000) : null,
        waitingSince: data.waiting_since ? new Date(data.waiting_since * 1000) : null,
        snoozedUntil: data.snoozed_until ? new Date(data.snoozed_until * 1000) : null,
        firstAdminReplyAt: data.statistics?.first_admin_reply_at
          ? new Date(data.statistics.first_admin_reply_at * 1000)
          : null,
        teamAssigneeId: data.team_assignee_id != null && String(data.team_assignee_id) !== "0" ? String(data.team_assignee_id) : null,
        adminAssigneeId: data.admin_assignee_id != null && String(data.admin_assignee_id) !== "0" ? String(data.admin_assignee_id) : null,
        tags: (data.tags?.tags ?? []).map((t) => t.name ?? "").filter(Boolean),
        sourceBody: data.source?.body ?? null,
        customAttributes: data.custom_attributes ?? {},
        ticketId: data.ticket?.id != null ? String(data.ticket.id) : null,
        slaApplied: data.sla_applied?.sla_name
          ? { name: data.sla_applied.sla_name, status: data.sla_applied.sla_status ?? null }
          : null,
      };
    } catch (e) {
      if (e instanceof IntercomHttpError && e.status === 404) return null;
      throw e;
    }
  }
}

type RawTicketState = { id?: string | number; category?: string; internal_label?: string; external_label?: string; archived?: boolean };
type RawPartState = string | { category?: string } | null | undefined;
type RawTicket = {
  id?: string | number;
  open?: boolean;
  ticket_state?: RawTicketState | string | null;
  ticket_type?: { category?: string; ticket_states?: { data?: RawTicketState[] } | RawTicketState[] | null } | null;
  ticket_parts?: {
    ticket_parts?: Array<{
      previous_ticket_state?: RawPartState;
      ticket_state?: RawPartState;
      created_at?: number;
      author?: { type?: string; id?: string | number } | null;
      app_package_code?: string | null;
    }>;
  };
};

// One ticket object (GET /tickets/{id} or a search hit) as the ticket-state
// flows read it: live state, the type's allowed states, the change history.
// One page of a queue search: raw objects, parsed by src/queue/queueModel.
export interface QueueRawPage {
  items: unknown[];
  nextStartingAfter: string | null;
}

// A created_at slice in unix seconds: after <= created_at < before, either
// end open.
export interface QueueCreatedRange {
  after?: number;
  before?: number;
}

type SearchFilter = { field: string; operator: string; value: unknown };

// A data attribute's options: plain strings, or { value } objects.
function listOptions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((o) => (typeof o === "string" ? o : o && typeof o === "object" && typeof (o as { value?: unknown }).value === "string" ? (o as { value: string }).value : null))
    .filter((o): o is string => o != null);
}

// Intercom answers an assignment to the assignee a conversation or ticket
// already has with 422 "already assigned to the specified assignee".
export function isAlreadyAssignedError(e: unknown): boolean {
  return e instanceof IntercomHttpError && e.status === 422 && /already assigned/i.test(e.message);
}

function queueQuery(filters: SearchFilter[]): object {
  return filters.length === 1 ? filters[0] : { operator: "AND", value: filters };
}

// Search compares with > and <, so the inclusive lower end is after - 1.
function createdFilters(range?: QueueCreatedRange): SearchFilter[] {
  const out: SearchFilter[] = [];
  if (range?.after != null) out.push({ field: "created_at", operator: ">", value: range.after - 1 });
  if (range?.before != null) out.push({ field: "created_at", operator: "<", value: range.before });
  return out;
}

function parseTicketStateView(data: RawTicket, fallbackId: string): IntercomTicketStateView {
  const category = (v: RawPartState): string | null =>
    typeof v === "string" ? v : v && typeof v === "object" && typeof v.category === "string" ? v.category : null;
  const state = data.ticket_state;
  const rawTypeStates = data.ticket_type?.ticket_states;
  const typeStateList = Array.isArray(rawTypeStates) ? rawTypeStates : rawTypeStates?.data ?? null;
  const changes: IntercomTicketStateChange[] = (data.ticket_parts?.ticket_parts ?? [])
    .map((p) => ({
      previous: category(p.previous_ticket_state),
      current: category(p.ticket_state),
      createdAt: p.created_at ?? 0,
      authorType: p.author?.type ?? null,
      authorId: p.author?.id != null ? String(p.author.id) : null,
      appPackageCode: p.app_package_code ?? null,
    }))
    .filter((c) => c.current != null && c.previous != null);
  return {
    id: data.id != null ? String(data.id) : fallbackId,
    open: data.open !== false,
    stateId: state && typeof state === "object" && state.id != null ? String(state.id) : null,
    stateCategory: typeof state === "string" ? state : state && typeof state === "object" ? state.category ?? null : null,
    typeCategory: data.ticket_type?.category ?? null,
    typeStates: typeStateList
      ? typeStateList
          .filter((s) => s.id != null)
          .map((s) => ({
            id: String(s.id),
            category: s.category ?? null,
            internalLabel: s.internal_label ?? s.external_label ?? `State ${s.id}`,
            archived: s.archived === true,
          }))
      : null,
    stateChanges: changes,
  };
}

function toUnix(iso: string): number {
  return Math.floor(new Date(iso).getTime() / 1000);
}
