import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    silent: "passed-only",
    environment: "jsdom",
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    exclude: ["node_modules"],
    setupFiles: ["tests/setup.ts"],
  },
});
