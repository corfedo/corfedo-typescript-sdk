// Copies the repository license and notices, and the API contract's license and notice, into the package being packed.
import { copyFileSync, mkdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
mkdirSync("contracts", { recursive: true });
for (const file of ["LICENSE", "NOTICE", "contracts/LICENSE", "contracts/NOTICE"])
  copyFileSync(new URL(file, root), file);
