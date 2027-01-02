import { describe, it, expect } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildPackageManagerInvocation } from "@core/services/pluginDependencyInstaller.js";
import { execFileAsyncHidden } from "@core/utils/execFileHidden.js";

const RUN_ON_WINDOWS = process.platform === "win32";

// These cases launch a real cmd.exe and need a real npm.cmd shim, so they can
// only run on Windows (ci-windows.yml). The mocked unit tests in
// pluginDependencyInstaller.test.ts assert the options reach
// execFileAsyncHidden; these prove libuv does not quote the argv a second time.
describe.skipIf(!RUN_ON_WINDOWS)(
  "plugin dependency installer Windows cmd.exe execution",
  () => {
    it("executes the npm .cmd shim through cmd.exe", async () => {
      const invocation = buildPackageManagerInvocation("npm", ["--version"]);
      expect(invocation.windowsVerbatimArguments).toBe(true);
      const { stdout } = await execFileAsyncHidden(
        invocation.file,
        invocation.args,
        {
          timeout: 30_000,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        },
      );
      expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    });

    it("preserves an argument containing spaces when routed through cmd.exe", async () => {
      const tempRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), "lewis-plugin-cmd-"),
      );
      try {
        const cacheDir = path.join(tempRoot, "npm cache");
        const invocation = buildPackageManagerInvocation("npm", [
          "config",
          "get",
          "cache",
          `--cache=${cacheDir}`,
        ]);
        expect(invocation.windowsVerbatimArguments).toBe(true);
        const { stdout } = await execFileAsyncHidden(
          invocation.file,
          invocation.args,
          {
            cwd: tempRoot,
            timeout: 30_000,
            env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
            windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          },
        );
        const cache = stdout.trim();
        expect(cache).toContain("npm cache");
        expect(path.resolve(cache)).toBe(path.resolve(cacheDir));
      } finally {
        await fs.rm(tempRoot, { recursive: true, force: true });
      }
    });
  },
);
