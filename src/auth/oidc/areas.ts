import type { AuthentikGroups } from "../../config/SettingsStore";

// The staff pages are areas of one dashboard. Which areas a person may open
// follows from their groups at the identity provider; the switch at the top of
// each sidebar lists exactly those.

export type AreaKey = "support" | "queue" | "panel" | "config";

export const AREA_KEYS: readonly AreaKey[] = ["support", "queue", "panel", "config"];

const AREAS: Record<AreaKey, { label: string; line: string; path: string }> = {
  support: { label: "Support", line: "Customer lookup, refunds", path: "/support" },
  queue: { label: "Queue", line: "Tickets waiting on us", path: "/queue" },
  panel: { label: "Billing", line: "Stripe, disputes, approvals", path: "/panel" },
  config: { label: "Settings", line: "Bot configuration", path: "/panel/config" },
};

export interface AreaItem {
  key: AreaKey;
  label: string;
  line: string;
  href: string;
  // Tickets waiting on a reply, on the Queue entry only.
  count?: number;
}

export interface AreaMenu {
  current: AreaKey;
  items: AreaItem[];
}

export function areasForGroups(groups: readonly string[], names: AuthentikGroups): AreaKey[] {
  const admin = groups.includes(names.admin);
  const out: AreaKey[] = [];
  if (groups.includes(names.support)) out.push("support");
  if (groups.includes(names.queue)) out.push("queue");
  if (admin || groups.includes(names.operator)) out.push("panel");
  if (admin) out.push("config");
  return out;
}

export function packAreas(areas: readonly AreaKey[]): string {
  return areas.join(",");
}

export function unpackAreas(stored: string | null | undefined): AreaKey[] {
  if (!stored) return [];
  return stored.split(",").filter((k): k is AreaKey => (AREA_KEYS as readonly string[]).includes(k));
}

// The menu for a person, or null when there is nothing to switch to (the brand
// then stays a plain label).
export function buildAreaMenu(allowed: readonly AreaKey[], current: AreaKey, queueWaiting: number | null): AreaMenu | null {
  const keys = AREA_KEYS.filter((k) => allowed.includes(k) || k === current);
  if (keys.length < 2) return null;
  return {
    current,
    items: keys.map((key) => ({
      key,
      label: AREAS[key].label,
      line: AREAS[key].line,
      href: AREAS[key].path,
      ...(key === "queue" && queueWaiting !== null ? { count: queueWaiting } : {}),
    })),
  };
}

// Supplies the menu to the pages. The waiting count comes from the queue's own
// list; a failure there only drops the number.
export class AreaMenus {
  constructor(private waiting: () => Promise<number | null>) {}

  async forSession(allowed: readonly AreaKey[], current: AreaKey): Promise<AreaMenu | null> {
    const keys = AREA_KEYS.filter((k) => allowed.includes(k) || k === current);
    if (keys.length < 2) return null;
    const count = keys.includes("queue") ? await this.waiting().catch(() => null) : null;
    return buildAreaMenu(allowed, current, count);
  }
}
