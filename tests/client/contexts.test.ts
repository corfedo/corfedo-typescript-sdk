import { type CorfedoError, CorfedoFailure, type CreateSavedContext } from "@corfedo/client";
import { describe, expect, it } from "vitest";
import { ApiTransport } from "../../packages/client/src/http/transport.js";
import { ContextOperations } from "../../packages/client/src/operations/contexts.js";
import { resolveOptions } from "../../packages/client/src/options.js";
import { BASE, failure, fixedCredential, rejection, response, Script } from "./fixtures.js";

const HOST = "acme.corfedo.example";
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const CONTEXT = {
  contextId: ID,
  name: "payments",
  description: null,
  owner: "workspace",
  revision: "18446744073709551615",
  createdAt: "2026-10-30T10:00:00Z",
  changedAt: "2026-10-30T11:00:00Z",
  repositoryCount: 2,
  inaccessibleCount: 1,
  manageable: true,
};
const decode = (body: Uint8Array) => JSON.parse(new TextDecoder().decode(body));

function contexts(script: Script) {
  return new ContextOperations(new ApiTransport(BASE, fixedCredential(), resolveOptions({}), script.fetch));
}

describe("saved contexts", () => {
  it("use their routes, statuses and decimal revisions", async () => {
    const script = new Script();
    const detail = {
      context: CONTEXT,
      repositories: [
        { repositoryId: "42", name: "acme/api", provider: "github", forgeHost: "github.com", status: "unavailable" },
      ],
    };
    script.route("GET", HOST, "/api/v1/contexts", () => response({ contexts: [CONTEXT] }));
    script.route("POST", HOST, "/api/v1/contexts", () => response(CONTEXT, 201));
    script.route("GET", HOST, `/api/v1/contexts/${ID}`, () => response(detail));
    script.route("PATCH", HOST, `/api/v1/contexts/${ID}`, () => response(CONTEXT));
    script.route("DELETE", HOST, `/api/v1/contexts/${ID}`, () => new Response(null, { status: 204 }));
    const client = contexts(script);

    const [listed] = (await client.list()).contexts;
    expect([listed?.owner, listed?.revision, listed?.inaccessibleCount, listed?.manageable]).toEqual([
      "workspace",
      18_446_744_073_709_551_615n,
      1,
      true,
    ]);
    const read = await client.get(ID);
    expect([read.repositories[0]?.repositoryId, read.repositories[0]?.status]).toEqual([42n, "unavailable"]);
    await client.create({
      name: "payments",
      owner: "workspace",
      repositories: [
        { kind: "id", repositoryId: 42n },
        { kind: "name", name: "acme/billing" },
      ],
    });
    await client.change(ID, {
      revision: 7n,
      description: "",
      remove: [{ kind: "id", repositoryId: 42n }],
      removeInaccessible: true,
    });
    await client.delete(ID, 18_446_744_073_709_551_615n);

    expect(script.requests.map((r) => [r.method, r.url.pathname + r.url.search])).toEqual([
      ["GET", "/api/v1/contexts"],
      ["GET", `/api/v1/contexts/${ID}`],
      ["POST", "/api/v1/contexts"],
      ["PATCH", `/api/v1/contexts/${ID}`],
      ["DELETE", `/api/v1/contexts/${ID}?revision=18446744073709551615`],
    ]);
    expect(decode(script.requests[2]?.body ?? new Uint8Array())).toEqual({
      name: "payments",
      owner: "workspace",
      repositories: [
        { kind: "id", repositoryId: "42" },
        { kind: "name", name: "acme/billing" },
      ],
    });
    expect(decode(script.requests[3]?.body ?? new Uint8Array())).toEqual({
      revision: "7",
      description: "",
      remove: [{ kind: "id", repositoryId: "42" }],
      removeInaccessible: true,
    });
  });

  it("require 201 for create and keep conflict and repository name failures", async () => {
    const script = new Script();
    const replies = [
      response(CONTEXT),
      failure("ambiguous_repository", 400, { candidates: ["github.com/a/x", "gitlab.com/a/x"] }),
    ];
    script.route("POST", HOST, "/api/v1/contexts", () => replies.shift() as Response);
    script.route("PATCH", HOST, `/api/v1/contexts/${ID}`, () => failure("conflict", 409));
    const client = contexts(script);
    const create: CreateSavedContext = {
      name: "payments",
      owner: "personal",
      repositories: [{ kind: "name", name: "a/x" }],
    };

    expect(((await rejection(client.create(create))) as CorfedoError).failure).toBe(
      CorfedoFailure.ProtocolIncompatible,
    );
    const conflict = (await rejection(client.change(ID, { revision: 3n, name: "renamed" }))) as CorfedoError;
    expect(conflict.serverCode).toBe("conflict");
    const ambiguous = (await rejection(client.create(create))) as CorfedoError;
    expect([ambiguous.failure, ambiguous.serverCode]).toEqual([CorfedoFailure.InvalidRequest, "ambiguous_repository"]);
    expect(ambiguous.candidates).toEqual(["github.com/a/x", "gitlab.com/a/x"]);
    expect(script.requests).toHaveLength(3);
  });

  it("reject invalid requests before sending", async () => {
    const script = new Script();
    const client = contexts(script);
    const calls: (() => Promise<unknown>)[] = [
      () => client.get("00000000-0000-0000-0000-000000000000"),
      () => client.delete(ID, 0n),
      () => client.delete(ID, 18_446_744_073_709_551_616n),
      () => client.change(ID, { revision: 0n }),
      () => client.create({ name: " ", owner: "personal" }),
      () => client.create({ name: "payments", owner: "personal", repositories: [{ kind: "glob", pattern: "acme/*" }] }),
    ];
    for (const call of calls) {
      const error = (await rejection(call())) as CorfedoError;
      expect(error.failure).toBe(CorfedoFailure.InvalidRequest);
    }
    expect(script.requests).toHaveLength(0);
  });
});
