// The area switch: the brand at the top of each sidebar becomes a menu button
// that lists the dashboard areas the person's groups open (Support, Queue,
// Billing, Settings). Shared by the four shells; every shell passes the menu
// its `status` answer carries and, when that is null, the brand stays a label.
//
// Switching is a plain link to the area's last page. An area the person has no
// session for yet answers with its sign-in screen, which continues to the
// provider by itself when the link carried switch=1.

export const areaSwitchJs = `
var AREA_PATHS = { support: "/support", queue: "/queue", panel: "/panel", config: "/panel/config" };

function areaBelongs(key, path) {
  function under(base) { return path === base || path.indexOf(base + "/") === 0; }
  if (key === "config") return under("/panel/config");
  if (key === "panel") return under("/panel") && !under("/panel/config");
  return under(AREA_PATHS[key] || "/\\u0000");
}

// ArrowDown/ArrowUp wrap, Home/End jump; anything else is not ours (-1).
function areaNextIndex(key, current, count) {
  if (!count) return -1;
  if (key === "ArrowDown") return current < 0 ? 0 : (current + 1) % count;
  if (key === "ArrowUp") return current < 0 ? count - 1 : (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return -1;
}

function areaStored(key) {
  try {
    var v = localStorage.getItem("areaLast:" + key);
    if (v && v.charAt(0) === "/" && v.indexOf("//") !== 0 && areaBelongs(key, v.split(/[?#]/)[0])) return v;
  } catch (e) {}
  return AREA_PATHS[key];
}

// The link for one menu entry. Within the Billing session Settings is a plain
// path; across sessions the link says switch=1, and Settings goes through
// /panel, the page that holds its sign-in.
function areaHref(key, current) {
  var last = areaStored(key);
  if ((key === "config" && current === "panel") || (key === "panel" && current === "config")) return last;
  if (key === "config") return "/panel?switch=1&to=" + encodeURIComponent(last);
  var cut = last.indexOf("#");
  var hash = cut >= 0 ? last.slice(cut) : "";
  var rest = cut >= 0 ? last.slice(0, cut) : last;
  return rest + (rest.indexOf("?") >= 0 ? "&" : "?") + "switch=1" + hash;
}

function areaRemember(current) {
  try {
    var p = location.pathname;
    if (!areaBelongs(current, p)) return;
    var q = (location.search || "").replace(/([?&])(switch|to)=[^&]*&?/g, "$1").replace(/[?&]$/, "");
    localStorage.setItem("areaLast:" + current, p + q + location.hash);
  } catch (e) {}
}

function areaWatch(current) {
  if (window.__areaWatch) return;
  window.__areaWatch = true;
  ["pushState", "replaceState"].forEach(function (name) {
    var orig = history[name];
    history[name] = function () {
      var r = orig.apply(this, arguments);
      areaRemember(current);
      return r;
    };
  });
  window.addEventListener("popstate", function () { areaRemember(current); });
  window.addEventListener("hashchange", function () { areaRemember(current); });
  window.addEventListener("pagehide", function () { areaRemember(current); });
}

// A switch arrives with ?switch=1[&to=/panel/config...]. Called once the page
// knows the person is signed in (active) or not (login).
function areaArrival(app, signedIn, ready) {
  var q = location.search || "";
  if (!/(?:^|[?&])switch=1(?:&|$)/.test(q)) return false;
  var m = /(?:^|[?&])to=([^&]*)/.exec(q);
  var to = "";
  try { to = m ? decodeURIComponent(m[1]) : ""; } catch (e) { to = ""; }
  if (to.charAt(0) !== "/" || to.indexOf("//") === 0 || to.indexOf("\\\\") >= 0) to = "";
  if (signedIn) {
    if (to && to !== location.pathname) { location.replace(to); return true; }
    try { history.replaceState({}, "", location.pathname + location.hash); } catch (e) {}
    return false;
  }
  if (!ready) return false;
  var back = to || location.pathname + (q.replace(/([?&])switch=1&?/, "$1").replace(/[?&]$/, "")) + location.hash;
  location.replace("/auth/start?app=" + app + "&to=" + encodeURIComponent(back));
  return true;
}

function mountAreaSwitch(menu) {
  var side = document.querySelector(".side");
  var brand = side && side.querySelector(".brand");
  if (!menu || !menu.items || menu.items.length < 2 || !brand) return;
  if (brand.getAttribute("data-areas")) { areaCounts(menu); return; }
  var current = menu.current;
  var btn = document.createElement("button");
  btn.type = "button";
  btn.id = "areabtn";
  btn.className = brand.className + " brandbtn";
  btn.setAttribute("data-areas", "1");
  btn.setAttribute("aria-haspopup", "menu");
  btn.setAttribute("aria-expanded", "false");
  btn.setAttribute("aria-controls", "areamenu");
  btn.innerHTML = brand.innerHTML + '<span class="areacaret" aria-hidden="true">\\u25BE</span>';
  brand.parentNode.replaceChild(btn, brand);

  var pop = document.createElement("div");
  pop.id = "areamenu";
  pop.className = "areamenu";
  pop.setAttribute("role", "menu");
  pop.setAttribute("aria-label", "Switch area");
  pop.hidden = true;
  var items = [];
  menu.items.forEach(function (it) {
    if (it.key === "config") {
      var sep = document.createElement("div");
      sep.className = "areasep";
      sep.setAttribute("role", "separator");
      pop.appendChild(sep);
    }
    var a = document.createElement("a");
    a.className = "areaitem";
    a.setAttribute("role", "menuitemradio");
    a.setAttribute("aria-checked", it.key === current ? "true" : "false");
    a.setAttribute("data-area", it.key);
    a.tabIndex = -1;
    a.href = it.key === current ? AREA_PATHS[it.key] : areaHref(it.key, current);
    var name = document.createElement("span");
    name.className = "areaname";
    name.textContent = it.label;
    var count = document.createElement("span");
    count.className = "areacount";
    count.setAttribute("data-count", it.key);
    name.appendChild(count);
    var tick = document.createElement("span");
    tick.className = "areatick";
    tick.setAttribute("aria-hidden", "true");
    tick.textContent = it.key === current ? "\\u2713" : "";
    var line = document.createElement("span");
    line.className = "arealine";
    line.textContent = it.line;
    a.appendChild(name);
    a.appendChild(tick);
    a.appendChild(line);
    pop.appendChild(a);
    items.push(a);
  });
  document.body.appendChild(pop);
  areaCounts(menu);

  function isOpen() { return !pop.hidden; }
  function place() {
    var r = btn.getBoundingClientRect();
    var w = Math.min(300, window.innerWidth - 24);
    pop.style.width = w + "px";
    pop.style.left = Math.max(12, Math.min(r.left, window.innerWidth - w - 12)) + "px";
    pop.style.top = (r.bottom + 6) + "px";
  }
  function open(focusIndex) {
    place();
    pop.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    var idx = focusIndex;
    if (idx === undefined) {
      idx = 0;
      items.forEach(function (n, i) { if (n.getAttribute("aria-checked") === "true") idx = i; });
    }
    items[idx].focus();
  }
  function close(refocus) {
    if (!isOpen()) return;
    pop.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    if (refocus) btn.focus();
  }
  btn.addEventListener("click", function () { if (isOpen()) close(false); else open(); });
  btn.addEventListener("keydown", function (e) {
    if (e.key === "ArrowDown") { e.preventDefault(); open(0); }
    else if (e.key === "ArrowUp") { e.preventDefault(); open(items.length - 1); }
  });
  pop.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { e.preventDefault(); close(true); return; }
    if (e.key === "Tab") { close(false); return; }
    if (e.key === " " || e.key === "Spacebar") { e.preventDefault(); if (document.activeElement && document.activeElement.click) document.activeElement.click(); return; }
    var at = items.indexOf(document.activeElement);
    var next = areaNextIndex(e.key, at, items.length);
    if (next >= 0) { e.preventDefault(); items[next].focus(); }
  });
  pop.addEventListener("click", function (e) {
    var a = e.target && e.target.closest ? e.target.closest("a.areaitem") : null;
    if (a && a.getAttribute("aria-checked") === "true") { e.preventDefault(); close(true); }
  });
  document.addEventListener("mousedown", function (e) {
    if (isOpen() && !pop.contains(e.target) && !btn.contains(e.target)) close(false);
  });
  window.addEventListener("resize", function () { close(false); });
  areaRemember(current);
  areaWatch(current);
}

function areaCounts(menu) {
  (menu.items || []).forEach(function (it) {
    var n = document.querySelector('[data-count="' + it.key + '"]');
    if (n) n.textContent = typeof it.count === "number" ? String(it.count) : "";
  });
}
`;

export function areaSwitchCss(): string {
  return `
  .brandbtn { all:unset; box-sizing:border-box; display:flex; align-items:center; gap:9px; width:100%; cursor:pointer;
    font-weight:600; font-size:15px; color:var(--heading, var(--text)); padding:4px 10px 16px; letter-spacing:-.01em; }
  .brandbtn .areacaret { margin-left:auto; color:var(--muted); font-size:12px; transition:transform .12s; }
  .brandbtn[aria-expanded="true"] .areacaret { transform:rotate(180deg); }
  .brandbtn:hover .areacaret { color:var(--text); }
  .brandbtn:focus-visible { outline:2px solid var(--ring, var(--accent)); outline-offset:2px; border-radius:var(--radius-sm); }
  .areamenu { position:fixed; z-index:60; background:var(--surface); border:1px solid var(--border); border-radius:var(--radius);
    box-shadow:var(--shadow-pop, var(--shadow)); padding:6px; max-height:calc(100vh - 24px); overflow-y:auto; }
  .areamenu[hidden] { display:none; }
  .areaitem { display:grid; grid-template-columns:1fr auto; gap:1px 10px; padding:8px 10px; border-radius:var(--radius-sm);
    color:var(--text); text-decoration:none; cursor:pointer; }
  .areaitem:hover, .areaitem:focus { background:var(--hover, var(--accent-weak)); outline:none; }
  .areaitem:focus-visible { outline:2px solid var(--ring, var(--accent)); outline-offset:-2px; }
  .areaitem[aria-checked="true"] .areaname { color:var(--accent); }
  .areaname { font-weight:600; font-size:14px; display:flex; align-items:center; gap:8px; }
  .areacount { font-size:11px; font-weight:600; padding:1px 7px; border-radius:999px; background:var(--accent-weak); color:var(--accent);
    font-variant-numeric:tabular-nums; }
  .areacount:empty { display:none; }
  .areatick { color:var(--accent); font-weight:700; align-self:center; }
  .arealine { grid-column:1 / -1; font-size:12.5px; color:var(--muted); }
  .areasep { height:1px; margin:6px 4px; background:var(--border); }
  `;
}
