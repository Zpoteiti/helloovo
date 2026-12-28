import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const fromHere = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: "@helloovo/daemon/security", replacement: fromHere("../daemon/src/security.ts") },
      { find: "@helloovo/daemon", replacement: fromHere("../daemon/src/index.ts") },
      { find: "@helloovo/shared", replacement: fromHere("../../packages/shared/src/index.ts") },
    ],
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    globals: false,
    testTimeout: 15_000,
  },
});
