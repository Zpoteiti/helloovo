import { defineConfig } from "vitest/config";

// Linux guest integration runs the same Python program as the sandbox image.
export default defineConfig({
  test: {
    environment: "node", include: ["e2e/*.test.ts"], testTimeout: 30000,
    setupFiles: ["./test/helpers/vitest-setup.ts"],
  },
});
