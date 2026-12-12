import { escapeHtmlText } from "../intercom/IntercomEventExecutor";

// Pure formatting/planning helpers for the Sentry feedback import — no I/O so
// every watermark/escaping edge case is unit-testable.

// Intercom caps conversation bodies well above this; the cap only guards
// against a pathological multi-hundred-KB submission blowing the request.
const MAX_BODY_CHARS = 60_000;

// Opening line of every imported conversation. The feedback form posts to a
// public DSN with no sign-in behind it, so the email and ids it carries are
// whatever the sender typed or forged.
export const UNVERIFIED_SENDER_LINE = "<p><i>[In-app feedback form: sender not verified]</i></p>";

// Feedback text is end-user-controlled: escape everything, then re-introduce
// structure (blank line = paragraph, single newline = <br>). Intercom bodies
// are HTML.
export function buildConversationBody(message: string): string {
  let text = message.trim();
  let truncated = false;
  if (text.length > MAX_BODY_CHARS) {
    text = text.slice(0, MAX_BODY_CHARS);
    truncated = true;
  }
  const paragraphs = escapeHtmlText(text)
    .split(/\n{2,}/)
    .map((p) => p.trim().replace(/\n/g, "<br>"))
    .filter((p) => p.length > 0)
    .map((p) => `<p>${p}</p>`);
  if (paragraphs.length === 0) paragraphs.push("<p>(empty feedback message)</p>");
  if (truncated) paragraphs.push("<p><i>[message truncated by import]</i></p>");
  return UNVERIFIED_SENDER_LINE + paragraphs.join("");
}

export interface FeedbackNoteInput {
  pageUrl: string | null;
  shortId: string | null;
  permalink: string | null;
  // Acting identity off the Sentry event. Absent on anonymous submissions and
  // on older ledger rows, so every field is optional.
  identity?: {
    userId: string | null;
    orgId: string | null;
    stripeCustomerId: string | null;
  } | null;
}

// Agent-facing internal note: Sentry provenance + page context. Customers
// never see notes, so the debug metadata lives here instead of the opening
// message. Deliberately minimal (operator-tuned): the conversation already
// carries the submitter and the backdated submission time, and the project is
// visible behind the Sentry link.
export function buildMetadataNote(input: FeedbackNoteInput): string {
  const lines: string[] = [];
  lines.push(`<p><b>Sentry feedback</b>${input.shortId ? ` · ${escapeHtmlText(input.shortId)}` : ""}</p>`);
  lines.push(
    "<p><b>Sender not verified.</b> Anyone can send this form under any email. " +
      "Confirm the account owner before acting on account, billing or login requests.</p>"
  );
  if (input.pageUrl) {
    lines.push(`<p>Page: <a href="${escapeHtmlText(input.pageUrl)}">${escapeHtmlText(input.pageUrl)}</a></p>`);
  }
  // Ids the form claims, shown as claims: a lead for finding the account, not
  // proof of it. A Stripe id never comes from the browser, so one on a
  // feedback event is forged and left out.
  const ids: string[] = [];
  if (input.identity?.userId) ids.push(`Postiz user: ${escapeHtmlText(input.identity.userId)}`);
  if (input.identity?.orgId) ids.push(`Organization: ${escapeHtmlText(input.identity.orgId)}`);
  if (ids.length > 0) lines.push(`<p>Claimed by the form:<br>${ids.join("<br>")}</p>`);
  if (input.permalink) {
    lines.push(`<p><a href="${escapeHtmlText(input.permalink)}">Open in Sentry</a></p>`);
  }
  return lines.join("");
}

// Ticket attributes for the customer-ticket conversion — same default-field
// keys the bridge's attachTicket uses. Title is a plain "Feedback"
// (operator-tuned): the inbox already shows the contact next to it.
export function buildTicketAttributes(input: { message: string | null }): Record<string, string> {
  return {
    _default_title_: "Feedback",
    _default_description_: (input.message?.trim() || "(empty feedback message)").slice(0, 4000),
  };
}

// One page-walk plan: everything newer than the floor, oldest first (so the
// watermark can advance monotonically), deduped by id (the floor overlap can
// re-list items across ticks). Deliberately UNCAPPED: the tick's import budget
// is spent in the walk itself, because capping the plan meant a window full of
// already-processed items could hide every newer submission behind it.
export function planFeedbackWalk<T extends { id: string; firstSeen: string }>(items: T[], floor: Date): T[] {
  const seen = new Set<string>();
  return items
    .filter((i) => {
      if (seen.has(i.id)) return false;
      seen.add(i.id);
      const t = Date.parse(i.firstSeen);
      return Number.isFinite(t) && t > floor.getTime();
    })
    .sort((a, b) => Date.parse(a.firstSeen) - Date.parse(b.firstSeen));
}

// Outcomes MUST be in ascending feedbackAt order (planFeedbackWalk order). The
// watermark advances past terminal items (imported / skipped / deduped) and
// freezes at the first non-terminal (failed) one: the next tick retries the
// failure while the ledger dedups everything already committed behind it.
export function advanceWatermark(outcomes: Array<{ feedbackAt: Date; terminal: boolean }>, current: Date): Date {
  let mark = current;
  for (const o of outcomes) {
    if (!o.terminal) break;
    if (o.feedbackAt.getTime() > mark.getTime()) mark = o.feedbackAt;
  }
  return mark;
}

// Sentry paginates via the Link RESPONSE HEADER:
//   <https://…&cursor=X>; rel="next"; results="true"; cursor="X", <…>; rel="previous"; …
// results="false" on the next rel means the current page is the last one.
export function parseSentryLinkHeader(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    if (/rel="next"/.test(part) === false) continue;
    if (/results="true"/.test(part) === false) return null;
    return /cursor="([^"]+)"/.exec(part)?.[1] ?? null;
  }
  return null;
}

// The /config "Import Floor" input. The floor is the one knob that decides
// which feedback is imported at all, so the accepted forms are deliberately
// small and unambiguous: a relative age ("3d", "12h", "90m"), "now", or an
// explicit timestamp. Returns null when the text is not one of those — the
// caller refuses rather than guessing, because a wrong floor silently writes
// off real submissions.
export function parseImportFloor(input: string, now: Date): Date | null {
  const text = input.trim().toLowerCase();
  if (!text) return null;
  if (text === "now") return now;

  const relative = /^(\d+)\s*([mhdw])$/.exec(text);
  if (relative) {
    const amount = Number(relative[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unitMs = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[relative[2] as "m" | "h" | "d" | "w"];
    return new Date(now.getTime() - amount * unitMs);
  }

  // An explicit timestamp. A bare date is read as UTC midnight (Date.parse's
  // own rule for the date-only form) so the value does not shift with the
  // host's timezone.
  const parsed = Date.parse(input.trim());
  if (!Number.isFinite(parsed)) return null;
  // A floor in the future would park every future submission behind it.
  if (parsed > now.getTime()) return null;
  return new Date(parsed);
}
