import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { InMemoryProofKey, type ProofKey } from "@corfedo/client";
import { describe, expect, it } from "vitest";
import { createProof, targetUri, thumbprint } from "../../packages/client/src/auth/dpop.js";
import { verifyEs256 } from "./fixtures.js";

describe("DPoP proofs", () => {
  it("bind method, target and token", async () => {
    const key = await InMemoryProofKey.create();
    const before = Math.floor(Date.now() / 1000);
    const proof = await createProof(
      key,
      "POST",
      "https://API.example:443/deployment/api/v1/search?x=1#f",
      "token-value",
    );
    const [header, payload] = await verifyEs256(key.publicJwk, proof);
    expect(header).toEqual({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: { kty: "EC", crv: "P-256", x: key.publicJwk.x, y: key.publicJwk.y },
    });
    expect(Object.keys(header)).toEqual(["typ", "alg", "jwk"]);
    expect(Object.keys(payload)).toEqual(["jti", "htm", "htu", "iat", "ath"]);
    expect(payload.htm).toBe("POST");
    expect(payload.htu).toBe("https://api.example/deployment/api/v1/search");
    expect(payload.iat).toBeGreaterThanOrEqual(before);
    expect(payload.ath).toBe(createHash("sha256").update("token-value").digest("base64url"));
    expect((payload.jti as string).length).toBe(22);
  });

  it("omit the token hash on token requests and use fresh identifiers", async () => {
    const key = await InMemoryProofKey.create();
    const [, first] = await verifyEs256(
      key.publicJwk,
      await createProof(key, "POST", "https://issuer.example/connect/token"),
    );
    const [, second] = await verifyEs256(
      key.publicJwk,
      await createProof(key, "POST", "https://issuer.example/connect/token"),
    );
    expect(first.ath).toBeUndefined();
    expect(first.jti).not.toBe(second.jti);
  });

  it.each([
    ["https://api.example/a?b=c", "https://api.example/a"],
    ["https://api.example:8443/a", "https://api.example:8443/a"],
    ["HTTPS://Api.Example/A", "https://api.example/A"],
    ["https://api.example", "https://api.example/"],
  ])("normalize htu %s", (url, expected) => expect(targetUri(url)).toBe(expected));

  it("expose only the public key and reject private material", async () => {
    const key = await InMemoryProofKey.create();
    expect(Object.keys(key.publicJwk).sort()).toEqual(["crv", "kty", "x", "y"]);
    expect(String(key)).toBe("[proof key redacted]");
    expect(inspect(key)).toBe("[proof key redacted]");
    const leaky: ProofKey = {
      publicJwk: { ...key.publicJwk, d: "AAAA" } as ProofKey["publicJwk"],
      sign: (m) => key.sign(m),
    };
    await expect(createProof(leaky, "GET", "https://api.example/")).rejects.toThrow(TypeError);
    const short: ProofKey = { publicJwk: key.publicJwk, sign: async () => new Uint8Array(70) };
    await expect(createProof(short, "GET", "https://api.example/")).rejects.toThrow(TypeError);
  });

  it("compute RFC 7638 thumbprints", () => {
    const x = "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU";
    const y = "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0";
    expect(thumbprint(x, y)).toBe(
      createHash("sha256").update(`{"crv":"P-256","kty":"EC","x":"${x}","y":"${y}"}`).digest("base64url"),
    );
  });
});
