/**
 * Which executable hosts the daemon process.
 *
 * Under a plain `node` CLI the answer is trivial: the daemon is this same
 * runtime re-executed. The interesting case is the desktop app, whose main
 * process is Electron — `process.execPath` is then the *installed* app binary.
 * The daemon is resident (it outlives the client that started it, see
 * ./commands.ts), so that exe would stay locked for as long as the daemon
 * lives: on Windows the install directory cannot be replaced (electron-builder
 * copy / `pnpm desktop:install`) even after the app is quit, because one of its
 * files is in use. Running Electron as node (`ELECTRON_RUN_AS_NODE=1`) locks
 * the same exe, and borrowing a node from PATH is not deterministic — a machine
 * with no system node would fall back to the lock, and a host upgrade would
 * swap the runtime under us.
 *
 * So under Electron the daemon always runs on the managed Node.js runtime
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
  /** True when the caller itself runs inside Electron. */
  isElectron?: boolean;
  execPath?: string;
  /** Resolves the managed node — injectable so tests never download. */
  ensureManagedNode?: (env: NodeJS.ProcessEnv) => Promise<string>;
  log?: (message: string) => void;
  onStage?: (stage: "downloadingRuntime" | "installingRuntime") => void;
}

/**
 * Resolve the runtime that should host a daemon spawned by this process.
 * Plain node re-execs itself; Electron always goes through the managed node.
 */
export async function resolveDaemonRuntime(
  options: DaemonRuntimeOptions = {},
): Promise<DaemonRuntime> {
  const env = options.env ?? process.env;
  const execPath = options.execPath ?? process.execPath;
  const isElectron =
    options.isElectron ?? Boolean(process.versions.electron);

  // Already a real node — the daemon is this same runtime re-executed.
  if (!isElectron) return { command: execPath, env };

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
