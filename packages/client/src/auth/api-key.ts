import { createECDH, timingSafeEqual } from "node:crypto";
import { closeSync, openSync, readSync } from "node:fs";
import { inspect } from "node:util";
import { validateBase } from "../http/endpoint-policy.js";
import { coordinate, thumbprint } from "./dpop.js";
import { parseStrictJson } from "./strict-json.js";

const invalid = "The API-key file is invalid.";
const guidPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const emptyGuid = "00000000-0000-0000-0000-000000000000";
const fileMembers = ["type", "apiBaseUri", "clientId", "clientConnectionId", "tenantId", "actorId", "key"];
const keyMembers = ["kty", "crv", "kid", "x", "y", "d"];
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects.
const whitespaceOrControl = /[\s\u0000-\u001f\u007f-\u009f]/u;
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The private assertion key of an API key, as a JWK. */
export interface PrivateJwk {
  readonly kty: "EC";
  readonly crv: "P-256";
  readonly kid: string;
  readonly x: string;
  readonly y: string;
  readonly d: string;
}

class InvalidKey extends Error {}

function members(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new InvalidKey();
  const keys = Object.keys(value);
  if (keys.length !== names.length || !names.every((name) => Object.hasOwn(value, name))) throw new InvalidKey();
  return value as Record<string, unknown>;
}

function guid(value: unknown): string {
  if (typeof value !== "string" || !guidPattern.test(value)) throw new InvalidKey();
  const normalized = value.toLowerCase();
  if (normalized === emptyGuid) throw new InvalidKey();
  return normalized;
}

const jwks = new WeakMap<CorfedoApiKey, PrivateJwk>();

/** The private assertion key as a JWK, for signing client assertions; internal to the SDK. */
export function privateJwk(key: CorfedoApiKey): PrivateJwk {
  return jwks.get(key) as PrivateJwk;
}

/** Immutable API-key material and fixed connection binding. Each client derives its own signing key. */
export class CorfedoApiKey {
  readonly apiBaseUri: string;
  readonly clientId: string;
  readonly keyId: string;
  readonly clientConnectionId: string;
  readonly tenantId: string;
  readonly actorId: string;

  private constructor(document: Record<string, unknown>, jwk: PrivateJwk) {
    this.apiBaseUri = document.apiBaseUri as string;
    this.clientId = document.clientId as string;
    this.keyId = jwk.kid;
    this.clientConnectionId = guid(document.clientConnectionId);
    this.tenantId = guid(document.tenantId);
    this.actorId = guid(document.actorId);
    jwks.set(this, jwk);
  }

  /** Parses and validates API-key JSON; every failure is the same generic TypeError. */
  static fromJson(text: string): CorfedoApiKey {
    try {
      const document = members(parseStrictJson(text), fileMembers);
      const key = members(document.key, keyMembers);
      const { apiBaseUri, clientId } = document;
      if (document.type !== "corfedo_api_key" || typeof apiBaseUri !== "string" || typeof clientId !== "string")
        throw new InvalidKey();
      validateBase(apiBaseUri);
      if ([...clientId].length < 1 || [...clientId].length > 100 || whitespaceOrControl.test(clientId))
        throw new InvalidKey();
      if (key.kty !== "EC" || key.crv !== "P-256" || typeof key.kid !== "string") throw new InvalidKey();
      const x = coordinate(key.x);
      const y = coordinate(key.y);
      const d = coordinate(key.d);
      if (key.kid !== thumbprint(key.x as string, key.y as string)) throw new InvalidKey();
      const derived = createECDH("prime256v1");
      derived.setPrivateKey(d);
      const point = derived.getPublicKey();
      if (point.byteLength !== 65 || !timingSafeEqual(point.subarray(1), Buffer.concat([x, y]))) throw new InvalidKey();
      const jwk: PrivateJwk = Object.freeze({
        kty: "EC",
        crv: "P-256",
        kid: key.kid,
        x: key.x as string,
        y: key.y as string,
        d: key.d as string,
      });
      return new CorfedoApiKey(document, jwk);
    } catch {
      throw new TypeError(invalid);
    }
  }

  /** Reads a strict UTF-8 API-key file of 1 byte to 64 KiB. */
  static fromFile(path: string | URL): CorfedoApiKey {
    let bytes: Uint8Array;
    const file = openSync(path, "r");
    try {
      const buffer = new Uint8Array(65537);
      let length = 0;
      for (;;) {
        const bytesRead = readSync(file, buffer, length, buffer.byteLength - length, null);
        if (bytesRead === 0) break;
        length += bytesRead;
        if (length === buffer.byteLength) break;
      }
      bytes = buffer.subarray(0, length);
    } finally {
      closeSync(file);
    }
    if (bytes.byteLength < 1 || bytes.byteLength > 65536) throw new TypeError(invalid);
    let text: string;
    try {
      text = strictUtf8.decode(bytes);
    } catch {
      throw new TypeError(invalid);
    }
    return CorfedoApiKey.fromJson(text);
  }

  toString(): string {
    return `[API key ${this.clientId}/${this.keyId}]`;
  }

  toJSON(): string {
    return this.toString();
  }

  [inspect.custom](): string {
    return this.toString();
  }
}
