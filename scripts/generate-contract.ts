// Generates packages/client/src/generated/* from the pinned public API contract.
// Run with `node scripts/generate-contract.ts`; `--check` compares instead of writing.
import { readFileSync, writeFileSync } from "node:fs";

type Json = { [key: string]: Json } | Json[] | string | number | boolean | null;
type Schema = { [key: string]: Json };

const root = new URL("../", import.meta.url);
const output = new URL("packages/client/src/generated/", root);
const contract = JSON.parse(readFileSync(new URL("contracts/api-v1.json", root), "utf8")) as {
  components: { schemas: Record<string, Schema> };
  paths: Record<string, Record<string, Schema>>;
};
const schemas = contract.components.schemas;

// Defaults that differ from the type default; they equal the .NET SDK's model defaults.
const explicitDefaults: Record<string, Json> = {
  "CompleteCode.caseSensitive": true,
  "LookupCodeSymbols.caseSensitive": true,
  "LookupScopeNames.limit": 20,
  // The export omits the server's page limits of the dependency and security reads.
  "ListDependencies.limit": 50,
  "CompletePackages.limit": 10,
  "ListPackageUses.limit": 50,
  "ListSecurityFindings.limit": 50,
  "ListAdvisories.limit": 50,
};

// The SDK sends a new client message ID when the caller sets none; see AiOperations.
const sdkOptional = new Set(["SendAiMessage.clientMessageId"]);

const refName = (ref: string) => ref.slice(ref.lastIndexOf("/") + 1);
// An empty schema is any JSON value.
const isJson = (name: string) => Object.keys(schemas[name] as Schema).length === 0;
const parents = new Map<string, string>();
const names = new Map<string, string>(Object.keys(schemas).map((name) => [name, name]));
for (const [name, schema] of Object.entries(schemas)) {
  const mapping = (schema.discriminator as Schema | undefined)?.mapping as Record<string, string> | undefined;
  for (const ref of Object.values(mapping ?? {})) {
    const child = refName(ref);
    parents.set(child, name);
    names.set(child, child.slice(name.length));
  }
}
const nameOf = (schema: string) => names.get(schema) as string;

// Schemas reachable from request bodies are request types; the others are response types.
function references(value: Json, found: Set<string>) {
  if (Array.isArray(value)) for (const item of value) references(item, found);
  else if (value !== null && typeof value === "object")
    for (const [key, item] of Object.entries(value)) {
      if (key === "$ref" && typeof item === "string") found.add(refName(item));
      else references(item, found);
    }
}
function closure(roots: Set<string>) {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const name = stack.pop() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    const found = new Set<string>();
    references(schemas[name] as Json, found);
    stack.push(...found);
  }
  return seen;
}
const requestRoots = new Set<string>();
for (const item of Object.values(contract.paths))
  for (const operation of Object.values(item)) references(operation.requestBody ?? null, requestRoots);
const requestSchemas = closure(requestRoots);
const responseRoots = new Set<string>();
for (const item of Object.values(contract.paths))
  for (const operation of Object.values(item)) references(operation.responses ?? null, responseRoots);
const responseSchemas = closure(responseRoots);
// Event streams skip an event whose name they do not know before decoding it, so their event unions stay closed.
const eventUnions = new Set<string>();
for (const item of Object.values(contract.paths))
  for (const operation of Object.values(item)) {
    const content = (((operation.responses ?? {}) as Record<string, Schema>)["200"]?.content ?? {}) as Record<
      string,
      Schema
    >;
    for (const media of Object.values(content)) {
      const events = media["x-corfedo-events"] as Schema | undefined;
      if (events !== undefined) eventUnions.add(refName(events.$ref as string));
    }
  }
// Responses are open sets: a response enum field reads any label (`T | (string & {})`), and a response union reads a kind it
// does not know as its Unknown variant. Requests stay closed, so a schema both sides use must not carry an enum.
const openUnions = new Set(
  Object.keys(schemas).filter(
    (n) => schemas[n]?.discriminator !== undefined && responseSchemas.has(n) && !eventUnions.has(n),
  ),
);
for (const name of requestSchemas) {
  if (!responseSchemas.has(name) || parents.has(name) || schemas[name]?.properties === undefined) continue;
  const found = new Set<string>();
  references(schemas[name]?.properties as Json, found);
  if ([...found].some((n) => Array.isArray(schemas[n]?.enum)))
    throw new Error(`${name} is used by requests and responses and has an enum field`);
}

interface Property {
  name: string;
  required: boolean;
  nullable: boolean;
  type: string;
  tsType: string;
  defaultValue: Json | undefined;
}

function unwrap(schema: Schema): [Schema, boolean] {
  if (Array.isArray(schema.oneOf)) {
    const options = schema.oneOf as Schema[];
    return [options.find((option) => option.type !== "null") as Schema, options.some((o) => o.type === "null")];
  }
  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((t) => t !== "null");
    return [{ ...schema, type: types[0] as string }, schema.type.includes("null")];
  }
  return [schema, false];
}

function describe(schema: Schema, response = false): { type: string; tsType: string } {
  if (typeof schema.$ref === "string") {
    const name = refName(schema.$ref);
    if (isJson(name)) return { type: '"json"', tsType: "JsonValue" };
    const open = response && Array.isArray(schemas[name]?.enum);
    return { type: JSON.stringify(nameOf(name)), tsType: open ? `${nameOf(name)} | (string & {})` : nameOf(name) };
  }
  if (typeof schema.pattern === "string") {
    if (schema.pattern === "^(0|[1-9][0-9]*)$") return { type: '"uint64"', tsType: "bigint" };
    if (schema.pattern === "^[1-9][0-9]*$") return { type: '"id64"', tsType: "bigint" };
    // Decimal amounts are JSON numbers; the export also allows their decimal string form.
    if (schema.pattern === "^-?(?:0|[1-9]\\d*)(?:\\.\\d+)?$" && schema.format === "double")
      return { type: '"decimal"', tsType: "number" };
    throw new Error(`Unsupported pattern ${schema.pattern}`);
  }
  switch (schema.type) {
    case "string":
      if (schema.format === "uuid") return { type: '"uuid"', tsType: "string" };
      if (schema.format === "date-time") return { type: '"date-time"', tsType: "Date" };
      if (schema.format === "byte") return { type: '"bytes"', tsType: "Uint8Array" };
      if (schema.format !== undefined) throw new Error(`Unsupported string format ${String(schema.format)}`);
      return { type: '"string"', tsType: "string" };
    case "boolean":
      return { type: '"boolean"', tsType: "boolean" };
    case "integer":
      if (schema.format === "int32" || schema.format === "uint32")
        return { type: JSON.stringify(schema.format), tsType: "number" };
      throw new Error(`Unsupported integer format ${String(schema.format)}`);
    case "array": {
      const item = describe(unwrap(schema.items as Schema)[0], response);
      return {
        type: `{ array: ${item.type} }`,
        tsType: item.tsType.includes(" ") ? `(${item.tsType})[]` : `${item.tsType}[]`,
      };
    }
    case "object": {
      if (typeof schema.additionalProperties !== "object" || schema.properties !== undefined)
        throw new Error(`Unsupported object schema ${JSON.stringify(schema)}`);
      const item = describe(unwrap(schema.additionalProperties as Schema)[0], response);
      return { type: `{ map: ${item.type} }`, tsType: `Record<string, ${item.tsType}>` };
    }
    default:
      throw new Error(`Unsupported schema ${JSON.stringify(schema)}`);
  }
}

// The member that names a union variant, for variants of a discriminated union.
function tagProperty(name: string): string | undefined {
  const parent = parents.get(name);
  return parent === undefined
    ? undefined
    : ((schemas[parent] as Schema).discriminator as { propertyName: string }).propertyName;
}

function properties(name: string, schema: Schema): Property[] {
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const tagged = tagProperty(name);
  return Object.entries((schema.properties as Record<string, Schema> | undefined) ?? {})
    .filter(([property]) => property !== tagged)
    .map(([property, value]) => {
      const [inner, nullable] = unwrap(value);
      const explicit = explicitDefaults[`${name}.${property}`];
      const response = !requestSchemas.has(name);
      return {
        name: property,
        required: required.has(property) && !sdkOptional.has(`${name}.${property}`),
        nullable,
        ...describe(inner, response),
        defaultValue: explicit,
      };
    });
}

const header =
  "// Generated by scripts/generate-contract.ts from contracts/api-v1.json (Apache-2.0); see contracts/NOTICE.\n";
const models: string[] = [
  header,
  'import type { UnknownVariant } from "../codec.js";\n',
  "/** Any JSON value. */\nexport type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };\n",
];
const specs: string[] = [
  header,
  'import type { SchemaSpec } from "../codec.js";\n',
  "export const schemas: Readonly<Record<string, SchemaSpec>> = {",
];
for (const [name, schema] of Object.entries(schemas)) {
  if (isJson(name)) continue;
  const typeName = nameOf(name);
  const description = typeof schema.description === "string" ? `/** ${schema.description} */\n` : "";
  if (Array.isArray(schema.enum)) {
    const values = schema.enum as string[];
    models.push(`${description}export type ${typeName} = ${values.map((v) => JSON.stringify(v)).join(" | ")};\n`);
    specs.push(`  ${typeName}: { enum: ${JSON.stringify(values)} },`);
    continue;
  }
  const discriminator = schema.discriminator as { propertyName: string; mapping: Record<string, string> } | undefined;
  if (discriminator !== undefined) {
    const variants = Object.entries(discriminator.mapping).map(([tag, ref]) => [tag, nameOf(refName(ref))] as const);
    const open = openUnions.has(name);
    const members = variants.map(([, variant]) => variant);
    if (open) {
      const property = discriminator.propertyName;
      models.push(
        `/** A ${typeName} value whose ${property} this version does not know; json holds the value as received. */\n` +
          `export interface Unknown${typeName} extends UnknownVariant {\n  ${property}: string;\n}\n`,
      );
      members.push(`Unknown${typeName}`);
    }
    models.push(`${description}export type ${typeName} = ${members.join(" | ")};\n`);
    const mapping = variants.map(([tag, variant]) => `${JSON.stringify(tag)}: ${JSON.stringify(variant)}`).join(", ");
    specs.push(
      `  ${typeName}: { discriminator: ${JSON.stringify(discriminator.propertyName)}, mapping: { ${mapping} }${open ? ", open: true" : ""} },`,
    );
    continue;
  }
  const request = requestSchemas.has(name);
  const fields = properties(name, schema);
  const tagged = tagProperty(name);
  const tag = parents.has(name)
    ? Object.entries(
        ((schemas[parents.get(name) as string] as Schema).discriminator as { mapping: Record<string, string> }).mapping,
      ).find(([, ref]) => refName(ref) === name)?.[0]
    : undefined;
  const declared = (schema.properties as Record<string, Schema> | undefined)?.[tagged ?? ""]?.const;
  if (declared !== undefined && declared !== tag)
    throw new Error(`${name} fixes ${tagged} to another value than its mapping`);
  const lines = fields.map((field) => {
    const optional = request && !field.required;
    const nullable = field.nullable ? " | null" : "";
    return `  ${field.name}${optional ? "?" : ""}: ${field.tsType}${nullable};`;
  });
  if (tag !== undefined) lines.unshift(`  ${tagged}: ${JSON.stringify(tag)};`);
  models.push(`${description}export interface ${typeName} {\n${lines.join("\n")}\n}\n`);
  const fieldSpecs = fields.map((field) => {
    const parts = [`name: ${JSON.stringify(field.name)}`, `type: ${field.type}`];
    if (field.required) parts.push("required: true");
    if (field.nullable) parts.push("nullable: true");
    if (field.defaultValue !== undefined) parts.push(`default: ${JSON.stringify(field.defaultValue)}`);
    return `      { ${parts.join(", ")} },`;
  });
  const tagSpec = tag === undefined ? "" : ` tag: ${JSON.stringify(tag)}, tagProperty: ${JSON.stringify(tagged)},`;
  specs.push(`  ${typeName}: {${tagSpec}\n    fields: [\n${fieldSpecs.join("\n")}\n    ],\n  },`);
}
specs.push("};\n");

const typeNames = Object.entries(schemas)
  .filter(([name, schema]) => !Array.isArray(schema.enum) && !isJson(name))
  .map(([name]) => nameOf(name));
models.push(
  `/** Object and union schemas by name. */\nexport interface SchemaTypes {\n${typeNames.map((n) => `  ${n}: ${n};`).join("\n")}\n}\n`,
);
const requestNames = [...requestSchemas]
  .filter((name) => !isJson(name))
  .map(nameOf)
  .sort();
specs.push(`/** Schemas reachable from request bodies; they reject unknown members. */`);
specs.push(`export const requestSchemas: ReadonlySet<string> = new Set(${JSON.stringify(requestNames)});\n`);

// x-corfedo-events names the event union of an operation's text/event-stream response; each event's SSE name is its type.
const eventStreams: [string, string][] = [];
for (const item of Object.values(contract.paths))
  for (const operation of Object.values(item)) {
    const responses = (operation.responses ?? {}) as Record<string, Schema>;
    const stream = ((responses["200"]?.content ?? {}) as Record<string, Schema>)["text/event-stream"];
    const events = stream?.["x-corfedo-events"] as Schema | undefined;
    if (events === undefined) continue;
    const union = refName(events.$ref as string);
    if ((schemas[union]?.discriminator as Schema | undefined)?.propertyName !== "type")
      throw new Error(`${union} is not an event union discriminated by type`);
    eventStreams.push([operation.operationId as string, nameOf(union)]);
  }
specs.push(`/** The event union of each operation that streams server-sent events, from x-corfedo-events. */`);
specs.push(
  `export const eventStreams: Readonly<Record<string, string>> = {\n${eventStreams.map(([id, union]) => `  ${id}: ${JSON.stringify(union)},`).join("\n")}\n};\n`,
);

const files = new Map([
  ["models.ts", models.join("\n")],
  ["schemas.ts", specs.join("\n")],
]);
const check = process.argv.includes("--check");
let stale = false;
for (const [file, text] of files) {
  const target = new URL(file, output);
  if (check) {
    let current = "";
    try {
      current = readFileSync(target, "utf8");
    } catch {}
    if (current !== text) {
      console.error(`packages/client/src/generated/${file} is not current; run node scripts/generate-contract.ts.`);
      stale = true;
    }
  } else writeFileSync(target, text);
}
if (stale) process.exit(1);
