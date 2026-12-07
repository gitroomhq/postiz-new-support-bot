// Client module: the sign-in screen, and the confirmation a sensitive action
// asks for (T2): the person goes through the identity provider again and the
// page they were on reopens.

export const clientLogin = `
// The server redirects a refused sign-in to /panel?e=<code>; the text is fixed
// here, nothing from the URL is shown.
D.LOGIN_ERRORS = {
  denied: "Sign-in was cancelled.",
  expired: "That sign-in link expired or was already used. Try again.",
  config: "Sign-in is not set up yet. An admin finishes it in Discord: /config.",
  error: "The sign-in did not complete. Try again in a minute.",
  unverified: "Your account's email address is not verified.",
  group: "Your account is not allowed to open the dashboard.",
  stepup: "The confirmation did not go through. Try the action again."
};

D.showLogin = function (info) {
  if (areaArrival("panel", false, !!(info && info.ready))) return;
  D.q("app").hidden = true; D.q("expired").hidden = true;
  D.q("login").hidden = false;
  var code = "";
  var m = /(?:^|[?&])e=([a-z]+)/.exec(location.search || "");
  if (m) code = m[1];
  var err = D.q("loginErr");
  var msg = D.LOGIN_ERRORS[code] || "";
  err.textContent = msg; err.hidden = !msg;
  if (m) { try { history.replaceState({}, "", location.pathname + location.hash); } catch (e) {} }
  var ready = !!(info && info.ready);
  D.q("loginGo").hidden = !ready;
  D.q("loginNotReady").hidden = ready || code === "config";
};

// T2: sign in at the provider again, then come back to this page. The action
// is not repeated for the person; they press it again.
D.stepUpFlow = function () {
  var back = location.pathname + location.search + location.hash;
  location.href = "/auth/start?app=panel&confirm=1&to=" + encodeURIComponent(back);
};
`;
