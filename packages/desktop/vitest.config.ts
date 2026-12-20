import { defineConfig } from "vitest/config";
import path from "path";
import { longFormTempDir } from "./tests/helpers/tempDir";

const LOG_ROOT = path.join(longFormTempDir(), `lewis-desktop-test-${process.pid}`);

const shared = {
  resolve: {
    alias: {
      electron: path.resolve(__dirname, "tests/__mocks__/electron.ts"),
    },
  },
  test: {
    globals: true,
    environment: "node",
  },
};

export default defineConfig({
  test: {
    silent: "passed-only",
    projects: [
      {
        ...shared,
        test: {
          ...shared.test,
          name: "unit",
          setupFiles: ["./tests/setup.ts"],
          include: ["tests/**/*.test.ts", "tests/**/*.test.mjs"],
          exclude: ["node_modules"],
          env: {
            DISABLE_LOGGER_IO: "true",
            LEWIS_TEST_ROOT: LOG_ROOT,
          },
        },
      },
    ],
  },
});
