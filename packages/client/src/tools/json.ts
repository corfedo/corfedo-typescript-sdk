// Compact JSON text of tool results with exact integers.

/** A tool result value. `bigint` values are written as exact JSON numbers. */
export type Json = string | number | bigint | boolean | null | readonly Json[] | { readonly [member: string]: Json };

/** Compact JSON with exact integers, member order kept and only required escapes. */
export function stringify(value: Json): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Tool results contain only finite numbers.");
    return JSON.stringify(value);
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stringify).join(",")}]`;
  const members = Object.entries(value as { readonly [member: string]: Json });
  return `{${members.map(([name, member]) => `${JSON.stringify(name)}:${stringify(member)}`).join(",")}}`;
}
