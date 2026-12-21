import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveDaemonSocket } from "./bridge/daemonClient.js";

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
 * Resolve the sibling CLI entry point: `packages/cli/bin/lewis.js` in this
 * repo (also accepts the historical `packages/lewis/bin/lewis.js` layout).
 *
 * Works from source (`packages/feishu/src/config.ts` under tsx) and from the
 * bundle (`packages/feishu/dist/index.js` under plain node): walk up from the
 * module directory and return the first sibling package that has
 * `bin/lewis.js`. Falls back to the historical `../../lewis/bin/lewis.js`
 * path relative to the module when neither sibling exists.
 */
export function defaultLewisBin(
  moduleDir: string = path.dirname(fileURLToPath(import.meta.url)),
): string {
  let dir = moduleDir;
  while (true) {
    for (const packageDirName of ["cli", "lewis"]) {
      const candidate = path.join(dir, packageDirName, "bin", "lewis.js");
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(moduleDir, "..", "..", "lewis", "bin", "lewis.js");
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
    lewisBin: env.LEWIS_BIN || defaultLewisBin(),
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
