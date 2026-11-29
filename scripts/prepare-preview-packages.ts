// Builds preview packages whose version comes from the sources, for testing builds before a release.
// The version is the release's X.Y.Z with `-preview.s` and the first 16 hex digits of the source
// identity, such as `0.1.0-preview.s1f0a4a5e5e7d562e`: the SHA-256 over each source file's relative
// path and SHA-256, in path order. The sources are the files Git tracks or would track, so the same
// sources give the same version. The package tarballs and `manifest.json` go to
// `artifacts/packages/<version>/`. Versions are immutable: a second run with the same sources checks
// the files it built and prints them again.
// Usage: node scripts/prepare-preview-packages.ts
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface Manifest {
  readonly sourceIdentity: string;
  readonly packages: Readonly<Record<string, string>>;
}

const root = fileURLToPath(new URL("..", import.meta.url));
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root })
  .toString()
  .split("\0");
const files = [...new Set(listed)]
  .filter((path) => path !== "" && existsSync(join(root, path)) && statSync(join(root, path)).isFile())
  .sort();
const digest = createHash("sha256");
for (const path of files) digest.update(`${path}\0${sha256(readFileSync(join(root, path)))}\n`);
const identity = digest.digest("hex");
const release = (JSON.parse(readFileSync(join(root, "packages/client/package.json"), "utf8")) as { version: string })
  .version;
const base = /^\d+\.\d+\.\d+/.exec(release)?.[0];
if (base === undefined) throw new Error(`Version ${release} does not start with X.Y.Z.`);
const version = `${base}-preview.s${identity.slice(0, 16)}`;
const output = join(root, "artifacts", "packages", version);
const manifestPath = join(output, "manifest.json");

let packages: Record<string, string>;
if (existsSync(output)) {
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  packages = Object.fromEntries(
    Object.keys(manifest.packages).map((name) => [name, sha256(readFileSync(join(output, name)))]),
  );
  if (manifest.sourceIdentity !== identity || JSON.stringify(packages) !== JSON.stringify(manifest.packages))
    throw new Error(`${output} does not match its manifest; package versions are immutable.`);
} else {
  const source = mkdtempSync(join(tmpdir(), "corfedo-typescript-packages-"));
  try {
    for (const path of files) {
      mkdirSync(dirname(join(source, path)), { recursive: true });
      copyFileSync(join(root, path), join(source, path));
    }
    // The adapters depend on the client as workspace:*, which packing writes as this same version.
    for (const name of readdirSync(join(source, "packages"))) {
      const path = join(source, "packages", name, "package.json");
      const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      writeFileSync(path, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
    }
    const staging = join(source, "artifacts");
    const run = (args: string[]) => execFileSync("pnpm", args, { cwd: source, stdio: ["ignore", "ignore", "inherit"] });
    run(["install", "--frozen-lockfile", "--prefer-offline"]);
    run(["build"]);
    run(["--filter", "./packages/*", "-r", "exec", "pnpm", "pack", "--pack-destination", staging]);
    mkdirSync(output, { recursive: true });
    for (const name of readdirSync(staging)
      .filter((name) => name.endsWith(".tgz"))
      .sort())
      copyFileSync(join(staging, name), join(output, name));
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
  packages = Object.fromEntries(
    readdirSync(output)
      .sort()
      .map((name) => [name, sha256(readFileSync(join(output, name)))]),
  );
  const manifest = {
    packageIds: readdirSync(join(root, "packages"))
      .map(
        (name) =>
          (JSON.parse(readFileSync(join(root, "packages", name, "package.json"), "utf8")) as { name: string }).name,
      )
      .sort(),
    version,
    developmentPreview: true,
    sourceIdentity: identity,
    sourceIdentityKind: "sha256-of-sorted-relative-path-and-content-hash",
    contractSha256: sha256(readFileSync(join(root, "contracts/api-v1.json"))),
    packages,
    sourceFiles: files,
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
for (const name of Object.keys(packages)) console.log(join(output, name));
