import { CorfedoError, CorfedoFailure, CorfedoWire, isUnknownVariant } from "@corfedo/client";
import { describe, expect, it } from "vitest";

const revision = "0123456789abcdef0123456789abcdef01234567";
const failure = (action: () => unknown) => {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(CorfedoError);
    return (error as CorfedoError).failure;
  }
  throw new Error("Expected a failure.");
};

describe("64-bit decimal strings", () => {
  const page = (id: string, next: unknown) =>
    JSON.stringify({ repositories: [{ repositoryId: id, name: "github.com/a/b" }], nextCursor: next });

  it("read canonical values as bigint up to the type maximum", () => {
    const parsed = CorfedoWire.parse("RepositoryPage", page("9223372036854775807", "opaque"));
    expect(parsed.repositories[0]?.repositoryId).toBe(9_223_372_036_854_775_807n);
    expect(parsed.nextCursor).toBe("opaque");
    const execution = CorfedoWire.parse("CodeSearchExecution", '{"workUnits":"18446744073709551615"}');
    expect(execution.workUnits).toBe(18_446_744_073_709_551_615n);
  });

  it.each([
    ["leading zero", page("01", null)],
    ["zero identity", page("0", null)],
    ["above Int64", page("9223372036854775808", null)],
    ["JSON number", page(1 as unknown as string, null)],
    ["sign", page("+1", null)],
  ])("reject %s", (_, json) => {
    expect(failure(() => CorfedoWire.parse("RepositoryPage", json))).toBe(CorfedoFailure.ProtocolIncompatible);
  });

  it("rejects UInt64 overflow", () => {
    expect(failure(() => CorfedoWire.parse("CodeSearchExecution", '{"workUnits":"18446744073709551616"}'))).toBe(
      CorfedoFailure.ProtocolIncompatible,
    );
  });

  it("write decimal strings", () => {
    const json = CorfedoWire.serialize("ReadCodeChunks", {
      repository: "r",
      path: "p",
      spans: [{ start: 0n, end: 18_446_744_073_709_551_615n }],
    });
    expect(JSON.parse(json).spans).toEqual([{ start: "0", end: "18446744073709551615" }]);
  });
});

describe("integers", () => {
  const file = (lines: unknown) =>
    JSON.stringify({ status: "found", repository: "r", path: "p", lines, lineCount: 4_294_967_295 });

  it("accept the full uint32 range", () => {
    const parsed = CorfedoWire.parse("CodeFileResult", file({ start: 4_294_967_295, end: 4_294_967_295 }));
    expect(parsed.lines).toEqual({ start: 4_294_967_295, end: 4_294_967_295 });
    expect(parsed.lineCount).toBe(4_294_967_295);
  });

  it.each([
    [{ start: 4_294_967_296, end: 1 }],
    [{ start: -1, end: 1 }],
    [{ start: 1.5, end: 1 }],
    [{ start: "1", end: 1 }],
  ])("reject %j", (lines) => {
    expect(failure(() => CorfedoWire.parse("CodeFileResult", file(lines)))).toBe(CorfedoFailure.ProtocolIncompatible);
  });
});

describe("requests", () => {
  it("reject unknown members", () => {
    expect(failure(() => CorfedoWire.parse("SearchCode", '{"query":"x","tenant":"t"}'))).toBe(
      CorfedoFailure.InvalidRequest,
    );
    expect(failure(() => CorfedoWire.parse("SearchCode", '{"query":"x","options":{"limit":1}}'))).toBe(
      CorfedoFailure.InvalidRequest,
    );
    expect(
      failure(() => CorfedoWire.serialize("SearchCode", { query: "x", tenant: "t" } as unknown as { query: string })),
    ).toBe(CorfedoFailure.InvalidRequest);
  });

  it("write defaults and omit nulls in schema order", () => {
    expect(CorfedoWire.serialize("SearchCode", { query: '"x" OR /y+/', continuation: null })).toBe(
      '{"query":"\\"x\\" OR /y+/","options":{}}',
    );
    expect(CorfedoWire.serialize("LookupScopeNames", {})).toBe('{"prefix":"","target":"repositories","limit":20}');
    expect(CorfedoWire.serialize("CompleteCode", { field: "symbol", prefix: "Run" })).toBe(
      '{"field":"symbol","prefix":"Run","caseSensitive":true}',
    );
  });

  it("apply semantic checks", () => {
    expect(failure(() => CorfedoWire.parse("SearchCode", '{"query":" "}'))).toBe(CorfedoFailure.InvalidRequest);
    expect(failure(() => CorfedoWire.serialize("ReadCodeFile", { repository: "r", path: "p", revision: "abc" }))).toBe(
      CorfedoFailure.InvalidRequest,
    );
    expect(
      failure(() => CorfedoWire.serialize("ReadCodeFile", { repository: "r", path: "p", lines: { start: 5, end: 3 } })),
    ).toBe(CorfedoFailure.InvalidRequest);
    expect(
      CorfedoWire.parse("ReadCodeFile", '{"repository":"r","path":"p","lines":{"start":5,"end":4}}').lines,
    ).toEqual({
      start: 5,
      end: 4,
    });
    expect(
      failure(() =>
        CorfedoWire.serialize("SearchCode", { query: "x", scope: { repositories: [{ kind: "regex", pattern: "." }] } }),
      ),
    ).toBe(CorfedoFailure.InvalidRequest);
  });

  it("reject oversized request files", () => {
    expect(failure(() => CorfedoWire.parse("SearchCode", `{"query":"${"x".repeat(256 * 1024)}"}`))).toBe(
      CorfedoFailure.RequestTooLarge,
    );
  });
});

describe("responses", () => {
  it("ignore additive members and fill defaults", () => {
    const parsed = CorfedoWire.parse("CodeSearchPage", '{"status":"complete","future":{"a":1}}');
    expect(parsed.results).toEqual([]);
    expect(parsed.resultType).toBe("file");
    expect(parsed.coverage).toEqual({ total: 0, complete: 0, partial: 0, unavailable: 0 });
    expect(parsed.unsearchedTexts).toEqual([]);
    expect(parsed.declarationTotals).toBeNull();
  });

  it("read the texts not searched and declaration totals with UInt64 counts", () => {
    const parsed = CorfedoWire.parse(
      "CodeSearchPage",
      JSON.stringify({
        status: "complete",
        resultType: "symbol",
        unsearchedTexts: ["the", "of a"],
        declarationTotals: {
          declarations: "18446744073709551615",
          repositories: [{ repositoryId: "9223372036854775807", repository: "github.com/a/b", declarations: "3" }],
          languages: [{ language: "Rust", declarations: "0" }],
        },
      }),
    );
    expect(parsed.unsearchedTexts).toEqual(["the", "of a"]);
    expect(parsed.declarationTotals).toEqual({
      declarations: 18_446_744_073_709_551_615n,
      repositories: [{ repositoryId: 9_223_372_036_854_775_807n, repository: "github.com/a/b", declarations: 3n }],
      languages: [{ language: "Rust", declarations: 0n }],
      complete: false,
    });
    const page = (declarations: unknown) => JSON.stringify({ status: "complete", declarationTotals: { declarations } });
    for (const invalid of [3, "01", "18446744073709551616"])
      expect(failure(() => CorfedoWire.parse("CodeSearchPage", page(invalid)))).toBe(
        CorfedoFailure.ProtocolIncompatible,
      );
  });

  it("name ignored owners and count each left-out repository once per reason", () => {
    const scope = CorfedoWire.parse(
      "CodeSearchPage",
      JSON.stringify({
        status: "complete",
        scope: {
          ignored: [{ kind: "organization", namespace: "acmee", excluded: true }],
          exclusionTotals: [
            { qualifier: "affected_by", reason: "notAnalysed", repositories: 1 },
            { qualifier: "affected_by", reason: "uncertain", repositories: 2 },
          ],
        },
      }),
    ).scope;
    expect(scope?.ignored).toEqual([{ kind: "organization", namespace: "acmee", excluded: true }]);
    expect(scope?.exclusionTotals).toEqual([
      { qualifier: "affected_by", reason: "notAnalysed", repositories: 1 },
      { qualifier: "affected_by", reason: "uncertain", repositories: 2 },
    ]);
  });

  // Responses are open sets: a label or kind this version does not know is read, kept and written back.
  it("keeps unknown labels and kinds and writes them back", () => {
    const text =
      '{"status":"degraded","resultType":"commit","results":[{"kind":"commit","sha":"abc","lines":[1,2]}],' +
      '"repositories":[{"repositoryId":"2","repository":"github.com/corfedo/other","state":"paused","failure":"quota"}],' +
      '"scope":{"ignored":[{"kind":"team","name":"payments","excluded":true}]}}';
    const page = CorfedoWire.parse("CodeSearchPage", text);
    expect([page.status, page.resultType]).toEqual(["degraded", "commit"]);
    const result = page.results[0];
    expect(result !== undefined && isUnknownVariant(result) ? [result.kind, result.json.sha] : null).toEqual([
      "commit",
      "abc",
    ]);
    expect([page.repositories[0]?.state, page.repositories[0]?.failure]).toEqual(["paused", "quota"]);
    const ignored = page.scope?.ignored[0];
    expect(ignored !== undefined && isUnknownVariant(ignored) ? ignored.kind : null).toEqual("team");
    const written = JSON.parse(CorfedoWire.serialize("CodeSearchPage", page));
    expect(written.status).toBe("degraded");
    expect(written.results).toEqual([{ kind: "commit", sha: "abc", lines: [1, 2] }]);
    expect(written.scope.ignored).toEqual([{ kind: "team", name: "payments", excluded: true }]);
  });

  // Requests are closed: an unknown enum label or union kind is rejected, also when it came from a response.
  it("rejects unknown labels and kinds in requests", () => {
    const scope = '{"query":"a","scope":{"repositories":[{"kind":"team","name":"x"}]}}';
    expect(failure(() => CorfedoWire.parse("SearchCode", scope))).toBe(CorfedoFailure.InvalidRequest);
    const symbolKind = '{"name":"a","kind":"impl"}';
    expect(failure(() => CorfedoWire.parse("LookupCodeSymbols", symbolKind))).toBe(CorfedoFailure.InvalidRequest);
    const ignored = CorfedoWire.parse(
      "CodeSearchPage",
      '{"status":"complete","scope":{"ignored":[{"kind":"repository","selector":{"kind":"team","name":"x"}}]}}',
    ).scope?.ignored[0];
    const selector =
      ignored !== undefined && !isUnknownVariant(ignored) && ignored.kind === "repository" ? ignored.selector : null;
    expect(selector !== null && isUnknownVariant(selector)).toBe(true);
    const request = { query: "a", scope: { repositories: [selector], excludedRepositories: [] } };
    expect(failure(() => CorfedoWire.serialize("SearchCode", request as never))).toBe(CorfedoFailure.InvalidRequest);
  });

  it.each([
    ["enum value that is not a label", '{"status":1}'],
    ["union value without its kind", '{"status":"complete","results":[{"sha":"abc"}]}'],
    ["null on a non-nullable member", '{"status":"complete","results":null}'],
    ["null on a required member", '{"status":null}'],
    ["missing required member", "{}"],
    ["null array item", '{"status":"complete","repositories":[null]}'],
    ["invalid UTF-8", new Uint8Array([0x7b, 0xff, 0x7d])],
    ["not an object", "[]"],
  ])("reject %s", (_, json) => {
    expect(failure(() => CorfedoWire.parse("CodeSearchPage", json))).toBe(CorfedoFailure.ProtocolIncompatible);
  });

  it("decode bytes and validate their range", () => {
    const file = (content: string, end: number) =>
      JSON.stringify({
        status: "found",
        repository: "r",
        path: "p",
        content,
        bytes: { start: "0", end: `${end}` },
        fileSizeBytes: "9",
      });
    expect(CorfedoWire.parse("CodeFileResult", file("/0E=", 2)).content).toEqual(new Uint8Array([0xff, 0x41]));
    expect(failure(() => CorfedoWire.parse("CodeFileResult", file("/0E=", 3)))).toBe(
      CorfedoFailure.ProtocolIncompatible,
    );
    expect(failure(() => CorfedoWire.parse("CodeFileResult", file("/0E", 2)))).toBe(
      CorfedoFailure.ProtocolIncompatible,
    );
  });

  it("validate chunk highlights against their content", () => {
    const page = (highlightEnd: number) =>
      JSON.stringify({
        status: "complete",
        results: [
          {
            kind: "file",
            repository: "r",
            repositoryId: "5",
            path: "p",
            revision,
            contentMatch: {
              chunks: [
                {
                  bytes: { start: "0", end: "3" },
                  lines: { start: 1, end: 1 },
                  content: "Run",
                  highlights: [{ start: "0", end: `${highlightEnd}` }],
                },
              ],
            },
          },
        ],
      });
    expect(CorfedoWire.parse("CodeSearchPage", page(3)).results).toHaveLength(1);
    expect(failure(() => CorfedoWire.parse("CodeSearchPage", page(4)))).toBe(CorfedoFailure.ProtocolIncompatible);
  });

  it("require UTC connection expiry", () => {
    const info = (expiresAt: string) =>
      JSON.stringify({
        tenantId: "22222222-2222-2222-2222-222222222222",
        actorId: "11111111-1111-1111-1111-111111111111",
        clientConnectionId: "33333333-3333-3333-3333-333333333333",
        clientId: "c",
        resource: "https://acme.corfedo.example/resource",
        kind: "apiKey",
        actorKind: "serviceAccount",
        dpopBound: true,
        permissions: { repository: [], tenant: [] },
        repositorySelection: { mode: "all", count: 0 },
        expiresAt,
      });
    expect(CorfedoWire.parse("ConnectionInfo", info("2026-10-18T12:00:00Z")).expiresAt).toEqual(
      new Date("2026-10-18T12:00:00Z"),
    );
    expect(failure(() => CorfedoWire.parse("ConnectionInfo", info("2026-10-18T12:00:00+02:00")))).toBe(
      CorfedoFailure.ProtocolIncompatible,
    );
  });
});
