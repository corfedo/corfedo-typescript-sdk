// Installs the packed tarballs from dist/packages into a temporary consumer with npm and runs
// ES-module and CommonJS smoke scripts against them. Run `pnpm run pack` first.
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("../../", import.meta.url);
const packed = new URL("dist/packages/", root);
const workspace = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
const tarballs = Object.fromEntries(
  readdirSync(packed)
    .filter((file) => file.endsWith(".tgz"))
    .map((file) => [
      file.replace(/^corfedo-(.+)-\d.*\.tgz$/, "@corfedo/$1"),
      `file:${join(fileURLToPath(packed), file)}`,
    ]),
);
for (const name of ["@corfedo/client", "@corfedo/ai-sdk", "@corfedo/langchain"])
  if (!tarballs[name]) throw new Error(`Missing packed ${name}; run pnpm run pack.`);

// Peers at the versions the workspace tests.
const peers = Object.fromEntries(["ai", "@langchain/core"].map((name) => [name, workspace.devDependencies[name]]));

function keyFile(): string {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const kid = createHash("sha256")
    .update(`{"crv":"P-256","kty":"EC","x":"${jwk.x}","y":"${jwk.y}"}`)
    .digest("base64url");
  return JSON.stringify({
    type: "corfedo_api_key",
    apiBaseUri: "https://acme.corfedo.example/",
    clientId: "package-test",
    clientConnectionId: "33333333-3333-3333-3333-333333333333",
    tenantId: "22222222-2222-2222-2222-222222222222",
    actorId: "11111111-1111-1111-1111-111111111111",
    key: { kty: "EC", crv: "P-256", kid, x: jwk.x, y: jwk.y, d: jwk.d },
  });
}

const esm = `
import assert from "node:assert/strict";
import * as client from "@corfedo/client";
import { CorfedoToolError, createCorfedoTools } from "@corfedo/client/tools";
import { CorfedoUnsupportedInputError } from "@corfedo/client/chat";
import * as aiSdk from "@corfedo/ai-sdk";
import { ChatCorfedo, createCorfedoLangChainTools } from "@corfedo/langchain";

const corfedo = client.CorfedoClient.fromApiKeyFile(process.argv[2]);
assert.equal("createCorfedoTools" in client, false);
const tools = createCorfedoTools(corfedo);
assert.equal(tools.definitions.length, 9);
await assert.rejects(tools.execute("search_code", {}), (error) => error instanceof CorfedoToolError && error.code === "InvalidArguments");
assert.deepEqual(Object.keys(aiSdk.createCorfedoTools(corfedo, { groups: [], tools: ["read_file"] })), ["read_file"]);
assert.equal(createCorfedoLangChainTools(corfedo).length, 9);
const model = aiSdk.createCorfedoLanguageModel(corfedo);
await assert.rejects(model.doGenerate({ prompt: [{ role: "system", content: "s" }] }), CorfedoUnsupportedInputError);
await assert.rejects(new ChatCorfedo({ client: corfedo }).invoke("q", { stop: ["x"] }), aiSdk.CorfedoUnsupportedInputError);
await corfedo.close();
console.log("esm ok");
`;

const cjs = `
const assert = require("node:assert/strict");
const { CorfedoApiKey, CorfedoClient } = require("@corfedo/client");
const { createCorfedoTools } = require("@corfedo/client/tools");
const key = CorfedoApiKey.fromJson(require("node:fs").readFileSync(process.argv[2], "utf8"));
assert.equal(createCorfedoTools(new CorfedoClient(key), { groups: ["diagnostics"] }).definitions.length, 1);
console.log("cjs ok");
`;

const directory = mkdtempSync(join(tmpdir(), "corfedo-consumer-"));
try {
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      name: "corfedo-consumer",
      private: true,
      type: "module",
      dependencies: { ...tarballs, ...peers },
      overrides: { "@corfedo/client": tarballs["@corfedo/client"] },
    }),
  );
  writeFileSync(join(directory, "key.json"), keyFile());
  writeFileSync(join(directory, "smoke.js"), esm);
  writeFileSync(join(directory, "smoke.cjs"), cjs);
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, { cwd: directory, stdio: "inherit", shell: process.platform === "win32" });
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error"]);
  run(process.execPath, ["smoke.js", "key.json"]);
  run(process.execPath, ["smoke.cjs", "key.json"]);
} finally {
  rmSync(directory, { recursive: true, force: true });
}
