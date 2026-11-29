import { decode, encode, WireError } from "./codec.js";
import { CorfedoError, CorfedoFailure } from "./errors.js";
import type { SchemaTypes } from "./generated/models.js";
import { requestSchemas } from "./generated/schemas.js";
import { validate } from "./validation.js";

export type SchemaName = keyof SchemaTypes;

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const maximumRequestBytes = 256 * 1024;
const maximumResponseBytes = 16 * 1024 * 1024;

/** Parses UTF-8 JSON of a schema; throws WireError for invalid JSON, types or invariants. */
export function readJson<K extends SchemaName>(type: K, bytes: Uint8Array): SchemaTypes[K] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(strictUtf8.decode(bytes));
  } catch {
    throw new WireError("The body is not valid UTF-8 JSON.");
  }
  const value = decode(type, parsed, requestSchemas.has(type) ? "request" : "response");
  validate(type, value);
  return value as SchemaTypes[K];
}

/** Serializes a schema value as UTF-8 JSON after checking its types and invariants; throws WireError. */
export function writeJson<K extends SchemaName>(type: K, value: SchemaTypes[K]): Uint8Array {
  const mode = requestSchemas.has(type) ? "request" : "response";
  const json = encode(type, value, mode);
  validate(type, decode(type, json, mode));
  return encoder.encode(JSON.stringify(json));
}

function wireFailure(type: SchemaName, operation: string, error: unknown): never {
  if (error instanceof WireError)
    throw new CorfedoError(
      requestSchemas.has(type) ? CorfedoFailure.InvalidRequest : CorfedoFailure.ProtocolIncompatible,
      operation,
    );
  throw error;
}

/**
 * Typed parsing and serialization of public API JSON, for example request files. Requests reject
 * unknown members, enum labels and union kinds. Responses are open: they ignore additive members
 * and keep labels and kinds this version does not know. Both apply the API's semantic checks.
 */
export const CorfedoWire = {
  parse<K extends SchemaName>(type: K, json: string | Uint8Array): SchemaTypes[K] {
    const bytes = typeof json === "string" ? encoder.encode(json) : json;
    const request = requestSchemas.has(type);
    if (bytes.length > (request ? maximumRequestBytes : maximumResponseBytes))
      throw new CorfedoError(request ? CorfedoFailure.RequestTooLarge : CorfedoFailure.ResponseTooLarge, "parse");
    try {
      return readJson(type, bytes);
    } catch (error) {
      return wireFailure(type, "parse", error);
    }
  },
  serialize<K extends SchemaName>(type: K, value: SchemaTypes[K]): string {
    let bytes: Uint8Array;
    try {
      bytes = writeJson(type, value);
    } catch (error) {
      return wireFailure(type, "serialize", error);
    }
    const request = requestSchemas.has(type);
    if (bytes.length > (request ? maximumRequestBytes : maximumResponseBytes))
      throw new CorfedoError(request ? CorfedoFailure.RequestTooLarge : CorfedoFailure.ResponseTooLarge, "serialize");
    return strictUtf8.decode(bytes);
  },
};
