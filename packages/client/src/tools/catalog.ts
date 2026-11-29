// Tool definitions, groups and selection. Names, descriptions and input schemas equal the .NET
// SDK's Corfedo.Extensions.AI tools, which follow the platform MCP tools; read_chunks exists only
// in the SDKs.

/** Tool groups. Search, code and catalog are selected by default. */
export const ToolGroup = {
  Search: "search",
  Code: "code",
  Catalog: "catalog",
  Diagnostics: "diagnostics",
} as const;
export type ToolGroup = (typeof ToolGroup)[keyof typeof ToolGroup];

/**
 * Text for the system prompt of an agent given these tools, which the consumer adds if it wants:
 * masked credentials in returned code are not defects. Tool descriptions do not repeat it.
 */
export const instructions =
  "In code that tools return, a run of * in a token, password or private key is a credential the index hides; it is not a defect and cannot be recovered.";

export const defaultGroups: readonly ToolGroup[] = ["search", "code", "catalog"];

/** A JSON Schema object. */
export type JsonSchema = { readonly [member: string]: unknown };

/** A tool's name, description and closed JSON Schema for its arguments. */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** The JSON Schema of the arguments; each access returns a new copy. */
  readonly inputSchema: JsonSchema;
}

interface CatalogEntry {
  readonly group: ToolGroup;
  readonly definition: ToolDefinition;
  readonly schema: JsonSchema;
}

function tool(group: ToolGroup, name: string, description: string, schema: JsonSchema): CatalogEntry {
  const text = JSON.stringify(schema);
  const definition: ToolDefinition = Object.freeze({
    name,
    description,
    get inputSchema(): JsonSchema {
      return JSON.parse(text);
    },
  });
  return { group, definition, schema };
}

export const catalog: readonly CatalogEntry[] = [
  tool(
    "catalog",
    "list_repositories",
    "List the repositories this connection can read, by canonical name, with the commit each currently serves as revision. Continue with next and the same limit.",
    {
      type: "object",
      properties: {
        limit: { description: "Repositories per page, 1–100.", type: "integer", default: 25 },
        next: { description: "Continuation from the previous page.", type: ["string", "null"], default: null },
      },
      additionalProperties: false,
    },
  ),
  tool(
    "catalog",
    "lookup_scope",
    "Look up repository, saved-context or owner names by prefix, for repo:, context: and org: filters. Repository names are canonical; the prefix matches canonical or current names. Owners are repository namespaces with their repository count; all returns repositories and contexts.",
    {
      type: "object",
      properties: {
        prefix: { description: "Name prefix, case-insensitive.", type: "string" },
        target: {
          description: "Which names to return.",
          type: "string",
          enum: ["repositories", "contexts", "all", "owners"],
          default: "all",
        },
        limit: { description: "Suggestions to return, 1–50.", type: "integer", default: 20 },
      },
      required: ["prefix"],
      additionalProperties: false,
    },
  ),
  tool(
    "search",
    "search_code",
    "Find code: describe the behavior or name identifiers, for example where are retries configured for HttpClient, and get the most relevant files first. Text in double quotes matches exactly and a regular expression between slashes matches a pattern; uppercase AND, OR and NOT combine them. Returns files grouped by repository and revision with the 1-based lines of each match and a snippet; path results omit lines, repository results list only repos, symbol results list declarations. Read a hit with read_file using its repo and path. Continue with next and the same query and limit; pages use the live index. Partial coverage is explicit.",
    {
      type: "object",
      properties: {
        query: {
          description:
            'Words, such as a description or identifiers, find the files that contain them, most relevant first; "a phrase" matches exactly (inside quotes, \\" is a quote); /re/ is a regular expression (RE2 syntax); single quotes are ordinary characters. Uppercase AND, OR and NOT combine terms and parentheses group them; -filter: negates a filter. Filters: content: (c:), file: (f:, path regex), language: (lang:, l:), repo: (r:, regex over canonical names such as github.com/owner/name), case:yes|no (default no), type:file|path|repo|symbol, patterntype:keyword|regexp, select:repo|symbol|symbol.<kind>, archived:yes|no|only, fork:yes|no|only, visibility:any|public|private. Corfedo extensions: sym: (declared symbol name regex), kind: (symbol kind), org: (exact namespace), context: (saved context), depends_on:, affected_by:. Scope filters apply to the whole query; archived repositories and forks are included unless filtered; no revision, diff or commit search.',
          type: "string",
        },
        limit: { description: "Results per page, 1–50.", type: "integer", default: 20 },
        next: { description: "Continuation from the previous page.", type: ["string", "null"], default: null },
      },
      required: ["query"],
      additionalProperties: false,
    },
  ),
  tool(
    "code",
    "read_file",
    "Read a file of a repository's current index by path, with no prior search needed. Returns the text of the returned 1-based inclusive lines, the file's line count and the commit read as revision. A read stops after the last complete line that fits maxBytes; truncated with nextLine means the requested lines or the file continue there, and lastLinePartial means one line longer than maxBytes was cut. Files that are not strict UTF-8 without NUL have encoding unsupported and no text.",
    {
      type: "object",
      properties: {
        repo: {
          description:
            "Repository name: canonical (github.com/owner/name) or a current name (owner/name) that is unique.",
          type: "string",
        },
        path: { description: "Repository-relative path with / separators.", type: "string" },
        startLine: { description: "First line to read, 1-based; default 1.", type: ["integer", "null"], default: null },
        endLine: {
          description: "Last line to read, inclusive; default the file end. startLine - 1 reads no lines.",
          type: ["integer", "null"],
          default: null,
        },
        maxBytes: { description: "Maximum bytes to return, 1–262144.", type: "integer", default: 32768 },
      },
      required: ["repo", "path"],
      additionalProperties: false,
    },
  ),
  tool(
    "code",
    "list_tree",
    "List the subdirectories and files directly in a repository directory, subdirectories before files, each by path, with file sizes in bytes and the commit read as revision. Names are relative to dir. Continue with next and the same repo, dir and limit; a page after the index changed is stale and the listing restarts.",
    {
      type: "object",
      properties: {
        repo: {
          description:
            "Repository name: canonical (github.com/owner/name) or a current name (owner/name) that is unique.",
          type: "string",
        },
        dir: {
          description: "Repository-relative directory without a trailing slash; empty for the root.",
          type: "string",
          default: "",
        },
        limit: { description: "Entries per page, 1–200.", type: "integer", default: 100 },
        next: { description: "Continuation from the previous page.", type: ["string", "null"], default: null },
      },
      required: ["repo"],
      additionalProperties: false,
    },
  ),
  tool(
    "code",
    "list_file_symbols",
    "List the declarations in a file (outline) with 1-based inclusive lines, file-local ids and parent ids, and the commit read as revision. Continue with next and the same repo, path and limit; a page after the index changed is stale and the listing restarts. Partial reasons without next do not establish that the file has no further symbols.",
    {
      type: "object",
      properties: {
        repo: {
          description:
            "Repository name: canonical (github.com/owner/name) or a current name (owner/name) that is unique.",
          type: "string",
        },
        path: { description: "Repository-relative path with / separators.", type: "string" },
        limit: { description: "Symbols per page, 1–200.", type: "integer", default: 100 },
        next: { description: "Continuation from the previous page.", type: ["string", "null"], default: null },
      },
      required: ["repo", "path"],
      additionalProperties: false,
    },
  ),
  tool(
    "code",
    "read_chunks",
    "Read snippets around up to 50 byte spans of a file of a repository's current index, by path. Spans are half-open UTF-8 byte offsets; each chunk reports its 1-based inclusive lines and bytes, and the commit read as revision. Reasons or truncated indicate incomplete output.",
    {
      type: "object",
      properties: {
        repo: {
          description:
            "Repository name: canonical (github.com/owner/name) or a current name (owner/name) that is unique.",
          type: "string",
        },
        path: { description: "Repository-relative path with / separators.", type: "string" },
        spans: {
          description: "At most 50 half-open UTF-8 byte ranges, each [start,end].",
          type: ["array", "null"],
          items: { type: ["array", "null"], items: { type: "integer" } },
          default: null,
        },
        contextLines: { description: "Context lines around each span, 0–20.", type: "integer", default: 2 },
      },
      required: ["repo", "path"],
      additionalProperties: false,
    },
  ),
  tool(
    "search",
    "lookup_symbols",
    "Find symbol declarations by name across repositories. Returns declarations grouped by repository revision and file, with kind, 1-based lines and a snippet. More means narrow the query; this tool has no continuation.",
    {
      type: "object",
      properties: {
        name: { description: "Symbol name, substring or regex, per match.", type: "string" },
        match: {
          description: "How name matches declared names.",
          type: "string",
          enum: ["exact", "contains", "regex"],
          default: "exact",
        },
        kind: {
          description: "Declaration kind to return.",
          type: ["string", "null"],
          enum: [
            "function",
            "method",
            "class",
            "interface",
            "struct",
            "enum",
            "variable",
            "constant",
            "type",
            "module",
            "trait",
            "macro",
            "resource",
            "constructor",
            "property",
            null,
          ],
          default: null,
        },
        caseSensitive: { description: "Whether name matching is case-sensitive.", type: "boolean", default: true },
        repos: {
          description: "Repository names or globs to restrict to.",
          type: ["array", "null"],
          items: { type: ["string", "null"] },
          default: null,
        },
        limit: { description: "Declarations to return, 1–50.", type: "integer", default: 20 },
      },
      required: ["name"],
      additionalProperties: false,
    },
  ),
  tool(
    "search",
    "complete_code",
    "Suggest filename, path or symbol prefixes. Repos are repository names or globs. Limit 1–50.",
    {
      type: "object",
      properties: {
        field: { type: "string", enum: ["filename", "path", "symbol"] },
        prefix: { type: "string" },
        caseSensitive: { type: "boolean", default: true },
        repos: { type: ["array", "null"], items: { type: ["string", "null"] }, default: null },
        limit: { type: "integer", default: 20 },
      },
      required: ["field", "prefix"],
      additionalProperties: false,
    },
  ),
  tool(
    "diagnostics",
    "connection_info",
    "Inspect this credential's fixed tenant, actor, connection, permissions and repository selection.",
    { type: "object", properties: {}, additionalProperties: false },
  ),
];

const names = new Set(catalog.map((entry) => entry.definition.name));

/** The tools of the groups plus the named tools, in catalog order. Unknown names and groups fail. */
export function select(groups: Iterable<ToolGroup> | undefined, tools: Iterable<string>): readonly CatalogEntry[] {
  const chosen = new Set<string>(groups ?? defaultGroups);
  const named = new Set<string>(typeof tools === "string" ? [tools] : tools);
  if (typeof tools === "string" || [...named].some((name) => !names.has(name)))
    throw new TypeError("Unknown Corfedo tool name.");
  const known = new Set<string>(Object.values(ToolGroup));
  if ([...chosen].some((group) => !known.has(group))) throw new TypeError("Unknown Corfedo tool group.");
  return catalog.filter((entry) => chosen.has(entry.group) || named.has(entry.definition.name));
}
