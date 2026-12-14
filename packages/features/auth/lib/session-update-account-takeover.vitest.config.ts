import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/features/auth/lib/session-update-account-takeover.security-test.ts"],
    setupFiles: [],
  },
});
