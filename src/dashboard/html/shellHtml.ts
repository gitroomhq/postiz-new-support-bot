import { stripeBaseCss } from "./stripeTheme";
import { dashboardCss } from "./styles";
import { clientCore } from "./clientCore";
import { clientBlocks } from "./clientBlocks";
import { clientModal } from "./clientModal";
import { clientPalette } from "./clientPalette";
import { clientPeek } from "./clientPeek";
import { clientCharts } from "./clientCharts";
import { clientEvidence } from "./clientEvidence";
import { clientLogin } from "./clientLogin";
import { areaSwitchJs } from "./clientAreas";
import { clientApp } from "./clientApp";

// Self-contained HTML shell for the merged admin panel (/panel). Ships as a
// template string (no build pipeline): inline CSS + vanilla JS, zero external
// requests (strict CSP allows only same-origin XHR to /panel/api/*).
//
// The page is dumb on purpose: the server (Dashboard + section modules)
// describes every block/cell/button; the client renders generically and posts
// interactions back. Dynamic text goes through textContent — never innerHTML
// with data. The client JS is assembled from the sibling client*.ts string
// modules (core → blocks → modal → app), all sharing the single `D` namespace
// inside one IIFE.

export interface DashboardShellCtx {
  nonce: string;
}

export function renderDashboardShell(ctx: DashboardShellCtx): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Billing</title>
<style nonce="${ctx.nonce}">
${stripeBaseCss()}
${dashboardCss()}
</style>
</head>
<body>
<div id="expired" class="overlay" hidden>
  <div class="card">
    <h2>Session ended</h2>
    <p class="muted">Your sign-in ended.</p>
    <button class="btn primary" id="expiredReload" type="button">Sign in again</button>
  </div>
</div>
<div id="login" class="overlay" hidden>
  <div class="card logincard">
    <h2>Billing</h2>
    <p class="muted">Sign in with your Postiz account.</p>
    <div id="loginErr" class="error" hidden></div>
    <a class="btn primary wide" id="loginGo" href="/auth/start?app=panel" hidden>Sign in</a>
    <p class="muted small" id="loginNotReady" hidden>Sign-in is not set up yet. An admin finishes it in Discord: /config.</p>
  </div>
</div>
<div id="app" hidden>
  <aside class="side">
    <div class="brand"><span class="dot">$</span> Billing</div>
    <nav id="nav"></nav>
  </aside>
  <div class="mainwrap">
    <header class="topbar">
      <button class="btn sm" id="menubtn" type="button" aria-label="Menu" aria-expanded="false">☰</button>
      <span class="jumpwrap"><input type="text" id="jump" placeholder="Search: name, email, amount, last4 or Stripe id (Ctrl+K)" autocomplete="off"><div id="palpop" class="palpop"></div></span>
      <span class="who" id="who"></span>
      <span class="morewrap bellwrap"><button class="btn sm" id="bellbtn" type="button" title="Needs attention" aria-label="Needs attention"></button><div id="bellpop" class="morepop"></div></span>
      <span class="morewrap createwrap"><button class="btn sm primary" id="createbtn" type="button">+ Create</button><div id="createmenu" class="morepop"></div></span>
      <button class="btn sm" id="themebtn" type="button" title="Color theme: click to switch">Auto</button>
      <button class="btn sm" id="logout" type="button">End session</button>
    </header>
    <main>
      <div id="crumbs"></div>
      <div id="flash" class="flash"></div>
      <div id="content"><p class="note">Loading…</p></div>
    </main>
  </div>
  <div id="scrim"></div>
</div>
<dialog id="helpmodal">
  <h2>Keyboard shortcuts</h2>
  <table class="helptable">
    <tr><td><kbd>Ctrl</kbd>+<kbd>K</kbd></td><td>Search</td></tr>
    <tr><td><kbd>g</kbd> then <kbd>h</kbd></td><td>Home</td></tr>
    <tr><td><kbd>g</kbd> then <kbd>p</kbd></td><td>Payments</td></tr>
    <tr><td><kbd>g</kbd> then <kbd>c</kbd></td><td>Customers</td></tr>
    <tr><td><kbd>g</kbd> then <kbd>b</kbd></td><td>Balances</td></tr>
    <tr><td><kbd>g</kbd> then <kbd>i</kbd></td><td>Invoices</td></tr>
    <tr><td><kbd>g</kbd> then <kbd>d</kbd></td><td>Disputes</td></tr>
    <tr><td><kbd>?</kbd></td><td>This help</td></tr>
  </table>
  <div class="drow">
    <button class="btn" id="helpClose" type="button">Close</button>
  </div>
</dialog>
<dialog id="modal">
  <h2 id="modalTitle"></h2>
  <div class="summary" id="modalSummary"></div>
  <p class="muted" id="modalQueue" hidden>You are not an admin for this action; it will be queued for admin approval.</p>
  <div id="modalInputs"></div>
  <div id="modalConfirm" hidden>
    <label>This action is destructive; type CONFIRM to proceed</label>
    <input type="text" id="confirmWord" autocomplete="off">
  </div>
  <div id="modalErr" class="error" hidden></div>
  <div class="drow">
    <button class="btn" id="modalCancel" type="button">Cancel</button>
    <button class="btn primary" id="modalGo" type="button">Run</button>
  </div>
</dialog>
<script nonce="${ctx.nonce}">
"use strict";
(function () {
${clientCore}
${clientBlocks}
${clientModal}
${clientPalette}
${clientPeek}
${clientCharts}
${clientEvidence}
${areaSwitchJs}
${clientLogin}
D.defaultPage = "home";
document.getElementById("expiredReload").addEventListener("click", function () { location.reload(); });
${clientApp}
})();
</script>
</body>
</html>`;
}
