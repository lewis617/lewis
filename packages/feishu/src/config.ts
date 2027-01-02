import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveCliEntry, resolveDaemonSocket } from "@lewis617/lewis/host";

/**
 * Default workdir when neither `LEWIS_BRIDGE_WORKDIR` nor the credentials
 * file names one: a dedicated `~/.lewis/workspace` directory, created at
 * startup. Unlike the launch cwd it does not depend on where the bridge was
 * started from, and unlike `$HOME` it does not hand the whole home directory
 * to a `bypassPermissions` session.
 */
export function defaultWorkdir(): string {
  return path.join(os.homedir(), ".lewis", "workspace");
}

export interface FeishuBridgeConfig {
  credsPath: string;
  sessionsPath: string;
  daemonSocket: string;
  lewisBin: string;
  workdir: string;
  permissionMode: string;
  turnTimeoutMs: number;
  mcpPort: number;
}

/**
 * The CLI package this bridge publishes into the shared copy: the sibling
 * `packages/cli` of the repo (also accepts the historical `packages/lewis`
 * layout). Works from source (`packages/feishu/src/config.ts` under tsx) and
 * from the bundle (`packages/feishu/dist/index.js` under plain node): walk up
 * from the module directory and return the first sibling package that has
 * `bin/lewis.js` next to its `package.json`.
 */
export function defaultCliSourceDir(
  moduleDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string {
  let dir = moduleDir;
  while (true) {
    for (const packageDirName of ["cli", "lewis"]) {
      const candidate = path.join(dir, packageDirName);
      if (
        fs.existsSync(path.join(candidate, "package.json")) &&
        fs.existsSync(path.join(candidate, "bin", "lewis.js"))
      ) {
        return candidate;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    "Cannot find the lewis CLI package (a sibling packages/cli with bin/lewis.js) next to the feishu bridge; run the bridge from the lewis repo or set LEWIS_BIN.",
  );
}

/**
 * Entry the bridge launches the daemon with: `LEWIS_BIN` when set, otherwise
 * this package's build published into the shared copy at `~/.lewis/cli`
 * (the same copy the desktop app and `lewis daemon` use).
 */
function resolveLewisBin(env: NodeJS.ProcessEnv): string {
  const entry = resolveCliEntry({
    bundledDir: defaultCliSourceDir(),
    envOverrides: ["LEWIS_BIN"],
    env,
    missingSourceError: (sourceEntry) =>
      "Incomplete lewis CLI package next to the feishu bridge (" +
      sourceEntry +
      " has no dist/bundle/lewis.mjs); run `pnpm run build` first.",
  });
  if (!entry) {
    throw new Error("Cannot resolve the lewis CLI entry; set LEWIS_BIN.");
  }
  return entry;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  credsWorkdir?: string,
): FeishuBridgeConfig {
  const home = os.homedir();
  const lewisDir = path.join(home, ".lewis");
  const rawSocket = env.LEWIS_DAEMON_SOCKET || path.join(lewisDir, "daemon.sock");
  const daemonSocket = resolveDaemonSocket(process.platform, rawSocket);
  const workdir =
    (env.LEWIS_BRIDGE_WORKDIR && env.LEWIS_BRIDGE_WORKDIR.trim()) ||
    (credsWorkdir && credsWorkdir.trim() ? credsWorkdir.trim() : "") ||
    defaultWorkdir();
  return {
    credsPath: env.LEWIS_FEISHU_CREDS || path.join(lewisDir, "feishu.json"),
    sessionsPath:
      env.LEWIS_FEISHU_SESSIONS || path.join(lewisDir, "feishu-sessions.json"),
    daemonSocket,
    lewisBin: resolveLewisBin(env),
    workdir,
    permissionMode: env.LEWIS_BRIDGE_PERMISSION_MODE || "bypassPermissions",
    // Optional hard wall-clock cap on a turn; disabled by default so long
    // tasks are governed by daemon liveness checks instead. Set a non-zero
    // LEWIS_BRIDGE_TIMEOUT_MS to opt back into a per-turn timeout.
    turnTimeoutMs: positiveInt(env.LEWIS_BRIDGE_TIMEOUT_MS, 0),
    // Optional fixed port for the in-process sendFile MCP server. Default 0
    // keeps the historical behavior: pick a free ephemeral port on every
    // start. A fixed port keeps the advertised URL stable across restarts.
    mcpPort: positiveInt(env.LEWIS_FEISHU_MCP_PORT, 0),
  };
}
