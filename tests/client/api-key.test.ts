import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { CorfedoApiKey, CorfedoClient } from "@corfedo/client";
import { afterAll, describe, expect, it } from "vitest";
import { privateJwk } from "../../packages/client/src/auth/api-key.js";
import { ACTOR, BASE, CLIENT_ID, CONNECTION, keyJson, TENANT } from "./fixtures.js";

type Document = Record<string, unknown> & { key: Record<string, unknown> };
type Defect = (document: Document) => void;

const set =
  (path: string[], value: unknown): Defect =>
  (document) => {
    let target: Record<string, unknown> = document;
    for (const name of path.slice(0, -1)) target = target[name] as Record<string, unknown>;
    target[path.at(-1) as string] = value;
  };
const remove =
  (path: string[]): Defect =>
  (document) => {
    let target: Record<string, unknown> = document;
    for (const name of path.slice(0, -1)) target = target[name] as Record<string, unknown>;
    delete target[path.at(-1) as string];
  };

const other = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" }).d;

const defects: [string, Defect][] = [
  ["type", set(["type"], "secret-type")],
  ["unknown root member", set(["version"], 1)],
  ["whitespace client ID", set(["clientId"], " ")],
  ["long client ID", set(["clientId"], "a".repeat(101))],
  ["empty client ID", set(["clientId"], "")],
  ["control character in client ID", set(["clientId"], "a\u0001")],
  ["unknown key member", set(["key", "unknown"], true)],
  ["missing kid", remove(["key", "kid"])],
  ["empty kid", set(["key", "kid"], "")],
  ["wrong kid", set(["key", "kid"], "a".repeat(43))],
  ["curve", set(["key", "crv"], "P-384")],
  ["key type", set(["key", "kty"], "RSA")],
  ["invalid base64 scalar", set(["key", "d"], "secret-invalid-base64!")],
  ["short coordinate", set(["key", "x"], "AQ")],
  ["padded coordinate", set(["key", "x"], "AQ==")],
  ["alg member", set(["key", "alg"], "RS256")],
  ["other private scalar", set(["key", "d"], other)],
  ["null key", set(["key"], null)],
  ["non-string client ID", set(["clientId"], 5)],
  ["HTTP base", set(["apiBaseUri"], "http://acme.corfedo.example/")],
  ["user info", set(["apiBaseUri"], "https://user:secret@acme.corfedo.example/")],
  ["empty user info", set(["apiBaseUri"], "https://@acme.corfedo.example/")],
  ["base without slash", set(["apiBaseUri"], "https://acme.corfedo.example/deployment")],
  ["base with query", set(["apiBaseUri"], "https://acme.corfedo.example/?a=1")],
  ["base with fragment", set(["apiBaseUri"], "https://acme.corfedo.example/#a")],
  ["base with percent", set(["apiBaseUri"], "https://acme.corfedo.example/a%20b/")],
  ["base with dot segment", set(["apiBaseUri"], "https://acme.corfedo.example/a/../")],
  ["base with backslash", set(["apiBaseUri"], "https://acme.corfedo.example/a\\b/")],
  ["empty connection ID", set(["clientConnectionId"], "00000000-0000-0000-0000-000000000000")],
  ["empty tenant ID", set(["tenantId"], "00000000-0000-0000-0000-000000000000")],
  ["empty actor ID", set(["actorId"], "00000000-0000-0000-0000-000000000000")],
  ["malformed actor ID", set(["actorId"], "{11111111-1111-1111-1111-111111111111}")],
  ...["type", "apiBaseUri", "clientId", "clientConnectionId", "tenantId", "actorId", "key"].map(
    (member): [string, Defect] => [`missing ${member}`, remove([member])],
  ),
];

const invalid = (text: string) => {
  try {
    CorfedoApiKey.fromJson(text);
  } catch (error) {
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe("The API-key file is invalid.");
    expect((error as Error).cause).toBeUndefined();
    return;
  }
  throw new Error("Expected an invalid key.");
};

describe("API-key files", () => {
  it("parse a valid key and redact it", () => {
    const { text, document } = keyJson();
    const parsed = CorfedoApiKey.fromJson(text.replace(TENANT, TENANT.toUpperCase()));
    expect([parsed.apiBaseUri, parsed.clientId]).toEqual([BASE, CLIENT_ID]);
    expect([parsed.clientConnectionId, parsed.tenantId, parsed.actorId]).toEqual([CONNECTION, TENANT, ACTOR]);
    expect(parsed.keyId).toBe(document.key.kid);
    const label = `[API key ${CLIENT_ID}/${parsed.keyId}]`;
    expect(String(parsed)).toBe(label);
    expect(inspect(parsed)).toBe(label);
    expect(JSON.stringify(parsed)).toBe(JSON.stringify(label));
    expect(privateJwk(parsed).d).toBe(document.key.d);
  });

  it.each(defects)("reject %s without echoing input", (_, defect) => {
    const document = structuredClone(keyJson().document) as Document;
    defect(document);
    invalid(JSON.stringify(document));
  });

  it.each(["{}", "null", "{", "[]", "", '{"a":1} x'])("reject non-objects %j", (text) => invalid(text));

  it("rejects duplicate members at any depth", () => {
    const { text } = keyJson();
    invalid(text.replace('"kty":"EC"', '"kty":"EC","kty":"EC"'));
    invalid(text.replace('"type":', '"type":"corfedo_api_key","type":'));
    invalid(text.replace('"type":', '"t\\u0079pe":"corfedo_api_key","type":'));
  });

  const directory = mkdtemp(join(tmpdir(), "corfedo-key-"));
  afterAll(async () => rm(await directory, { recursive: true }));

  it("read bounded strict UTF-8 files", async () => {
    const path = join(await directory, "key.json");
    const { text } = keyJson();
    await writeFile(path, text);
    expect(CorfedoApiKey.fromFile(path).clientId).toBe(CLIENT_ID);
    await CorfedoClient.fromApiKeyFile(path).close();
    for (const content of [new Uint8Array([0xff]), new Uint8Array(), new Uint8Array(65537).fill(0x20)]) {
      await writeFile(path, content);
      expect(() => CorfedoApiKey.fromFile(path)).toThrow(new TypeError("The API-key file is invalid."));
    }
    await writeFile(path, text.padEnd(65536, " "));
    expect(CorfedoApiKey.fromFile(path).clientId).toBe(CLIENT_ID);
  });
});
