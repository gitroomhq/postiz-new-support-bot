// Section actions an operator (read-only plus queued actions) may run. Every
// other `section:` key is admin-only: section actions call Stripe and the local
// stores directly instead of going through the billing gateway, so the role is
// enforced here, before the module sees the request. An allowlist on purpose:
// a new action is admin-only until someone adds it.
export const OPERATOR_SECTION_ACTIONS: ReadonlySet<string> = new Set([
  // Shared team bookmarks and notes.
  "section:balances.bookmark",
  "section:bookmarks.remove",
  "section:catalog.bookmark",
  "section:customers.bookmark",
  "section:disputes.bookmark",
  "section:invoices.bookmark",
  "section:links.bookmark",
  "section:payments.bookmark",
  "section:quotes.bookmark",
  "section:subscriptions.bookmark",
  "section:disputes.note_add",
  "section:payments.note_add",
  "section:disputes.watch",

  // Reads.
  "section:approvals.preview",
  "section:disputes.verdict_recompute",
  "section:quotes.pdf",
  "section:reports.refresh",

  // Dispute evidence preparation: staged at Stripe, never submitted.
  "section:disputes.draft_save",
  "section:disputes.stage_group",
  "section:disputes.file_upload",
  "section:disputes.file_remove",

  // Each refund rides the billing gateway, which queues it for an operator.
  "section:payments.bulk_refund",

  // Email delivery: open to every signed-in teammate by decision, audited.
  "section:customers.email_activation",
  "section:customers.email_unsuppress",

  // The operator's own credentials and sessions.
  "section:security.set_passphrase",
  "section:security.totp_confirm",
  "section:security.yubikey_add",
  "section:security.revoke_credential",
  "section:security.revoke_session",
]);

export function operatorMayRun(key: string): boolean {
  return OPERATOR_SECTION_ACTIONS.has(key);
}
