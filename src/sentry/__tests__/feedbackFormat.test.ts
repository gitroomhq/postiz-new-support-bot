import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildConversationBody,
  buildMetadataNote,
  buildTicketAttributes,
  parseSentryLinkHeader,
  parseImportFloor,
  UNVERIFIED_SENDER_LINE,
} from "../feedbackFormat";

test("buildConversationBody escapes HTML and keeps structure", () => {
  const body = buildConversationBody('Hello <script>alert("x")</script> & friends\n\nSecond para\nwith break');
  assert.equal(
    body,
    UNVERIFIED_SENDER_LINE +
      '<p>Hello &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; friends</p><p>Second para<br>with break</p>'
  );
});

test("buildConversationBody handles empty and whitespace-only messages", () => {
  assert.equal(buildConversationBody(""), `${UNVERIFIED_SENDER_LINE}<p>(empty feedback message)</p>`);
  assert.equal(buildConversationBody("  \n\n  "), `${UNVERIFIED_SENDER_LINE}<p>(empty feedback message)</p>`);
});

test("buildConversationBody truncates pathological messages with a marker", () => {
  const body = buildConversationBody("a".repeat(70_000));
  assert.ok(body.endsWith("<p><i>[message truncated by import]</i></p>"));
  assert.ok(body.length < 65_000);
});

test("buildMetadataNote is minimal: short id header + escaped links only", () => {
  const note = buildMetadataNote({
    pageUrl: "https://app.example.com/x?a=1&b=2",
    shortId: "POSTIZ-1X",
    permalink: "https://sentry.io/organizations/acme/issues/42/",
  });
  assert.ok(note.includes("<b>Sentry feedback</b> · POSTIZ-1X"));
  assert.ok(note.includes('href="https://app.example.com/x?a=1&amp;b=2"'));
  assert.ok(note.includes("Open in Sentry"));
  // Operator-trimmed: no timestamp, no From line, no project slug, no footer
  // (submitter + time live on the conversation itself).
  assert.ok(!note.includes("Submitted"));
  assert.ok(!note.includes("From:"));
  assert.ok(!note.includes("emailed to the submitter"));

  const bare = buildMetadataNote({ pageUrl: null, shortId: null, permalink: null });
  assert.ok(bare.startsWith("<p><b>Sentry feedback</b></p><p><b>Sender not verified.</b>"));
  assert.ok(!bare.includes("Claimed"));
});

test("buildMetadataNote: the sender is unverified, ids are claims, a Stripe id is left out", () => {
  const note = buildMetadataNote({
    pageUrl: null,
    shortId: "POSTIZ-1X",
    permalink: null,
    identity: { userId: "usr_1", orgId: "org_<1>", stripeCustomerId: "cus_forged" },
  });
  assert.ok(note.includes("<b>Sender not verified.</b>"));
  assert.ok(note.includes("<p>Claimed by the form:<br>Postiz user: usr_1<br>Organization: org_&lt;1&gt;</p>"));
  assert.ok(!note.includes("cus_forged"));
  assert.ok(!note.includes("Stripe"));
});

test("buildTicketAttributes: plain Feedback title, capped description with fallback", () => {
  const attrs = buildTicketAttributes({ message: "  It broke  " });
  assert.equal(attrs._default_title_, "Feedback");
  assert.equal(attrs._default_description_, "It broke");

  assert.equal(buildTicketAttributes({ message: null })._default_description_, "(empty feedback message)");
  assert.equal(buildTicketAttributes({ message: "m".repeat(5000) })._default_description_.length, 4000);
});

test("parseSentryLinkHeader extracts the next cursor only when results are pending", () => {
  const more =
    '<https://sentry.io/api/0/organizations/acme/issues/?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", ' +
    '<https://sentry.io/api/0/organizations/acme/issues/?cursor=0:100:0>; rel="next"; results="true"; cursor="0:100:0"';
  assert.equal(parseSentryLinkHeader(more), "0:100:0");

  const done =
    '<https://sentry.io/api/0/organizations/acme/issues/?cursor=0:0:1>; rel="previous"; results="false"; cursor="0:0:1", ' +
    '<https://sentry.io/api/0/organizations/acme/issues/?cursor=0:100:0>; rel="next"; results="false"; cursor="0:100:0"';
  assert.equal(parseSentryLinkHeader(done), null);

  assert.equal(parseSentryLinkHeader(null), null);
  assert.equal(parseSentryLinkHeader('<https://x>; rel="previous"; results="true"; cursor="1:2:3"'), null);
});

test("parseImportFloor reads relative ages, now and explicit timestamps", () => {
  const now = new Date("2026-09-21T12:00:00Z");
  assert.equal(parseImportFloor("3d", now)?.toISOString(), "2026-09-18T12:00:00.000Z");
  assert.equal(parseImportFloor(" 12H ", now)?.toISOString(), "2026-09-21T00:00:00.000Z");
  assert.equal(parseImportFloor("90m", now)?.toISOString(), "2026-09-21T10:30:00.000Z");
  assert.equal(parseImportFloor("2w", now)?.toISOString(), "2026-09-07T12:00:00.000Z");
  assert.equal(parseImportFloor("now", now)?.toISOString(), now.toISOString());
  assert.equal(parseImportFloor("2026-09-18T00:00:00Z", now)?.toISOString(), "2026-09-18T00:00:00.000Z");
});

test("parseImportFloor refuses anything it cannot read exactly", () => {
  const now = new Date("2026-09-21T12:00:00Z");
  // A misread floor silently writes off real submissions, so nothing is guessed.
  for (const bad of ["", "soon", "3 days", "0d", "-2d", "3x", "yesterday"]) {
    assert.equal(parseImportFloor(bad, now), null, bad);
  }
  // A floor in the future would park everything behind it.
  assert.equal(parseImportFloor("2027-01-01T00:00:00Z", now), null);
});
