import { test } from "node:test";
import assert from "node:assert/strict";
import { AreaMenus, areasForGroups, buildAreaMenu, packAreas, unpackAreas } from "../areas";
import { areaSwitchJs, areaSwitchCss } from "../../../dashboard/html/clientAreas";
import { DEFAULT_AUTHENTIK_GROUPS } from "../../../config/SettingsStore";
import { renderDashboardShell } from "../../../dashboard/html/shellHtml";
import { renderQueueShell } from "../../../queue/html/queueShell";
import { renderSupportShell } from "../../../support/html/supportShell";
import { renderAdminShell } from "../../../adminpanel/adminPanelHtml";

// Which areas of the dashboard a person's groups open, the menu built from
// them, and the switch's client code: link targets and keyboard handling.

const G = DEFAULT_AUTHENTIK_GROUPS;

test("areas follow the groups: admin opens Billing and Settings, operator Billing only", () => {
  assert.deepEqual(areasForGroups([], G), []);
  assert.deepEqual(areasForGroups([G.support], G), ["support"]);
  assert.deepEqual(areasForGroups([G.queue], G), ["queue"]);
  assert.deepEqual(areasForGroups([G.operator], G), ["panel"]);
  assert.deepEqual(areasForGroups([G.admin], G), ["panel", "config"]);
  assert.deepEqual(areasForGroups([G.admin, G.operator, G.support, G.queue, "Other"], G), ["support", "queue", "panel", "config"]);
  assert.deepEqual(areasForGroups(["App: Support Dashboard"], { ...G, support: "Renamed" }), []);
});

test("areas are stored as a comma list and junk is dropped on the way back", () => {
  assert.equal(packAreas(["support", "panel"]), "support,panel");
  assert.deepEqual(unpackAreas("support,panel"), ["support", "panel"]);
  assert.deepEqual(unpackAreas("support,nope,,config"), ["support", "config"]);
  assert.deepEqual(unpackAreas(""), []);
  assert.deepEqual(unpackAreas(null), []);
});

test("the menu lists the allowed areas in order, Settings last, the queue with its count", () => {
  const menu = buildAreaMenu(["support", "queue", "panel", "config"], "panel", 7)!;
  assert.equal(menu.current, "panel");
  assert.deepEqual(menu.items.map((i) => [i.key, i.label, i.href]), [
    ["support", "Support", "/support"],
    ["queue", "Queue", "/queue"],
    ["panel", "Billing", "/panel"],
    ["config", "Settings", "/panel/config"],
  ]);
  assert.deepEqual(menu.items.map((i) => i.line), ["Customer lookup, refunds", "Tickets waiting on us", "Stripe, disputes, approvals", "Bot configuration"]);
  assert.deepEqual(menu.items.map((i) => i.count), [undefined, 7, undefined, undefined]);
});

test("a person with one area gets no switch; the current area is listed even when their groups no longer say so", () => {
  assert.equal(buildAreaMenu(["support"], "support", null), null);
  assert.equal(buildAreaMenu([], "queue", null), null);
  const menu = buildAreaMenu(["support"], "queue", null)!;
  assert.deepEqual(menu.items.map((i) => i.key), ["support", "queue"]);
  assert.equal(menu.items[1].count, undefined);
  assert.deepEqual(buildAreaMenu(["panel", "config"], "config", null)!.items.map((i) => i.key), ["panel", "config"]);
});

test("the waiting count is read only when the queue is on the menu, and a failure drops just the number", async () => {
  let reads = 0;
  const menus = new AreaMenus(async () => (reads++, 4));
  assert.equal((await menus.forSession(["support", "queue"], "support"))!.items[1].count, 4);
  assert.equal(await menus.forSession(["support", "panel"], "support").then((m) => m!.items.some((i) => i.count !== undefined)), false);
  assert.equal(reads, 1);
  assert.equal(await menus.forSession(["support"], "support"), null);
  const broken = new AreaMenus(async () => {
    throw new Error("intercom down");
  });
  assert.equal((await broken.forSession(["queue", "panel"], "panel"))!.items.find((i) => i.key === "queue")!.count, undefined);
});

// ---- the client code ----

function load(store: Record<string, string> = {}, search = "", pathname = "/support") {
  const location = { pathname, search, hash: "", replaced: [] as string[], replace(u: string) { this.replaced.push(u); } };
  const localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => void (store[k] = v) };
  const history = { replaceState: (_s: unknown, _t: string, url: string) => void (location.search = url.includes("?") ? url.slice(url.indexOf("?")) : "") };
  const fn = new Function(
    "localStorage",
    "location",
    "history",
    `${areaSwitchJs}\nreturn { areaBelongs, areaNextIndex, areaHref, areaStored, areaRemember, areaArrival };`
  );
  return { api: fn(localStorage, location, history) as Record<string, (...a: any[]) => any>, location, store };
}

test("client: each path belongs to exactly one area", () => {
  const { api } = load();
  const cases: Array<[string, string]> = [
    ["/support", "support"], ["/support/customers/cus_1", "support"], ["/queue/inbox/3", "queue"], ["/panel", "panel"],
    ["/panel/customers", "panel"], ["/panel/config", "config"], ["/panel/config/api", "config"],
  ];
  for (const [path, owner] of cases) {
    const owners = ["support", "queue", "panel", "config"].filter((k) => api.areaBelongs(k, path));
    assert.deepEqual(owners, [owner], path);
  }
  assert.equal(api.areaBelongs("support", "/supportive"), false);
  assert.equal(api.areaBelongs("panel", "/panelist"), false);
});

test("client: a switch opens the area's last page, and a stored page of another area is ignored", () => {
  const { api } = load({
    "areaLast:support": "/support/customers/cus_1?tab=charges#top",
    "areaLast:panel": "/panel/config/x",
    "areaLast:queue": "https://evil.example.net/queue",
  });
  assert.equal(api.areaHref("support", "queue"), "/support/customers/cus_1?tab=charges&switch=1#top");
  assert.equal(api.areaHref("panel", "support"), "/panel?switch=1", "a Settings page is not Billing's last page");
  assert.equal(api.areaHref("queue", "support"), "/queue?switch=1", "an off-site value is never used");
  assert.equal(api.areaHref("config", "support"), "/panel?switch=1&to=%2Fpanel%2Fconfig", "Settings from another session goes through the Billing sign-in");
  assert.equal(api.areaHref("config", "panel"), "/panel/config", "inside the Billing session Settings is a plain link");
  assert.equal(api.areaHref("panel", "config"), "/panel");
});

test("client: the current page is remembered for its own area only, without the switch parameters", () => {
  const a = load({}, "?switch=1&x=2", "/support/customers/cus_9");
  a.api.areaRemember("support");
  assert.equal(a.store["areaLast:support"], "/support/customers/cus_9?x=2");
  const b = load({}, "", "/support/customers/cus_9");
  b.api.areaRemember("queue");
  assert.deepEqual(b.store, {}, "a page outside the area is not stored for it");
});

test("client: keyboard navigation wraps, Home and End jump, other keys are left alone", () => {
  const { api } = load();
  assert.equal(api.areaNextIndex("ArrowDown", 0, 4), 1);
  assert.equal(api.areaNextIndex("ArrowDown", 3, 4), 0);
  assert.equal(api.areaNextIndex("ArrowUp", 0, 4), 3);
  assert.equal(api.areaNextIndex("ArrowUp", 2, 4), 1);
  assert.equal(api.areaNextIndex("ArrowDown", -1, 4), 0);
  assert.equal(api.areaNextIndex("ArrowUp", -1, 4), 3);
  assert.equal(api.areaNextIndex("Home", 2, 4), 0);
  assert.equal(api.areaNextIndex("End", 0, 4), 3);
  assert.equal(api.areaNextIndex("a", 0, 4), -1);
  assert.equal(api.areaNextIndex("ArrowDown", 0, 0), -1);
});

test("client: arriving with switch=1 signs in at once, or moves on to the target page", () => {
  const signedOut = load({}, "?switch=1", "/queue/inbox/2");
  assert.equal(signedOut.api.areaArrival("queue", false, true), true);
  assert.deepEqual(signedOut.location.replaced, ["/auth/start?app=queue&to=%2Fqueue%2Finbox%2F2"]);

  const notReady = load({}, "?switch=1", "/queue");
  assert.equal(notReady.api.areaArrival("queue", false, false), false);
  assert.deepEqual(notReady.location.replaced, []);

  const withTarget = load({}, "?switch=1&to=%2Fpanel%2Fconfig%2Fsignin", "/panel");
  assert.equal(withTarget.api.areaArrival("panel", false, true), true);
  assert.deepEqual(withTarget.location.replaced, ["/auth/start?app=panel&to=%2Fpanel%2Fconfig%2Fsignin"]);

  const signedIn = load({}, "?switch=1&to=%2Fpanel%2Fconfig", "/panel");
  assert.equal(signedIn.api.areaArrival("panel", true), true);
  assert.deepEqual(signedIn.location.replaced, ["/panel/config"]);

  const plain = load({}, "?switch=1", "/support");
  assert.equal(plain.api.areaArrival("support", true), false);
  assert.equal(plain.location.search, "", "the parameter is dropped from the address");

  const noSwitch = load({}, "?e=group", "/support");
  assert.equal(noSwitch.api.areaArrival("support", false, true), false, "a refused sign-in never loops");

  const hostile = load({}, "?switch=1&to=https%3A%2F%2Fevil.example.net%2F", "/panel");
  assert.equal(hostile.api.areaArrival("panel", true), false);
  assert.deepEqual(hostile.location.replaced, []);
});

// ---- the menu in a small fake DOM ----

class El {
  attrs = new Map<string, string>();
  children: El[] = [];
  listeners: Record<string, Array<(e: any) => void>> = {};
  parentNode: El | null = null;
  hidden = false;
  className = "";
  id = "";
  type = "";
  href = "";
  tabIndex = 0;
  innerHTML = "";
  style: Record<string, string> = {};
  private text = "";
  constructor(public tag: string, private doc: Doc) {}
  set textContent(v: string) { this.text = v; }
  get textContent(): string { return this.text; }
  setAttribute(k: string, v: string) { this.attrs.set(k, v); }
  getAttribute(k: string) { return this.attrs.get(k) ?? null; }
  appendChild(c: El) { c.parentNode = this; this.children.push(c); return c; }
  replaceChild(n: El, o: El) { const i = this.children.indexOf(o); this.children[i] = n; n.parentNode = this; o.parentNode = null; }
  addEventListener(t: string, fn: (e: any) => void) { (this.listeners[t] ||= []).push(fn); }
  focus() { this.doc.activeElement = this; }
  click() { this.fire("click", { target: this, preventDefault() {} }); }
  contains(n: El | null): boolean { return !!n && (n === this || this.children.some((c) => c.contains(n))); }
  closest(sel: string): El | null { return sel === "a.areaitem" && this.tag === "a" && this.className.includes("areaitem") ? this : null; }
  getBoundingClientRect() { return { left: 12, bottom: 40 }; }
  fire(t: string, e: Record<string, unknown> = {}) {
    const ev = { preventDefault() { (ev as any).prevented = true; }, prevented: false, target: this, ...e };
    for (const fn of this.listeners[t] ?? []) fn(ev);
    return ev as { prevented: boolean };
  }
  find(pred: (e: El) => boolean): El | null {
    for (const c of this.children) { if (pred(c)) return c; const r = c.find(pred); if (r) return r; }
    return null;
  }
  querySelector(sel: string): El | null {
    if (sel.startsWith(".")) return this.find((e) => e.className.split(" ").includes(sel.slice(1)));
    const m = /^\[([\w-]+)="([^"]*)"\]$/.exec(sel);
    return m ? this.find((e) => e.getAttribute(m[1]) === m[2]) : null;
  }
}
class Doc {
  activeElement: El | null = null;
  body = new El("body", this);
  listeners: Record<string, Array<(e: any) => void>> = {};
  createElement(tag: string) { return new El(tag, this); }
  addEventListener(t: string, fn: (e: any) => void) { (this.listeners[t] ||= []).push(fn); }
  querySelector(sel: string) { return this.body.querySelector(sel); }
}

function mounted(menu: unknown) {
  const doc = new Doc();
  const side = doc.createElement("aside");
  side.className = "side";
  const brand = doc.createElement("div");
  brand.className = "brand";
  brand.innerHTML = '<span class="dot">$</span> Billing';
  side.appendChild(brand);
  doc.body.appendChild(side);
  const win = { innerWidth: 1000, listeners: {} as Record<string, Array<() => void>>, addEventListener(t: string, fn: () => void) { (this.listeners[t] ||= []).push(fn); }, __areaWatch: false };
  const history = { pushState() {}, replaceState() {} };
  const location = { pathname: "/panel", search: "", hash: "" };
  const localStorage = { getItem: () => null, setItem: () => undefined };
  new Function("document", "window", "history", "location", "localStorage", `${areaSwitchJs}\nmountAreaSwitch(${JSON.stringify(menu)});`)(doc, win, history, location, localStorage);
  const btn = side.children[0];
  const pop = doc.body.children.find((c) => c.id === "areamenu")!;
  const items = pop.children.filter((c) => c.tag === "a");
  return { doc, btn, pop, items, win };
}

const MENU = buildAreaMenu(["support", "queue", "panel", "config"], "panel", 3);

test("menu: the brand becomes a button with menu semantics, the current area is checked, the queue shows its count", () => {
  const { btn, pop, items } = mounted(MENU);
  assert.equal(btn.tag, "button");
  assert.equal(btn.getAttribute("aria-haspopup"), "menu");
  assert.equal(btn.getAttribute("aria-expanded"), "false");
  assert.equal(btn.getAttribute("aria-controls"), "areamenu");
  assert.ok(btn.innerHTML.includes("Billing") && btn.innerHTML.includes("areacaret"));
  assert.equal(pop.getAttribute("role"), "menu");
  assert.equal(pop.hidden, true);
  assert.deepEqual(items.map((i) => i.getAttribute("role")), Array(4).fill("menuitemradio"));
  assert.deepEqual(items.map((i) => i.getAttribute("aria-checked")), ["false", "false", "true", "false"]);
  assert.deepEqual(items.map((i) => i.tabIndex), [-1, -1, -1, -1]);
  assert.ok(pop.children.some((c) => c.getAttribute("role") === "separator"), "a divider before Settings");
  assert.equal(pop.children.findIndex((c) => c.getAttribute("role") === "separator"), pop.children.length - 2);
  assert.equal(pop.querySelector('[data-count="queue"]')!.textContent, "3");
  assert.equal(items[0].href, "/support?switch=1");
});

test("menu: no menu leaves the brand a label", () => {
  const doc = new Doc();
  const side = doc.createElement("aside");
  side.className = "side";
  const brand = doc.createElement("div");
  brand.className = "brand";
  side.appendChild(brand);
  doc.body.appendChild(side);
  new Function("document", "window", "history", "location", "localStorage", `${areaSwitchJs}\nmountAreaSwitch(null);`)(doc, {}, {}, { pathname: "/", search: "", hash: "" }, {});
  assert.equal(side.children[0], brand);
});

test("menu: a click opens it on the current area and a second click closes it", () => {
  const { doc, btn, pop, items } = mounted(MENU);
  btn.click();
  assert.equal(pop.hidden, false);
  assert.equal(btn.getAttribute("aria-expanded"), "true");
  assert.equal(doc.activeElement, items[2], "focus lands on the checked area");
  btn.click();
  assert.equal(pop.hidden, true);
  assert.equal(btn.getAttribute("aria-expanded"), "false");
});

test("menu: ArrowDown and ArrowUp on the button open it on the first and last entry", () => {
  const down = mounted(MENU);
  assert.equal(down.btn.fire("keydown", { key: "ArrowDown" }).prevented, true);
  assert.equal(down.pop.hidden, false);
  assert.equal(down.doc.activeElement, down.items[0]);
  const up = mounted(MENU);
  up.btn.fire("keydown", { key: "ArrowUp" });
  assert.equal(up.doc.activeElement, up.items[3]);
});

test("menu: arrows move focus with wrap, Home and End jump, Escape closes and returns focus to the button", () => {
  const { doc, btn, pop, items } = mounted(MENU);
  btn.click();
  pop.fire("keydown", { key: "ArrowDown" });
  assert.equal(doc.activeElement, items[3]);
  pop.fire("keydown", { key: "ArrowDown" });
  assert.equal(doc.activeElement, items[0], "wraps to the top");
  pop.fire("keydown", { key: "ArrowUp" });
  assert.equal(doc.activeElement, items[3], "wraps to the bottom");
  pop.fire("keydown", { key: "Home" });
  assert.equal(doc.activeElement, items[0]);
  pop.fire("keydown", { key: "End" });
  assert.equal(doc.activeElement, items[3]);
  pop.fire("keydown", { key: "Escape" });
  assert.equal(pop.hidden, true);
  assert.equal(btn.getAttribute("aria-expanded"), "false");
  assert.equal(doc.activeElement, btn);
});

test("menu: Space activates the focused entry, Tab closes without trapping, the current entry only closes the menu", () => {
  const { doc, btn, pop, items } = mounted(MENU);
  btn.click();
  pop.fire("keydown", { key: "Home" });
  let clicked = 0;
  items[0].click = () => void clicked++;
  const space = pop.fire("keydown", { key: " " });
  assert.equal(clicked, 1);
  assert.equal(space.prevented, true);
  const tab = pop.fire("keydown", { key: "Tab" });
  assert.equal(tab.prevented, false);
  assert.equal(pop.hidden, true);

  btn.click();
  const ev = pop.fire("click", { target: items[2] });
  assert.equal(ev.prevented, true, "choosing the current area does not navigate");
  assert.equal(pop.hidden, true);
  assert.equal(doc.activeElement, btn);
});

test("menu: a press outside closes it", () => {
  const { doc, btn, pop } = mounted(MENU);
  btn.click();
  const outside = doc.createElement("div");
  for (const fn of doc.listeners.mousedown ?? []) fn({ target: outside });
  assert.equal(pop.hidden, true);
});

test("the switch styles use the themes' variables only, so light and dark both follow", () => {
  const css = areaSwitchCss();
  assert.ok(!/#[0-9a-f]{3,6}\b/i.test(css), "no literal colours");
  assert.match(css, /\.areamenu \{[^}]*position:fixed/);
});

test("all four shells embed the switch, parse, and keep their sign-in link", () => {
  const shells: Array<[string, string]> = [
    ["panel", renderDashboardShell({ nonce: "N" })],
    ["queue", renderQueueShell({ nonce: "N" })],
    ["support", renderSupportShell({ nonce: "N" })],
    ["config", renderAdminShell({ nonce: "N", apiBase: "/panel/config", backHref: "/panel" })],
  ];
  for (const [name, html] of shells) {
    assert.ok(html.includes("function mountAreaSwitch"), name);
    assert.ok(html.includes(".areamenu"), name);
    assert.ok(!html.includes("${"), name);
    const m = /<script nonce="N">([\s\S]*)<\/script>/.exec(html);
    assert.ok(m, name);
    assert.doesNotThrow(() => new Function(m[1]), name);
  }
  assert.ok(shells[0][1].includes('href="/auth/start?app=panel"'));
  assert.ok(shells[3][1].includes("Settings"));
});
