import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@corfedo\/client\/tools$/, replacement: source("./packages/client/src/tools/index.ts") },
      { find: /^@corfedo\/client\/chat$/, replacement: source("./packages/client/src/chat/index.ts") },
      { find: /^@corfedo\/client$/, replacement: source("./packages/client/src/index.ts") },
      { find: /^@corfedo\/ai-sdk$/, replacement: source("./packages/ai-sdk/src/index.ts") },
      { find: /^@corfedo\/langchain$/, replacement: source("./packages/langchain/src/index.ts") },
    ],
  },
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/package/**"],
  },
});
