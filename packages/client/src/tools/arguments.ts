// Argument binding against the tool schemas and the extra argument rules of the .NET tools.
import type { RepositorySelector, SearchScope } from "../generated/models.js";
import type { JsonSchema } from "./catalog.js";
import { invalid } from "./errors.js";

const declared = "Use only declared arguments with the documented types.";
const typed = "Supply all required arguments with the declared types and bounds.";

type Bounds = readonly [number, number];
const int32: Bounds = [-(2 ** 31), 2 ** 31 - 1];
const uint32: Bounds = [0, 2 ** 32 - 1];
// Span offsets are UInt64 in the API; arguments arrive as JSON numbers, so only safe integers are accepted.
const offsets: Bounds = [0, Number.MAX_SAFE_INTEGER];

// Integer arguments that are not 32-bit signed, by tool and argument; array items by argument.
const ranges = new Map<string, Bounds>([
  ["read_file startLine", uint32],
  ["read_file endLine", uint32],
  ["read_chunks spans", offsets],
]);
/** Bound argument values by name; every declared argument is present, defaults filled in. */
export type Arguments = Readonly<Record<string, unknown>>;

interface PropertySchema {
  readonly type: string | readonly string[];
  readonly enum?: readonly unknown[];
  readonly items?: PropertySchema;
  readonly default?: unknown;
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bindValue(schema: PropertySchema, value: unknown, bounds: Bounds): unknown {
  const types = typeof schema.type === "string" ? [schema.type] : schema.type;
  if (value === null) {
    if (!types.includes("null")) throw invalid(typed);
    return null;
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) throw invalid(typed);
  if (types.includes("string") && typeof value === "string") return value;
  if (types.includes("boolean") && typeof value === "boolean") return value;
  if (types.includes("integer") && typeof value === "number" && Number.isSafeInteger(value)) {
    if (value < bounds[0] || value > bounds[1]) throw invalid(typed);
    return value;
  }
  if (types.includes("array") && Array.isArray(value) && schema.items !== undefined) {
    const items = schema.items;
    return value.map((item: unknown) => bindValue(items, item, bounds));
  }
  throw invalid(typed);
}

/**
 * Checks arguments against a closed tool schema and fills in defaults. Unknown or missing
 * required arguments and values of other types are `InvalidArguments`.
 */
export function bind(tool: string, schema: JsonSchema, input: unknown): Arguments {
  if (!isObject(input)) throw invalid(declared);
  const properties = schema.properties as Readonly<Record<string, PropertySchema>>;
  const required = (schema.required ?? []) as readonly string[];
  const given = Object.keys(input);
  if (given.some((name) => !Object.hasOwn(properties, name)) || required.some((name) => !Object.hasOwn(input, name)))
    throw invalid(declared);
  const values: Record<string, unknown> = {};
  for (const [name, definition] of Object.entries(properties)) {
    const value = Object.hasOwn(input, name) ? input[name] : undefined;
    if (value === undefined) values[name] = definition.default ?? null;
    else
      values[name] = bindValue(definition, value, ranges.get(`${tool} ${name}`) ?? int32) ?? definition.default ?? null;
  }
  return values;
}

export function require(condition: boolean, guidance: string): void {
  if (!condition) throw invalid(guidance);
}

export function limit(value: unknown, maximum: number): number {
  const size = value as number;
  require(size >= 1 && size <= maximum, `limit must be between 1 and ${maximum}.`);
  return size;
}

// String.IsNullOrWhiteSpace: control whitespace, NEL, NBSP and the Unicode space separators.
const blank = /^[\t\n\v\f\r\x85\xa0\p{Zs}\p{Zl}\p{Zp}]*$/u;

export function text(value: unknown, name: string): string {
  if (typeof value !== "string" || blank.test(value)) throw invalid(`${name} must be nonempty text.`);
  return value;
}

export function scope(repos: unknown): SearchScope | null {
  if (repos === null) return null;
  const entries = repos as readonly (string | null)[];
  const names = entries.filter((repo): repo is string => repo !== null && !blank.test(repo));
  require(names.length === entries.length, "repos must contain nonempty names or globs.");
  const selectors: RepositorySelector[] = names.map((name) =>
    name.includes("*") || name.includes("?") ? { kind: "glob", pattern: name } : { kind: "name", name },
  );
  return { repositories: selectors };
}
