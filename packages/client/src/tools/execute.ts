// Dispatch of bound tool arguments to public client operations.
import type { CorfedoClient } from "../client.js";
import type {
  CodeCompletionField,
  CodeDeclarationKind,
  ScopeNameTarget,
  SymbolNameMatch,
} from "../generated/models.js";
import { type Arguments, limit, require, scope, text } from "./arguments.js";
import * as mapping from "./mapping.js";

type Executor = (client: CorfedoClient, a: Arguments, signal: AbortSignal | undefined) => Promise<mapping.JsonObject>;

const string = (value: unknown) => value as string;
const nullable = <T>(value: unknown) => value as T | null;

export const executors: Readonly<Record<string, Executor>> = {
  async list_repositories(client, a, signal) {
    const size = limit(a.limit, 100);
    const next = nullable<string>(a.next);
    const request = next === null ? { limit: size } : { limit: size, cursor: next };
    return mapping.repositories(await client.repositories.list(request, { signal }));
  },

  async lookup_scope(client, a, signal) {
    const request = { prefix: string(a.prefix), target: a.target as ScopeNameTarget, limit: limit(a.limit, 50) };
    return mapping.scope(await client.scope.lookup(request, { signal }));
  },

  async search_code(client, a, signal) {
    const request = {
      query: text(a.query, "query"),
      options: { pageSize: limit(a.limit, 50) },
      continuation: nullable<string>(a.next),
    };
    return mapping.search(await client.search.search(request, { signal }));
  },

  async read_file(client, a, signal) {
    const start = nullable<number>(a.startLine) ?? 1;
    const end = nullable<number>(a.endLine);
    require(start >= 1 &&
      (end === null || end + 1 >= start), "startLine must be at least 1 and endLine at least startLine - 1.");
    const request = {
      repository: text(a.repo, "repo"),
      path: text(a.path, "path"),
      lines: { start, end },
      maximumBytes: limit(a.maxBytes, 262144),
    };
    return mapping.readFile(await client.code.readFile(request, { signal }));
  },

  async list_tree(client, a, signal) {
    const directory = string(a.dir);
    const request = {
      repository: text(a.repo, "repo"),
      directory,
      pageSize: limit(a.limit, 200),
      continuation: nullable<string>(a.next),
    };
    return mapping.tree(await client.code.listTree(request, { signal }), directory);
  },

  async list_file_symbols(client, a, signal) {
    const request = {
      repository: text(a.repo, "repo"),
      path: text(a.path, "path"),
      pageSize: limit(a.limit, 200),
      continuation: nullable<string>(a.next),
    };
    return mapping.symbols(await client.code.listSymbols(request, { signal }));
  },

  async read_chunks(client, a, signal) {
    const context = a.contextLines as number;
    const spans = nullable<readonly (readonly number[] | null)[]>(a.spans);
    require(context >= 0 && context <= 20, "contextLines must be 0–20.");
    require(spans === null ||
      (spans.length <= 50 &&
        spans.every(
          (s) => s !== null && s.length === 2 && (s[1] as number) >= (s[0] as number),
        )), "spans must contain at most 50 [start,end] ranges.");
    const request = {
      repository: text(a.repo, "repo"),
      path: text(a.path, "path"),
      contextLines: context,
      spans: (spans ?? []).map((s) => ({ start: BigInt(s?.[0] as number), end: BigInt(s?.[1] as number) })),
    };
    return mapping.chunks(await client.code.readChunks(request, { signal }));
  },

  async lookup_symbols(client, a, signal) {
    const request = {
      name: string(a.name),
      match: a.match as SymbolNameMatch,
      kind: nullable<CodeDeclarationKind>(a.kind),
      caseSensitive: a.caseSensitive as boolean,
      scope: scope(a.repos),
      options: { pageSize: limit(a.limit, 50) },
    };
    return mapping.lookup(await client.symbols.lookup(request, { signal }));
  },

  async complete_code(client, a, signal) {
    const request = {
      field: a.field as CodeCompletionField,
      prefix: string(a.prefix),
      caseSensitive: a.caseSensitive as boolean,
      scope: scope(a.repos),
      limit: limit(a.limit, 50),
    };
    return mapping.completions(await client.completions.get(request, { signal }));
  },

  async connection_info(client, _a, signal) {
    return mapping.connection(await client.connection.get({ signal }));
  },
};
