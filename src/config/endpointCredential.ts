// A stored credential belongs to the host it was entered for. Repointing the
// address must not carry the token or key to the new host, or anyone who may
// edit the address can read the credential back on a server of their own.
//
//  - "keep":   same address, or none before (the credential went nowhere yet).
//  - "clear":  the stored credential is dropped in the same save and must be
//              entered again for the new address.
//  - "refuse": the credential comes from the environment, so it cannot be
//              dropped; the address may only change where the credential is set.
export type EndpointChange = "keep" | "clear" | "refuse";

export function normalizeEndpoint(url: string | null | undefined): string | null {
  return url?.trim().replace(/\/+$/, "") || null;
}

// prev and next are the EFFECTIVE addresses (an env-pinned address wins over
// the stored one, so a stored edit under a pin changes nothing).
export function endpointChange(prev: string | null, next: string | null, credentialPinned: boolean): EndpointChange {
  const before = normalizeEndpoint(prev);
  const after = normalizeEndpoint(next);
  if (before === after || before === null) return "keep";
  return credentialPinned ? "refuse" : "clear";
}

export class EndpointCredentialPinnedError extends Error {
  constructor(readonly envVar: string) {
    super(`The credential comes from ${envVar} in the environment, so the address can only change there.`);
    this.name = "EndpointCredentialPinnedError";
  }
}
