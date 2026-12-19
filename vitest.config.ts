import { defineConfig, type ViteUserConfig } from "vitest/config";
import { resolve } from "path";

const coreAlias = { "@core": resolve(__dirname, "src/core") };

// Annotated because the callback form widens `silent` to `string`, which
// type-check rejects.
export default defineConfig((): ViteUserConfig => {
  return {
    test: {
      globals: true,
      env: {
        DISABLE_LOGGER_IO: "true",
        FILE_SELECTOR_DEBOUNCE_MS: "0",
        LEWIS_API_KEY: "test-token",
        LEWIS_BASE_URL: "http://localhost:8080",
        LEWIS_MODEL: "test-model",
        LEWIS_FAST_MODEL: "test-fast-model",
      },
      projects: [
        {
          resolve: { alias: coreAlias },
          test: {
            name: "cli",
            environment: "node",
            setupFiles: ["./tests/setup.ts"],
            include: ["tests/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"],
            exclude: ["node_modules", "dist", "tests/core/**"],
            retry: process.env.CI ? 1 : 0,
          },
        },
        {
          resolve: { alias: coreAlias },
          test: {
            name: "core",
            environment: "node",
            setupFiles: ["./tests/core/setup.ts"],
            include: [
              "tests/core/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}",
            ],
            exclude: ["node_modules", "dist"],
            // CI only: a rerun keeps the 5s budget honest (a real hang fails
            // twice) while absorbing runner tail latency — real git subprocesses
            // and first-use ICU/Ink init live in this project. Local runs still
            // execute once so jitter stays visible.
            retry: process.env.CI ? 1 : 0,
          },
        },
      ],
    },
  };
});
