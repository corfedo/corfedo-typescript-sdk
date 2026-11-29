import {
  CorfedoApiKey,
  CorfedoClient,
  type CorfedoCredentials,
  CorfedoError,
  CorfedoFailure,
  type CorfedoSessionRenewal,
} from "@corfedo/client";
import { describe, expect, it } from "vitest";
import { fetchOverride } from "../../packages/client/src/client.js";
import { BINDING, connection, keyJson, OTHER_GUID, rejection, response, Script, session } from "./fixtures.js";

const PREFIX = "/api/v1/";

function human(lifetime: number, accessToken = "human-token"): CorfedoCredentials {
  return session({ accessToken, expiresAt: new Date(Date.now() + lifetime) });
}

function api(): Script {
  const script = new Script();
  script.route("GET", "acme.corfedo.example", `${PREFIX}connection`, () => response(connection()));
  script.route("GET", "acme.corfedo.example", `${PREFIX}repositories`, () => response({ repositories: [] }));
  return script;
}

function client(script: Script, renew: CorfedoSessionRenewal): CorfedoClient {
  return new CorfedoClient(human(10_000), { renew, [fetchOverride]: script.fetch } as never);
}

async function failure(promise: Promise<unknown>): Promise<CorfedoError> {
  const error = await rejection(promise);
  expect(error).toBeInstanceOf(CorfedoError);
  return error as CorfedoError;
}

describe("session renewal", () => {
  it("renews an expiring session once for concurrent calls, and requests use the replacement", async () => {
    const script = api();
    const renewed: string[] = [];
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const corfedo = client(script, async (current, signal) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      renewed.push(current.accessToken);
      await released;
      return human(3_600_000, "renewed-token");
    });
    const calls = [corfedo.repositories.list(), corfedo.repositories.list()];
    await Promise.resolve();
    release();
    await Promise.all(calls);

    expect(renewed).toEqual(["human-token"]);
    expect(
      script.requests.map((request) => [request.url.pathname.split("/").at(-1), request.headers.get("authorization")]),
    ).toEqual([
      ["connection", "Bearer renewed-token"],
      ["repositories", "Bearer renewed-token"],
      ["repositories", "Bearer renewed-token"],
    ]);
  });

  it.each([
    ["a rejected", CorfedoFailure.ReauthorizationRequired],
    ["a mismatched", CorfedoFailure.ConnectionMismatch],
  ])("fails the client after %s renewal without renewing again", async (_, expected) => {
    const store = new Error("The session store is locked.");
    const script = api();
    let calls = 0;
    const corfedo = client(script, async () => {
      calls++;
      if (expected === CorfedoFailure.ReauthorizationRequired) throw store;
      return session({ binding: { ...BINDING, actorId: OTHER_GUID }, expiresAt: new Date(Date.now() + 3_600_000) });
    });
    for (let index = 0; index < 2; index++) {
      const error = await failure(corfedo.repositories.list());
      expect(error.failure).toBe(expected);
      expect(error.operationId).toBe("renewSession");
      expect(error.cause).toBe(expected === CorfedoFailure.ReauthorizationRequired ? store : undefined);
    }
    expect(calls).toBe(1);
    expect(script.requests).toEqual([]);
  });

  it("applies to human sessions only", () => {
    const renew: CorfedoSessionRenewal = async (current) => current;
    expect(() => new CorfedoClient(CorfedoApiKey.fromJson(keyJson().text), { renew } as never)).toThrow(TypeError);
  });
});
