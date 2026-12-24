import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["./src/__tests__/agent-guard.ts"],
    environment: "node",
    globals: false,
  },
});
