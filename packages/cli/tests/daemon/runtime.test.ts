/**
 * Which exe hosts the daemon. Under Electron it is always the managed Node.js
 * runtime (never the app binary, never PATH), so the resident daemon holds
 * nothing inside the install directory open. Every branch is driven through
 * the explicit options — no test downloads anything.
 */
import { test, expect } from "vitest";
import * as path from "node:path";

import { resolveDaemonRuntime } from "../../src/daemon/runtime.js";

const ELECTRON_EXE = path.win32.join("C:\\Apps\\Lewis", "Lewis.exe");
const MANAGED_NODE = path.win32.join(
  "C:\\Users\\me",
  ".lewis",
  "runtime",
  "node-v22.14.0-win-x64",
  "node.exe",
);

test("plain node: re-execs itself with the env it was handed", async () => {
  const env = { PATH: "C:\\Program Files\\nodejs" };
  const runtime = await resolveDaemonRuntime({
    env,
    isElectron: false,
    execPath: ELECTRON_EXE,
  });
  expect(runtime.command).toBe(ELECTRON_EXE);
  expect(runtime.env).toBe(env);
});

test("electron: the managed node hosts the daemon, with no Electron flag", async () => {
  const env = { PATH: "C:\\Program Files\\nodejs" };
  const seen: NodeJS.ProcessEnv[] = [];
  const runtime = await resolveDaemonRuntime({
    env,
    isElectron: true,
    execPath: ELECTRON_EXE,
    ensureManagedNode: async (spawnEnv) => {
      seen.push(spawnEnv);
      return MANAGED_NODE;
    },
  });
  expect(runtime.command).toBe(MANAGED_NODE);
  expect(runtime.env).toBe(env);
  expect(runtime.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  expect(seen).toEqual([env]);
});

test("electron: LEWIS_NODE skips the managed runtime", async () => {
  const override = path.win32.join("C:\\tools\\node", "node.exe");
  const runtime = await resolveDaemonRuntime({
    env: { LEWIS_NODE: override },
    isElectron: true,
    execPath: ELECTRON_EXE,
    ensureManagedNode: async () => {
      throw new Error("must not download when LEWIS_NODE is set");
    },
  });
  expect(runtime.command).toBe(override);
});

test("electron on POSIX also uses the managed node", async () => {
  const managed = "/Users/me/.lewis/runtime/node-v22.14.0-darwin-arm64/bin/node";
  const runtime = await resolveDaemonRuntime({
    env: {},
    isElectron: true,
    execPath: "/Applications/Lewis.app/Contents/MacOS/Lewis",
    ensureManagedNode: async () => managed,
  });
  expect(runtime.command).toBe(managed);
  expect(runtime.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
});
