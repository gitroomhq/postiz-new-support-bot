import { stripeBaseCss } from "../dashboard/html/stripeTheme";

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
}

// The Postiz OAuth callback page. It names the Discord account the link is
// for and asks before anything is exchanged; the confirm POST returns the code
// the Discord user types back into Discord.
export function renderLinkPage(input: { code: string; state: string; discordUserId: string; discordName: string | null }, nonce: string): string {
  const who = input.discordName ? `@${esc(input.discordName)}` : `the Discord user with ID ${esc(input.discordUserId)}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>Link Postiz to Discord</title>
<style nonce="${nonce}">
${stripeBaseCss()}
body { display:grid; place-items:center; padding:24px 16px; }
main { width:100%; max-width:460px; padding:32px; box-sizing:border-box;
  background:var(--surface); border:1px solid var(--border); border-radius:var(--radius); }
h1 { font-size:20px; margin-top:0; }
.muted { color:var(--muted); }
.code { font:600 28px/1.2 ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing:2px; color:var(--heading); margin:16px 0; }
.error { color:var(--danger); }
[hidden] { display:none; }
</style>
</head>
<body>
<main id="link" data-code="${esc(input.code)}" data-state="${esc(input.state)}">
<h1>Link Postiz to Discord</h1>
<section id="ask">
<p>This links your Postiz account to ${who} in the Postiz Discord.</p>
<p class="muted">Continue only if that is your own Discord account.</p>
<button id="go" class="btn primary" type="button">Link my account</button>
</section>
<section id="done" hidden>
<p>Type this code in Discord under your Start Here message:</p>
<p id="out" class="code"></p>
<p class="muted">Never give this code to anyone.</p>
</section>
<p id="err" class="error" hidden></p>
</main>
<script nonce="${nonce}">
(function () {
  var main = document.getElementById("link");
  var go = document.getElementById("go");
  var err = document.getElementById("err");
  go.addEventListener("click", function () {
    go.disabled = true;
    err.hidden = true;
    fetch(window.location.pathname, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", "x-panel-request": "1" },
      body: JSON.stringify({ code: main.dataset.code, state: main.dataset.state })
    })
      .then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (j) {
        if (j && j.ok && j.linkCode) {
          document.getElementById("out").textContent = j.linkCode;
          document.getElementById("ask").hidden = true;
          document.getElementById("done").hidden = false;
          return;
        }
        err.textContent = (j && j.error) || "Linking failed. Press Start Here in Discord again.";
        err.hidden = false;
      })
      .catch(function () {
        err.textContent = "Linking failed. Press Start Here in Discord again.";
        err.hidden = false;
      });
  });
})();
</script>
</body>
</html>`;
}
