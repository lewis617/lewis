/**
 * Which exe hosts the daemon: always the managed Node.js runtime (never the
 * calling process node, never PATH), so the resident daemon is independent of
 * the client that spawned it. Every branch is driven through the explicit
 * options — no test downloads anything.
 */
import { test, expect } from "vitest";
import * as path from "node:path";

import { resolveDaemonRuntime } from "../../src/daemon/runtime.js";

const MANAGED_NODE = path.win32.join(
  "C:\\Users\\me",
  ".lewis",
  "runtime",
  "node-v22.14.0-win-x64",
  "node.exe",
);

test("hosts the daemon on the managed node and returns the same env object", async () => {
  const env = { PATH: "C:\\Program Files\\nodejs" };
  const seen: NodeJS.ProcessEnv[] = [];
  const runtime = await resolveDaemonRuntime({
    env,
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

test("LEWIS_NODE skips the managed runtime", async () => {
  const override = path.win32.join("C:\\tools\\node", "node.exe");
  const runtime = await resolveDaemonRuntime({
    env: { LEWIS_NODE: override },
    ensureManagedNode: async () => {
      throw new Error("must not download when LEWIS_NODE is set");
    },
  });
  expect(runtime.command).toBe(override);
});

test("POSIX hosts the daemon on the managed node too", async () => {
  const managed = "/Users/me/.lewis/runtime/node-v22.14.0-darwin-arm64/bin/node";
  const runtime = await resolveDaemonRuntime({
    env: {},
    ensureManagedNode: async () => managed,
  });
  expect(runtime.command).toBe(managed);
  expect(runtime.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
});

test("an install failure rejects instead of falling back to another runtime", async () => {
  await expect(
    resolveDaemonRuntime({
      env: {},
      ensureManagedNode: async () => {
        throw new Error("download failed");
      },
    }),
  ).rejects.toThrow("download failed");
});
