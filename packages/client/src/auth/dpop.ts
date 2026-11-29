// DPoP proof keys and proofs (RFC 9449) and RFC 7638 thumbprints.
import { createHash, webcrypto } from "node:crypto";
import { inspect } from "node:util";

const base64UrlPattern = /^[A-Za-z0-9_-]+$/;
const encoder = new TextEncoder();

/** The public P-256 JWK of a proof key. */
export interface PublicJwk {
  readonly kty: "EC";
  readonly crv: "P-256";
  readonly x: string;
  readonly y: string;
}

/** Signs ES256 DPoP proofs without requiring export of private key material. */
export interface ProofKey {
  readonly publicJwk: PublicJwk;
  /** Returns a 64-byte IEEE P1363 ES256 signature over the message. */
  sign(message: Uint8Array): Promise<Uint8Array>;
}

export function base64Url(data: Uint8Array): string {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64url");
}

/** Decodes a canonical unpadded base64url P-256 coordinate or scalar of exactly 32 bytes. */
export function coordinate(text: unknown): Uint8Array {
  if (typeof text !== "string" || !base64UrlPattern.test(text))
    throw new TypeError("A canonical P-256 coordinate is required.");
  const data = new Uint8Array(Buffer.from(text, "base64url"));
  if (data.byteLength !== 32 || base64Url(data) !== text)
    throw new TypeError("A canonical P-256 coordinate is required.");
  return data;
}

/** RFC 7638 thumbprint of a P-256 public key. */
export function thumbprint(x: string, y: string): string {
  return createHash("sha256").update(`{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`).digest("base64url");
}

/** A P-256 proof key generated in process memory; its private key is not extractable. */
export class InMemoryProofKey implements ProofKey {
  readonly publicJwk: PublicJwk;
  readonly #privateKey: webcrypto.CryptoKey;

  private constructor(publicJwk: PublicJwk, privateKey: webcrypto.CryptoKey) {
    this.publicJwk = publicJwk;
    this.#privateKey = privateKey;
  }

  static async create(): Promise<InMemoryProofKey> {
    const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
    const jwk = await webcrypto.subtle.exportKey("jwk", pair.publicKey);
    if (typeof jwk.x !== "string" || typeof jwk.y !== "string") throw new TypeError("P-256 key export failed.");
    return new InMemoryProofKey(Object.freeze({ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }), pair.privateKey);
  }

  async sign(message: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.#privateKey, message));
  }

  toString(): string {
    return "[proof key redacted]";
  }

  toJSON(): string {
    return this.toString();
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

/** The URL without query and fragment, with a lowercase scheme and host and no default port. */
export function targetUri(url: string | URL): string {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
}

function encodePart(value: unknown): string {
  return base64Url(encoder.encode(JSON.stringify(value)));
}

/** Creates a fresh DPoP proof; `ath` binds the access token on API requests. */
export async function createProof(key: ProofKey, method: string, url: string | URL, token?: string): Promise<string> {
  const jwk = key.publicJwk as unknown as Record<string, unknown>;
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || "d" in jwk)
    throw new TypeError("A public P-256 proof key is required.");
  coordinate(jwk.x);
  coordinate(jwk.y);
  const header = { typ: "dpop+jwt", alg: "ES256", jwk: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y } };
  const payload: Record<string, unknown> = {
    jti: base64Url(webcrypto.getRandomValues(new Uint8Array(16))),
    htm: method,
    htu: targetUri(url),
    iat: Math.floor(Date.now() / 1000),
  };
  if (token !== undefined) payload.ath = createHash("sha256").update(token, "ascii").digest("base64url");
  const signingInput = `${encodePart(header)}.${encodePart(payload)}`;
  const signature = await key.sign(encoder.encode(signingInput));
  if (signature.byteLength !== 64) throw new TypeError("An ES256 proof signature must have 64 bytes.");
  return `${signingInput}.${base64Url(signature)}`;
}
