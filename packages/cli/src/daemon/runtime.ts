/**
 * Which executable hosts the daemon process.
 *
 * The daemon is resident: it outlives the client that started it (see
 * ./commands.ts), and every local host shares the one daemon behind the default
 * socket. So its runtime must not be tied to whichever client happened to spawn
 * it — under Electron `process.execPath` is the installed app binary (a
 * resident daemon would keep it, and with it the install directory, locked on
 * Windows: electron-builder copy / `pnpm desktop:install` then fails even after
 * the app is quit); under a plain `node` CLI it is whatever node the user
 * happens to have on PATH (nvm, a system upgrade, none at all).
 *
 * Every host therefore launches the daemon on the managed Node.js runtime
 * (core/utils/managedNode.ts): the pinned official Node distribution for this
 * platform, downloaded and verified into `~/.lewis/runtime` on first use. The
 * daemon re-execs session workers as that same node, and holds nothing inside
 * any install directory open.
 *
 * `LEWIS_NODE` is an explicit escape hatch (point it at a node binary to skip
 * the managed runtime); nothing else on the machine is consulted.
 */
import { ensureLocalManagedNode } from "../core/utils/managedNode.js";

/** Env override: path to the node that should host the daemon. */
export const NODE_ENV_VAR = "LEWIS_NODE";

export interface DaemonRuntime {
  /** The executable to spawn with `<lewis entry> --daemon <socket>`. */
  command: string;
  /** The env to spawn it with. */
  env: NodeJS.ProcessEnv;
}

export interface DaemonRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  /** Resolves the managed node — injectable so tests never download. */
  ensureManagedNode?: (env: NodeJS.ProcessEnv) => Promise<string>;
  log?: (message: string) => void;
  onStage?: (stage: "downloadingRuntime" | "installingRuntime") => void;
}

/**
 * Resolve the runtime that should host a daemon spawned by this process: the
 * managed Node.js runtime, or the `LEWIS_NODE` override when set.
 */
export async function resolveDaemonRuntime(
  options: DaemonRuntimeOptions = {},
): Promise<DaemonRuntime> {
  const env = options.env ?? process.env;
  const override = env[NODE_ENV_VAR]?.trim();
  if (override) return { command: override, env };
  const ensureManagedNode =
    options.ensureManagedNode ??
    ((spawnEnv: NodeJS.ProcessEnv) =>
      ensureLocalManagedNode({
        env: spawnEnv,
        log: options.log,
        onStage: options.onStage,
      }));
  const command = await ensureManagedNode(env);
  return { command, env };
}
