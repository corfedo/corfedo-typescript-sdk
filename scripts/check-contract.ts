// Verifies the pinned public API contract against its lock file and that generated models are current.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const lock = JSON.parse(readFileSync(new URL("contracts/api-v1.lock.json", root), "utf8")) as { sha256: string };
const contract = readFileSync(new URL("contracts/api-v1.json", root));
const actual = createHash("sha256").update(contract).digest("hex");
if (actual !== lock.sha256) {
  console.error(`contracts/api-v1.json SHA-256 ${actual} does not match the lock file ${lock.sha256}.`);
  process.exit(1);
}
for (const file of ["contracts/LICENSE", "contracts/NOTICE"]) readFileSync(new URL(file, root));
execFileSync(process.execPath, [fileURLToPath(new URL("scripts/generate-contract.ts", root)), "--check"], {
  stdio: "inherit",
});
console.log("Contract matches its lock file; generated models are current.");
