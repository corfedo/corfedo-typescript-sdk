# Contributing

The repository is a pnpm workspace (the version is pinned in `package.json`) for Node.js 22.12 or later.

```sh
pnpm install --frozen-lockfile
pnpm check-contract
node scripts/check-version.ts
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm run pack
pnpm test:package
```

Dependencies are locked in `pnpm-lock.yaml`. After changing a dependency, run `pnpm install` and commit the updated
lock file. CI installs with `--frozen-lockfile` and fails on a stale lock file.

The models in `packages/client` are generated from `contracts/api-v1.json` by `scripts/generate-contract.ts`. Change
the contract and regenerate instead of editing generated files.

The three packages share one version, `version` in each `packages/*/package.json`, recorded in `CHANGELOG.md`.
Releases are built from `v<version>` tags.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) as described in the
[organization contributing guide](https://github.com/corfedo/.github/blob/main/CONTRIBUTING.md#commit-messages).
Pull requests and security reports follow the same guide.

Contributions are licensed under Apache-2.0, the license of this repository. No contributor license agreement is
required.
