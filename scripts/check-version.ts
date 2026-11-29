// Verifies that all packages share one canonical release or pre-release version, that the adapters
// depend on the workspace client (packed as that exact version), and, given a release tag, that the
// tag is `v` followed by that version.
// Usage: node scripts/check-version.ts [tag]
import { readdirSync, readFileSync } from "node:fs";

interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly dependencies?: Readonly<Record<string, string>>;
}

const packages = new URL("../packages/", import.meta.url);
const manifests = readdirSync(packages).map(
  (name) => JSON.parse(readFileSync(new URL(`${name}/package.json`, packages), "utf8")) as Manifest,
);
const version = manifests.find((manifest) => manifest.name === "@corfedo/client")?.version ?? "";
const problems: string[] = [];
if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-(alpha|beta|rc)\.(0|[1-9][0-9]*))?$/.test(version))
  problems.push(`Version ${version} is not a canonical X.Y.Z[-alpha.N|-beta.N|-rc.N] version.`);
for (const manifest of manifests) {
  if (manifest.version !== version) problems.push(`${manifest.name} is ${manifest.version}, not ${version}.`);
  const client = manifest.dependencies?.["@corfedo/client"];
  if (client !== undefined && client !== "workspace:*")
    problems.push(`${manifest.name} must depend on @corfedo/client as workspace:*.`);
}
const tag = process.argv[2];
if (tag !== undefined && tag !== `v${version}`) problems.push(`Release tag ${tag} does not match version ${version}.`);
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(`Version ${version} is consistent.`);
