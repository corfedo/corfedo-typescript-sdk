import type { CorfedoClient } from "@corfedo/client";
import { CorfedoToolError, createCorfedoTools, instructions, ToolGroup } from "@corfedo/client/tools";
import { describe, expect, it } from "vitest";
import {
  CORRELATION,
  connection,
  failure,
  fixedClient,
  PATH,
  REPOSITORY,
  REVISION,
  rejection,
  response,
  Script,
} from "../client/fixtures.js";

const PREFIX = "/api/v1/";
const decoder = new TextDecoder();

/** A scripted API answering each route with queued responses. */
function peer(responses: Record<string, Response[]> = {}): Script {
  const script = new Script();
  for (const [route, queue] of Object.entries(responses)) {
    const method = route === "repositories" || route === "connection" ? "GET" : "POST";
    script.route(method, "acme.corfedo.example", PREFIX + route, () => {
      const next = queue.shift();
      if (next === undefined) throw new Error(`No response queued for ${route}.`);
      return next;
    });
  }
  return script;
}

function tools(script: Script, name: string, maximumResultBytes?: number) {
  const client = fixedClient(script) as unknown as CorfedoClient;
  return createCorfedoTools(client, { groups: [], tools: [name], maximumResultBytes });
}

function body(script: Script, index = 0): unknown {
  return JSON.parse(decoder.decode(script.requests[index]?.body));
}

async function run(name: string, input: unknown, route: string, ...responses: Response[]) {
  const script = peer({ [route]: responses });
  const text = await tools(script, name).execute(name, input);
  return { text, result: JSON.parse(text), script };
}

async function fails(name: string, input: unknown, route = "none", ...responses: Response[]) {
  const script = peer({ [route]: responses });
  const error = await rejection(tools(script, name).execute(name, input));
  expect(error).toBeInstanceOf(CorfedoToolError);
  return { error: error as CorfedoToolError, script };
}

function fileHit(
  path: string,
  content?: string,
  highlights: [number, number][] = [],
  extra: Record<string, unknown> = {},
) {
  const hit: Record<string, unknown> = {
    kind: "file",
    repository: REPOSITORY,
    repositoryId: "5",
    path,
    revision: REVISION,
  };
  if (content !== undefined)
    hit.contentMatch = {
      ranges: [{ start: "0", end: "1" }],
      chunks: [
        {
          bytes: { start: "0", end: String(new TextEncoder().encode(content).length) },
          lines: { start: 10, end: 10 + content.split("\n").length - 1 },
          content,
          highlights: highlights.map(([start, end]) => ({ start: String(start), end: String(end) })),
        },
      ],
    };
  return { ...hit, ...extra };
}

describe("selection", () => {
  const client = fixedClient(new Script()) as unknown as CorfedoClient;

  it("selects the default groups, named tools and opt-in diagnostics", () => {
    const defaults = createCorfedoTools(client).definitions.map((d) => d.name);
    expect(defaults).toHaveLength(9);
    expect(defaults).not.toContain("connection_info");
    expect(createCorfedoTools(client, { groups: Object.values(ToolGroup) }).definitions).toHaveLength(10);
    expect(createCorfedoTools(client, { groups: [], tools: ["read_file"] }).definitions.map((d) => d.name)).toEqual([
      "read_file",
    ]);
    expect(createCorfedoTools(client, { tools: ["connection_info"] }).definitions.map((d) => d.name)).toContain(
      "connection_info",
    );
  });

  it("rejects unknown names, groups and result bounds", () => {
    expect(() => createCorfedoTools(client, { tools: ["unknown"] })).toThrow(TypeError);
    expect(() => createCorfedoTools(client, { tools: "read_file" })).toThrow(TypeError);
    expect(() => createCorfedoTools(client, { groups: ["other" as ToolGroup] })).toThrow(TypeError);
    expect(() => createCorfedoTools(client, { maximumResultBytes: 1023 })).toThrow(RangeError);
    expect(() => createCorfedoTools(client, { maximumResultBytes: 2 * 1024 * 1024 + 1 })).toThrow(RangeError);
  });

  it("returns closed schemas as fresh copies", () => {
    for (const definition of createCorfedoTools(client, { groups: Object.values(ToolGroup) }).definitions) {
      expect(definition.inputSchema.additionalProperties).toBe(false);
      (definition.inputSchema as Record<string, unknown>).mutated = true;
      expect(definition.inputSchema).not.toHaveProperty("mutated");
    }
  });

  it("leaves the masked-credential sentence to the consumer's prompt", () => {
    expect(instructions).toContain("credential the index hides");
    for (const definition of createCorfedoTools(client, { groups: Object.values(ToolGroup) }).definitions)
      expect(definition.description).not.toContain("credential the index hides");
  });

  it("rejects unselected tools", async () => {
    await expect(tools(new Script(), "read_file").execute("search_code", { query: "x" })).rejects.toThrow(TypeError);
  });
});

describe("search results", () => {
  it("groups by repository revision and path with match lines", async () => {
    const page = {
      status: "complete",
      continuation: "c2",
      unsearchedTexts: ["the", "of a"],
      results: [
        fileHit("src/a.cs", "é\nfoo bar\nbaz", [
          [3, 6],
          [7, 14],
          [3, 6],
        ]),
        fileHit("src/x.cs", "one", [[0, 3]], {
          repository: "github.com/corfedo/other",
          repositoryId: "9007199254740993",
        }),
        fileHit("src/b.cs"),
        fileHit("src/a.cs", "again\n", [[0, 6]]),
      ],
    };
    const query = '"foo bar" OR /ba[rz]/';
    const { text, result, script } = await run("search_code", { query, limit: 5 }, "search", response(page));
    expect(body(script)).toEqual({ query, options: { pageSize: 5 } });
    expect(text.startsWith('{"repos":[')).toBe(true);
    expect(result).toEqual({
      repos: [
        {
          repo: REPOSITORY,
          revision: REVISION,
          files: [
            {
              path: "src/a.cs",
              lines: [
                [11, 11],
                [11, 12],
                [10, 10],
              ],
              snippet: "é\nfoo bar\nbaz",
            },
            { path: "src/b.cs" },
          ],
        },
        {
          repo: "github.com/corfedo/other",
          revision: REVISION,
          files: [{ path: "src/x.cs", lines: [[10, 10]], snippet: "one" }],
        },
      ],
      notSearched: ["the", "of a"],
      next: "c2",
      status: "complete",
    });
    expect(Object.keys(result).slice(-3)).toEqual(["notSearched", "next", "status"]);
  });

  it("names coverage, keeps ignored, projection-excluded and excluded scope and drops unread symbols", async () => {
    const page = {
      status: "partial",
      resultType: "symbol",
      results: [
        {
          kind: "symbol",
          repository: REPOSITORY,
          repositoryId: "5",
          revision: REVISION,
          status: "found",
          path: "src/s.cs",
          snippet: "Task Run()",
          symbol: {
            id: 7,
            name: "Run",
            kind: "method",
            bytes: { start: "0", end: "9" },
            lines: { start: 3, end: 5 },
            parentId: 0,
          },
        },
        { kind: "symbol", repository: REPOSITORY, repositoryId: "5", revision: REVISION, status: "unavailable" },
      ],
      repositories: [
        {
          repositoryId: "9007199254740993",
          repository: "github.com/acme/large",
          state: "partial",
          partialReasons: ["deadline", "deadline"],
        },
        {
          repositoryId: "7",
          repository: "gitlab.example.com/team/service",
          state: "unavailable",
          failure: "engineFailure",
        },
        { repositoryId: "8", repository: "github.com/acme/done", state: "complete", partialReasons: ["workLimit"] },
      ],
      scope: {
        includedCount: 3,
        excludedCount: 0,
        ignored: [
          { kind: "context", name: "ctx" },
          { kind: "repository", selector: { kind: "glob", pattern: "a/*" }, excluded: true },
          { kind: "organization", namespace: "acmee" },
          { kind: "organization", namespace: "globx", excluded: true },
        ],
        exclusions: [
          { qualifier: "depends_on", value: "serde", reason: "notAnalysed", repositories: 2 },
          { qualifier: "affected_by", value: "CVE-1", negated: true, reason: "noAccess", repositories: 1 },
        ],
      },
      execution: { workUnits: "3", partialReasons: ["cancelled"] },
    };
    const { result } = await run("search_code", { query: "sym:Run type:symbol" }, "search", response(page));
    expect(result.repos).toEqual([
      {
        repo: REPOSITORY,
        revision: REVISION,
        files: [
          {
            path: "src/s.cs",
            symbols: [{ name: "Run", kind: "method", lines: [3, 5], parent: 0, snippet: "Task Run()" }],
          },
        ],
      },
    ]);
    expect(result.incomplete).toEqual([
      { repo: "github.com/acme/large", state: "partial", reasons: ["deadline"] },
      { repo: "gitlab.example.com/team/service", state: "unavailable", failure: "engineFailure" },
    ]);
    expect(result.reasons).toEqual(["cancelled", "deadline", "workLimit"]);
    expect(result.ignored).toEqual([
      { kind: "context", value: "ctx" },
      { kind: "repo", value: "a/*", excluded: true },
      { kind: "org", value: "acmee" },
      { kind: "org", value: "globx", excluded: true },
    ]);
    expect(result.exclusions).toEqual([
      { qualifier: "depends_on", value: "serde", reason: "notAnalysed", repos: 2 },
      { qualifier: "affected_by", value: "CVE-1", negated: true, reason: "noAccess", repos: 1 },
    ]);
  });

  // Results of an unknown kind are left out; ignored entries of an unknown kind keep their JSON.
  it("keeps the text of labels and kinds this version does not know", async () => {
    const page = {
      status: "degraded",
      results: [{ kind: "commit", sha: "abc" }],
      repositories: [{ repositoryId: "2", repository: "github.com/corfedo/other", state: "paused", failure: "quota" }],
      scope: { includedCount: 1, excludedCount: 0, ignored: [{ kind: "team", name: "payments", excluded: true }] },
    };
    const { result } = await run("search_code", { query: "x" }, "search", response(page));
    expect(result.status).toBe("degraded");
    expect(result).not.toHaveProperty("repos");
    expect(result.incomplete).toEqual([{ repo: "github.com/corfedo/other", state: "paused", failure: "quota" }]);
    expect(result.ignored).toEqual([
      { kind: "team", value: '{"kind":"team","name":"payments","excluded":true}', excluded: true },
    ]);
  });

  it("rejects highlights outside their chunk", async () => {
    const page = { status: "complete", results: [fileHit("a", "ab", [[1, 3]])] };
    const { error } = await fails("search_code", { query: "x" }, "search", response(page));
    expect(error.code).toBe("ProtocolIncompatible");
    expect(error.requiresConsumer).toBe(true);
  });
});

function fileResult(content: number[], size: number, start: number, end: number): Response {
  return response({
    status: "found",
    repository: REPOSITORY,
    path: PATH,
    revision: REVISION,
    content: Buffer.from(content).toString("base64"),
    fileSizeBytes: String(size),
    bytes: { start: "0", end: String(content.length) },
    lines: { start, end },
    lineCount: 9,
  });
}

const A = 0x41;
const B = 0x42;
const LF = 0x0a;

describe("read_file", () => {
  it.each<[string, number[], number, number, Record<string, unknown>]>([
    ["complete text", [A, LF, B], 100, 4, { lines: [3, 4], encoding: "utf-8", text: "A\nB" }],
    ["a four-byte code point", [0xf0, 0x9f, 0x98, 0x80], 100, 3, { lines: [3, 3], text: "😀" }],
    [
      "a cut code point after a line break",
      [A, LF, 0xe2, 0x82],
      100,
      4,
      { lines: [3, 3], text: "A\n", truncated: true, nextLine: 4 },
    ],
    [
      "a cut code point on the last line",
      [A, 0xe2, 0x82],
      100,
      3,
      { lines: [3, 3], text: "A", truncated: true, lastLinePartial: true, nextLine: 4 },
    ],
    [
      "only a cut code point",
      [0xe2, 0x82],
      100,
      3,
      { lines: [3, 2], text: "", truncated: true, lastLinePartial: true, nextLine: 4 },
    ],
    ["a cut code point at the file end", [A, 0xe2, 0x82], 3, 3, { lines: [3, 3], encoding: "unsupported" }],
    ["NUL", [0, A], 100, 3, { encoding: "unsupported" }],
    ["NUL before a cut code point", [0, 0xe2], 100, 3, { encoding: "unsupported" }],
    ["an overlong sequence", [A, 0xe0, 0x80], 100, 3, { encoding: "unsupported" }],
    ["a surrogate", [0xed, 0xa0, 0x80], 100, 3, { encoding: "unsupported" }],
    ["a code point above U+10FFFF", [0xf4, 0x90, 0x80, 0x80], 100, 3, { encoding: "unsupported" }],
    ["a stray continuation byte", [0x80], 100, 3, { encoding: "unsupported" }],
  ])("%s", async (_, content, size, end, expected) => {
    const { result, script } = await run(
      "read_file",
      { repo: REPOSITORY, path: PATH },
      "code/file",
      fileResult(content, size, 3, end),
    );
    expect(body(script)).toEqual({ repository: REPOSITORY, path: PATH, lines: { start: 1 }, maximumBytes: 32768 });
    expect(result).toMatchObject(expected);
    if (expected.encoding === "unsupported") expect(result).not.toHaveProperty("text");
  });

  it("reports stale reads without content", async () => {
    const { result } = await run(
      "read_file",
      { repo: REPOSITORY, path: PATH, startLine: 2, endLine: 1 },
      "code/file",
      response({ status: "stale", repository: REPOSITORY, path: PATH, currentRevision: REVISION }),
    );
    expect(result).toEqual({ repo: REPOSITORY, path: PATH, currentRevision: REVISION, status: "stale" });
  });
});

describe("code results", () => {
  it("lists tree names relative to dir and keeps dir on stale pages", async () => {
    const page = {
      status: "found",
      repository: REPOSITORY,
      revision: REVISION,
      continuation: "out",
      entries: [
        { path: "src/lib", directory: true },
        { path: "src/a.cs", directory: false, sizeBytes: "9007199254740993" },
      ],
    };
    const { text, script } = await run(
      "list_tree",
      { repo: REPOSITORY, dir: "src", next: "in" },
      "code/tree",
      response(page),
    );
    expect((body(script) as Record<string, unknown>).continuation).toBe("in");
    expect(text).toBe(
      `{"revision":"${REVISION}","dir":"src","dirs":["lib"],"files":[{"name":"a.cs","size":9007199254740993}],"next":"out","status":"found"}`,
    );
    const stale = await run(
      "list_tree",
      { repo: REPOSITORY },
      "code/tree",
      response({ status: "stale", repository: REPOSITORY, currentRevision: REVISION }),
    );
    expect(stale.result).toEqual({ currentRevision: REVISION, dir: "", status: "stale" });
  });

  it("reads chunks for byte spans", async () => {
    const chunk = {
      bytes: { start: "4", end: "9" },
      lines: { start: 2, end: 2 },
      content: "line2",
      highlights: [],
    };
    const { result, script } = await run(
      "read_chunks",
      { repo: REPOSITORY, path: PATH, spans: [[4, 9]], contextLines: 0 },
      "code/chunks",
      response({ status: "found", repository: REPOSITORY, path: PATH, revision: REVISION, chunks: [chunk] }),
    );
    expect(body(script)).toMatchObject({ spans: [{ start: "4", end: "9" }], contextLines: 0 });
    expect(result).toEqual({
      revision: REVISION,
      chunks: [{ lines: [2, 2], bytes: [4, 9], text: "line2" }],
      status: "found",
    });
  });
});

describe("repository continuations", () => {
  it("pass the cursor through", async () => {
    const page = { repositories: [{ repositoryId: "9007199254740993", name: REPOSITORY }], nextCursor: "next/page+1=" };
    const { result, script } = await run("list_repositories", { next: "page/one+=" }, "repositories", response(page));
    expect(script.requests[0]?.url.search).toBe("?limit=25&cursor=page%2Fone%2B%3D");
    expect(result).toEqual({ repos: [{ name: REPOSITORY }], next: "next/page+1=" });
  });
});

const typed = "Supply all required arguments with the declared types and bounds.";
const declared = "Use only declared arguments with the documented types.";

describe("arguments", () => {
  it.each<[string, unknown, string]>([
    ["search_code", { query: "x", limit: 51 }, "limit must be between 1 and 50."],
    ["search_code", { query: "   " }, "query must be nonempty text."],
    ["search_code", { query: null }, typed],
    ["search_code", { query: "x", tenant: "t" }, declared],
    ["search_code", {}, declared],
    ["search_code", null, declared],
    ["search_code", ["x"], declared],
    ["search_code", { query: "x", limit: "5" }, typed],
    ["search_code", { query: "x", limit: true }, typed],
    ["search_code", { query: "x", limit: 2.5 }, typed],
    ["search_code", { query: "x", limit: 2 ** 53 }, typed],
    ["search_code", { query: "x", limit: 2 ** 31 }, typed],
    ["lookup_symbols", { name: "x", match: "fuzzy" }, typed],
    ["lookup_symbols", { name: null }, typed],
    ["read_file", { repo: "r", path: "p", startLine: -1 }, typed],
    [
      "read_file",
      { repo: "r", path: "p", startLine: 8, endLine: 6 },
      "startLine must be at least 1 and endLine at least startLine - 1.",
    ],
    [
      "read_file",
      { repo: "r", path: "p", startLine: 0 },
      "startLine must be at least 1 and endLine at least startLine - 1.",
    ],
    ["read_chunks", { repo: "r", path: "p", spans: [[3, 2]] }, "spans must contain at most 50 [start,end] ranges."],
    ["read_chunks", { repo: "r", path: "p", spans: [[1, 2, 3]] }, "spans must contain at most 50 [start,end] ranges."],
    ["read_chunks", { repo: "r", path: "p", spans: [null] }, "spans must contain at most 50 [start,end] ranges."],
    ["read_chunks", { repo: "r", path: "p", spans: [[0, 2 ** 53]] }, typed],
    ["read_chunks", { repo: "r", path: "p", contextLines: 21 }, "contextLines must be 0–20."],
    ["lookup_symbols", { name: "x", repos: [" "] }, "repos must contain nonempty names or globs."],
    ["lookup_symbols", { name: "x", repos: [null] }, "repos must contain nonempty names or globs."],
  ])("%s %j", async (tool, input, message) => {
    const { error, script } = await fails(tool, input);
    expect(error.message).toBe(`InvalidArguments: ${message}`);
    expect(error.code).toBe("InvalidArguments");
    expect(script.requests).toEqual([]);
  });

  it("treats null for nullable arguments as their default", async () => {
    const { script } = await run(
      "lookup_symbols",
      { name: "Run", match: "contains", kind: null, repos: null, caseSensitive: false },
      "symbols/lookup",
      response({ status: "complete" }),
    );
    expect(body(script)).toEqual({
      name: "Run",
      match: "contains",
      caseSensitive: false,
      options: { pageSize: 20 },
    });
  });

  it("ignores inherited members", async () => {
    const input = Object.create({ tenant: "t" }) as Record<string, unknown>;
    input.query = "x";
    const { script } = await run("search_code", input, "search", response({ status: "complete" }));
    expect(script.requests).toHaveLength(1);
  });

  it("uses glob and name selectors for repository scopes", async () => {
    const { script } = await run(
      "lookup_symbols",
      { name: "Run", repos: ["sample*", "a/b", "c?"] },
      "symbols/lookup",
      response({ status: "complete" }),
    );
    expect((body(script) as { scope: unknown }).scope).toMatchObject({
      repositories: [
        { kind: "glob", pattern: "sample*" },
        { kind: "name", name: "a/b" },
        { kind: "glob", pattern: "c?" },
      ],
    });
  });
});

describe("lookup_scope", () => {
  it("lists owners with their repository count", async () => {
    const { result, script } = await run(
      "lookup_scope",
      { prefix: "ac", target: "owners" },
      "scope/lookup",
      response({ matches: [{ kind: "owner", name: "acme", repositoryCount: 12 }] }),
    );
    expect(body(script)).toEqual({ prefix: "ac", target: "owners", limit: 20 });
    expect(result).toEqual({ owners: [{ name: "acme", repositoryCount: 12 }] });
  });
});

describe("failures", () => {
  it("carry candidates and the correlation ID without server text", async () => {
    const { error } = await fails(
      "read_file",
      { repo: "a/x", path: "x" },
      "code/file",
      failure("ambiguous_repository", 400, { candidates: ["github.com/a/x", "gitlab.com/a/x"] }),
    );
    expect(error.message).toBe(
      "ambiguous_repository: Several repositories have this name; use one of the canonical names. " +
        `Candidates: github.com/a/x, gitlab.com/a/x. Correlation: ${CORRELATION}.`,
    );
    expect(error.candidates).toEqual(["github.com/a/x", "gitlab.com/a/x"]);
    expect(error.cause).toBeUndefined();
  });

  it.each([
    [
      ["github.com/b/x"],
      "use one of the candidate names if it is the intended repository, or a name from list_repositories or a search result. Candidates: github.com/b/x.",
    ],
    [[], "use a name from list_repositories or a search result."],
  ])("point an unknown repository name to candidates %j when there are any", async (candidates, tail) => {
    const { error } = await fails(
      "read_file",
      { repo: "a/x", path: "x" },
      "code/file",
      failure("repository_not_found", 404, { candidates }),
    );
    expect(error.message).toBe(
      `repository_not_found: No repository with this name is available; ${tail} Correlation: ${CORRELATION}.`,
    );
    expect(error.candidates).toEqual(candidates);
  });

  it("carry the retry delay", async () => {
    const limited = failure("resource_exhausted", 429);
    limited.headers.set("retry-after", "9");
    const { error } = await fails("search_code", { query: "x" }, "search", limited);
    expect(error.message).toBe(
      `resource_exhausted: Retry only after the indicated delay. Correlation: ${CORRELATION}. Retry after 9 seconds.`,
    );
    expect(error.retryAfter).toBe(9);
    expect(error.message).not.toContain("secret");
  });

  it.each<[string, number, boolean]>([
    ["resource_exhausted", 429, false],
    ["permission_denied", 403, false],
    ["unavailable", 503, false],
    ["unauthenticated", 401, true],
    ["teapot", 418, true],
  ])("mark %s (%i) as requiring the consumer: %s", async (code, status, expected) => {
    const { error } = await fails("search_code", { query: "x" }, "search", failure(code, status));
    expect(error.requiresConsumer).toBe(expected);
  });

  it("use the failure name without a server code", async () => {
    const { error } = await fails("search_code", { query: "x" }, "search", response({}, 302));
    expect(error.message).toBe(
      "ProtocolIncompatible: The read did not complete. The consumer may retry or investigate using the correlation ID.",
    );
  });

  it("reject oversize results without a continuation", async () => {
    const page = (length: number) =>
      response({ status: "complete", continuation: "skipping", results: [fileHit("x", "a".repeat(length))] });
    const error = await rejection(
      tools(peer({ search: [page(2048)] }), "search_code", 1024).execute("search_code", { query: "x" }),
    );
    expect(error).toBeInstanceOf(CorfedoToolError);
    expect((error as CorfedoToolError).code).toBe("OutputTooLarge");
    expect((error as CorfedoToolError).message).not.toContain("skipping");
    const small = await tools(peer({ search: [page(10)] }), "search_code", 1024).execute("search_code", { query: "x" });
    expect(Buffer.byteLength(small)).toBeLessThan(1024);
  });

  it("measure the size limit in UTF-8 bytes", async () => {
    // 400 three-byte characters: 1,200 bytes, fewer than 1,024 UTF-16 code units in the result.
    const page = response({ status: "complete", results: [fileHit("x", "€".repeat(400))] });
    const error = await rejection(
      tools(peer({ search: [page] }), "search_code", 1024).execute("search_code", { query: "x" }),
    );
    expect((error as CorfedoToolError).code).toBe("OutputTooLarge");
  });
});

describe("connection_info", () => {
  it("reports the fixed connection", async () => {
    const { result } = await run(
      "connection_info",
      {},
      "connection",
      response(connection({ expiresAt: new Date(Date.UTC(2030, 0, 2, 3, 4, 5, 120)) })),
    );
    expect(result.expires).toBe("2030-01-02T03:04:05.12+00:00");
    expect(result.repos).toEqual({ mode: "all" });
    expect(result.status).toBe("complete");
    const whole = await run(
      "connection_info",
      {},
      "connection",
      response(connection({ expiresAt: new Date(Date.UTC(2030, 0, 2, 3, 4, 0)) })),
    );
    expect(whole.result.expires).toBe("2030-01-02T03:04:00+00:00");
  });
});

describe("cancellation", () => {
  it("rejects with the signal's reason", async () => {
    const script = new Script();
    let started!: () => void;
    const reached = new Promise<void>((resolve) => {
      started = resolve;
    });
    script.route("POST", "acme.corfedo.example", `${PREFIX}search`, () => {
      started();
      return new Promise<Response>(() => {});
    });
    const controller = new AbortController();
    const pending = tools(script, "search_code").execute("search_code", { query: "x" }, { signal: controller.signal });
    await reached;
    const reason = new Error("stopped");
    controller.abort(reason);
    expect(await rejection(pending)).toBe(reason);
  });
});
