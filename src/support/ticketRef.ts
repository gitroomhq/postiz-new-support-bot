// The Intercom ticket a teammate names: its number (a leading # is fine) or
// an inbox link, which carries the conversation id. Intercom cannot look a
// ticket up by its number, so only a link always leads to the conversation.

export type TicketRef =
  | { kind: "number"; number: string; text: string }
  | { kind: "link"; conversationId: string; text: string };

const NUMBER_RE = /^#?\s*(\d{1,20})$/;
const HOST_RE = /^app(\.(eu|au))?\.intercom\.com$/i;
const CONVERSATION_RE = /\/(?:conversations?|tickets?)\/(\d{1,20})(?:\/|$)/;

export function parseTicketRef(raw: unknown): TicketRef | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s || s.length > 300) return null;
  const n = NUMBER_RE.exec(s);
  if (n) return { kind: "number", number: n[1], text: n[1] };
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || !HOST_RE.test(url.hostname)) return null;
  const m = CONVERSATION_RE.exec(url.pathname);
  if (!m) return null;
  return { kind: "link", conversationId: m[1], text: `${url.origin}${url.pathname}` };
}
