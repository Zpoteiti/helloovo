import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    globals: false,
    testTimeout: 15000,
    setupFiles: ["./test/helpers/vitest-setup.ts"],
  },
});
