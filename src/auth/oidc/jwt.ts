import { createPublicKey, createVerify } from "node:crypto";

type NodeJwk = Extract<Parameters<typeof createPublicKey>[0], { format: "jwk" }>["key"];

// Signature and claim checks for an OpenID Connect ID token. Only asymmetric
// algorithms are accepted: a token that names "none" or an HMAC algorithm is
// refused before any key is looked at.

const ALGORITHMS: Record<string, { kty: "RSA" | "EC"; hash: string; ieee?: boolean }> = {
  RS256: { kty: "RSA", hash: "sha256" },
  RS384: { kty: "RSA", hash: "sha384" },
  RS512: { kty: "RSA", hash: "sha512" },
  ES256: { kty: "EC", hash: "sha256", ieee: true },
  ES384: { kty: "EC", hash: "sha384", ieee: true },
};

export interface Jwk {
  kty?: string;
  kid?: string;
  use?: string;
  alg?: string;
}

export type JwtFailure = "malformed" | "algorithm" | "key" | "signature" | "issuer" | "audience" | "expired" | "not_yet_valid" | "nonce" | "subject";

export class JwtError extends Error {
  constructor(readonly reason: JwtFailure) {
    super(`id token refused: ${reason}`);
    this.name = "JwtError";
  }
}

export interface IdTokenChecks {
  issuer: string;
  audience: string;
  // Absent on a refresh response, where the nonce of the first sign-in no
  // longer applies.
  nonce?: string;
  now: number;
  skewMs?: number;
}

export type Claims = Record<string, unknown>;

function b64urlJson(part: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new JwtError("malformed");
}

export function peekKeyId(token: string): string | null {
  const first = token.split(".")[0] ?? "";
  try {
    const kid = b64urlJson(first).kid;
    return typeof kid === "string" ? kid : null;
  } catch {
    return null;
  }
}

export function verifyIdToken(token: string, keys: readonly Jwk[], checks: IdTokenChecks): Claims {
  if (token.length > 16_384) throw new JwtError("malformed");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]*$/.test(p))) throw new JwtError("malformed");
  const header = b64urlJson(parts[0]);
  const alg = typeof header.alg === "string" ? ALGORITHMS[header.alg] : undefined;
  if (!alg) throw new JwtError("algorithm");

  const kid = typeof header.kid === "string" ? header.kid : null;
  const candidates = keys.filter((k) => k.kty === alg.kty && (k.use === undefined || k.use === "sig") && (!k.alg || k.alg === header.alg));
  const key = kid ? candidates.find((k) => k.kid === kid) : candidates.length === 1 ? candidates[0] : undefined;
  if (!key) throw new JwtError("key");

  let ok = false;
  try {
    const verifier = createVerify(alg.hash);
    verifier.update(`${parts[0]}.${parts[1]}`);
    ok = verifier.verify(
      alg.ieee ? { key: createPublicKey({ key: key as unknown as NodeJwk, format: "jwk" }), dsaEncoding: "ieee-p1363" } : createPublicKey({ key: key as unknown as NodeJwk, format: "jwk" }),
      Buffer.from(parts[2], "base64url")
    );
  } catch {
    ok = false;
  }
  if (!ok) throw new JwtError("signature");

  const claims = b64urlJson(parts[1]);
  const skew = checks.skewMs ?? 60_000;
  if (claims.iss !== checks.issuer) throw new JwtError("issuer");
  const aud = claims.aud;
  const audList = typeof aud === "string" ? [aud] : Array.isArray(aud) ? aud : [];
  if (!audList.includes(checks.audience)) throw new JwtError("audience");
  if (audList.length > 1 && claims.azp !== checks.audience) throw new JwtError("audience");
  if (typeof claims.exp !== "number" || claims.exp * 1000 + skew <= checks.now) throw new JwtError("expired");
  if (typeof claims.nbf === "number" && claims.nbf * 1000 - skew > checks.now) throw new JwtError("not_yet_valid");
  if (typeof claims.iat === "number" && claims.iat * 1000 - skew > checks.now) throw new JwtError("not_yet_valid");
  if (checks.nonce !== undefined && claims.nonce !== checks.nonce) throw new JwtError("nonce");
  if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255) throw new JwtError("subject");
  return claims;
}
