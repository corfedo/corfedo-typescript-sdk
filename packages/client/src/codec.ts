// Validates and converts public API JSON using the generated schema descriptors.
// Requests are closed. Responses are open sets: they ignore additive fields, keep enum labels this
// version does not know, and read a union value of an unknown kind as its JSON object. Optional members that are not
// nullable read and write their defaults, as the public API models define them.
import { schemas } from "./generated/schemas.js";

export type TypeSpec =
  | "string"
  | "boolean"
  | "int32"
  | "uint32"
  | "uint64"
  | "id64"
  | "uuid"
  | "date-time"
  | "bytes"
  | "decimal"
  | "json"
  | { readonly array: TypeSpec }
  | { readonly map: TypeSpec }
  | string;

export interface FieldSpec {
  readonly name: string;
  readonly type: TypeSpec;
  readonly required?: boolean;
  readonly nullable?: boolean;
  readonly default?: unknown;
}

export type SchemaSpec =
  | { readonly enum: readonly string[] }
  | { readonly discriminator: string; readonly mapping: Readonly<Record<string, string>>; readonly open?: boolean }
  | { readonly tag?: string; readonly tagProperty?: string; readonly fields: readonly FieldSpec[] };

/** Marks a response union value of a kind this version does not know. */
export const unknownVariant: unique symbol = Symbol("corfedo.unknownVariant");

/** A response union value of a kind this version does not know: json is the value as received and is written back unchanged. */
export interface UnknownVariant {
  readonly [unknownVariant]: true;
  readonly json: { readonly [member: string]: unknown };
}

/** Whether a response union value is of a kind this version does not know; otherwise its kind narrows it. */
export function isUnknownVariant<T extends object>(value: T): value is Extract<T, UnknownVariant> {
  return unknownVariant in value;
}

/** Raised when a value does not conform to the public API schema. */
export class WireError extends Error {}

export type Mode = "request" | "response";

const uint64Max = 18_446_744_073_709_551_615n;
const int64Max = 9_223_372_036_854_775_807n;
const uuidPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
// Public API timestamps are UTC.
const dateTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,7})?(Z|[+-]00:00)$/;
const base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const decimalPattern = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
// The nesting bound of JSON values the SDK writes, as the API reads them.
const maximumJsonDepth = 64;

function fail(): never {
  throw new WireError("The value does not conform to the public API schema.");
}

function spec(name: string): SchemaSpec {
  const found = schemas[name];
  if (found === undefined) throw new Error(`Unknown schema ${name}.`);
  return found;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defaultValue(field: FieldSpec, mode: Mode): unknown {
  if (field.default !== undefined) return field.default;
  const type = field.type;
  if (typeof type === "object") return "map" in type ? {} : [];
  switch (type) {
    case "string":
      return "";
    case "boolean":
      return false;
    case "int32":
    case "uint32":
      return 0;
    case "uint64":
    case "id64":
      return 0n;
    case "bytes":
      return new Uint8Array();
    case "decimal":
      return 0;
    case "json":
      return null;
    case "uuid":
    case "date-time":
      return fail();
  }
  const target = spec(type);
  if ("enum" in target) return target.enum[0];
  if ("fields" in target) return decode(type, {}, mode);
  return fail();
}

function decodeInteger(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) fail();
  return value;
}

function decodeDecimal(value: unknown, positive: boolean): bigint {
  if (typeof value !== "string" || !(positive ? /^[1-9][0-9]{0,18}$/ : /^(0|[1-9][0-9]{0,19})$/).test(value)) fail();
  const result = BigInt(value);
  if (result > (positive ? int64Max : uint64Max)) fail();
  return result;
}

function decodeDecimalNumber(value: unknown): number {
  const result = typeof value === "string" && decimalPattern.test(value) ? Number(value) : value;
  if (typeof result !== "number" || !Number.isFinite(result)) fail();
  return result;
}

// Copies a JSON value; rejects values JSON cannot represent, such as undefined, bigint or non-finite numbers.
function json(value: unknown, depth = 0): unknown {
  if (depth > maximumJsonDepth) fail();
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : fail();
  if (Array.isArray(value)) return value.map((item) => json(item, depth + 1));
  if (!isObject(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))
    fail();
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) result[key] = json(item, depth + 1);
  return result;
}

function map(value: unknown, item: (value: unknown) => unknown): Record<string, unknown> {
  if (!isObject(value)) fail();
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === null || entry === undefined) fail();
    result[key] = item(entry);
  }
  return result;
}

function decodeValue(type: TypeSpec, value: unknown, mode: Mode): unknown {
  if (typeof type === "object") {
    if ("map" in type) return map(value, (item) => decodeValue(type.map, item, mode));
    if (!Array.isArray(value)) fail();
    return value.map((item) => {
      if (item === null) fail();
      return decodeValue(type.array, item, mode);
    });
  }
  switch (type) {
    case "string":
      if (typeof value !== "string") fail();
      return value;
    case "boolean":
      if (typeof value !== "boolean") fail();
      return value;
    case "int32":
      return decodeInteger(value, -2_147_483_648, 2_147_483_647);
    case "uint32":
      return decodeInteger(value, 0, 4_294_967_295);
    case "uint64":
      return decodeDecimal(value, false);
    case "id64":
      return decodeDecimal(value, true);
    case "uuid":
      if (typeof value !== "string" || !uuidPattern.test(value)) fail();
      return value.toLowerCase();
    case "date-time": {
      if (typeof value !== "string" || !dateTimePattern.test(value)) fail();
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) fail();
      return date;
    }
    case "bytes":
      if (typeof value !== "string" || !base64Pattern.test(value)) fail();
      return new Uint8Array(Buffer.from(value, "base64"));
    case "decimal":
      return decodeDecimalNumber(value);
    case "json":
      return json(value);
  }
  return decode(type, value, mode);
}

// A response enum takes any label; a request enum only a known one.
function label(target: { readonly enum: readonly string[] }, value: unknown, mode: Mode): string {
  if (typeof value !== "string" || !(target.enum.includes(value) || (mode === "response" && value.length > 0))) fail();
  return value;
}

// The variant schema of a union value, or null for a kind an open response union does not know.
function variant(
  target: {
    readonly discriminator: string;
    readonly mapping: Readonly<Record<string, string>>;
    readonly open?: boolean;
  },
  value: Record<string, unknown>,
  mode: Mode,
): string | null {
  const tag = value[target.discriminator];
  if (typeof tag !== "string" || tag.length === 0) fail();
  if (Object.hasOwn(target.mapping, tag)) return target.mapping[tag] as string;
  return target.open === true && mode === "response" ? null : fail();
}

/** Converts a parsed JSON value of the named schema into its SDK representation. */
export function decode(name: string, value: unknown, mode: Mode): unknown {
  const target = spec(name);
  if ("enum" in target) return label(target, value, mode);
  if (!isObject(value)) fail();
  if ("discriminator" in target) {
    const schema = variant(target, value, mode);
    if (schema === null)
      return { [unknownVariant]: true, [target.discriminator]: value[target.discriminator], json: json(value) };
    return decode(schema, value, mode);
  }
  const result: Record<string, unknown> = {};
  const tagProperty = target.tagProperty ?? "kind";
  if (target.tag !== undefined) {
    if (value[tagProperty] !== target.tag) fail();
    result[tagProperty] = target.tag;
  }
  for (const field of target.fields) {
    if (!Object.hasOwn(value, field.name)) {
      if (field.required) fail();
      result[field.name] = field.nullable ? null : defaultValue(field, mode);
      continue;
    }
    const item = value[field.name];
    if (item === null) {
      if (!field.nullable) fail();
      result[field.name] = null;
    } else result[field.name] = decodeValue(field.type, item, mode);
  }
  if (mode === "request") {
    for (const key of Object.keys(value))
      if (key !== tagProperty || target.tag === undefined) {
        if (!target.fields.some((field) => field.name === key)) fail();
      }
  }
  return result;
}

function encodeDecimal(value: unknown, positive: boolean): string {
  if (typeof value !== "bigint" || value < (positive ? 1n : 0n) || value > (positive ? int64Max : uint64Max)) fail();
  return value.toString();
}

function encodeValue(type: TypeSpec, value: unknown, mode: Mode): unknown {
  if (typeof type === "object") {
    if ("map" in type) return map(value, (item) => encodeValue(type.map, item, mode));
    if (!Array.isArray(value)) fail();
    return value.map((item) => {
      if (item === null || item === undefined) fail();
      return encodeValue(type.array, item, mode);
    });
  }
  switch (type) {
    case "string":
      if (typeof value !== "string") fail();
      return value;
    case "boolean":
      if (typeof value !== "boolean") fail();
      return value;
    case "int32":
      return decodeInteger(value, -2_147_483_648, 2_147_483_647);
    case "uint32":
      return decodeInteger(value, 0, 4_294_967_295);
    case "uint64":
      return encodeDecimal(value, false);
    case "id64":
      return encodeDecimal(value, true);
    case "uuid":
      if (typeof value !== "string" || !uuidPattern.test(value)) fail();
      return value.toLowerCase();
    case "date-time":
      if (!(value instanceof Date) || Number.isNaN(value.getTime())) fail();
      return value.toISOString();
    case "bytes":
      if (!(value instanceof Uint8Array)) fail();
      return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
    case "decimal":
      if (typeof value !== "number" || !Number.isFinite(value)) fail();
      return value;
    case "json":
      return json(value);
  }
  return encode(type, value, mode);
}

/**
 * Converts an SDK value of the named schema into a JSON-compatible value in schema member order.
 * Unknown members are rejected, null and absent nullable members are omitted and absent optional
 * members are written with their defaults. In a response, an unknown enum label and a union value
 * of an unknown kind are written as they were read.
 */
export function encode(name: string, value: unknown, mode: Mode): unknown {
  const target = spec(name);
  if ("enum" in target) return label(target, value, mode);
  if ("discriminator" in target && typeof value === "object" && value !== null && unknownVariant in value) {
    if (target.open !== true || mode !== "response") fail();
    return json((value as UnknownVariant).json);
  }
  if (!isObject(value)) fail();
  if ("discriminator" in target) {
    const schema = variant(target, value, mode);
    if (schema === null) fail();
    return encode(schema, value, mode);
  }
  const result: Record<string, unknown> = {};
  const tagProperty = target.tagProperty ?? "kind";
  if (target.tag !== undefined) {
    if (value[tagProperty] !== target.tag) fail();
    result[tagProperty] = target.tag;
  }
  for (const key of Object.keys(value))
    if ((key !== tagProperty || target.tag === undefined) && !target.fields.some((field) => field.name === key)) fail();
  for (const field of target.fields) {
    const item = value[field.name];
    if (item === undefined) {
      if (field.required) fail();
      if (!field.nullable) result[field.name] = encodeValue(field.type, defaultValue(field, "request"), mode);
    } else if (item === null) {
      if (!field.nullable) fail();
    } else result[field.name] = encodeValue(field.type, item, mode);
  }
  return result;
}
