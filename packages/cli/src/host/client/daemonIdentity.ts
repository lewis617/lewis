/**
 * Daemon identity: does the running daemon belong to the CLI we would spawn?
 *
 * Daemon identity is the package version plus a sha256 of the bundle file the
 * daemon is executing. The daemon samples both once at startup
 * (daemon/daemonIdentity.ts) so a build overwriting files on disk cannot make a
 * still-running old daemon claim the new identity.
 *
 * Every local host that launches the daemon (desktop main process, `lewis daemon
 * ...`, the Feishu bridge) publishes its CLI build into the shared copy and
 * then compares the daemon self-reported `getDaemonInfo` against that copy. A
 * mismatch means the resident daemon runs an older build — restart it once,
 * gracefully, so the new code takes effect.
 *
 * Deliberately not folded into the client `ensureConnected`: hosts gate the
 * check themselves (remote transports never verify), and a restart reconnects.
 * Node builtins only (host surface).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findCliPackageLayout } from "../../core/utils/authoritativeCli.js";
import type { DaemonInfo } from "../../core/types/stdioProtocol.js";

export interface CliIdentity {
  version: string;
  buildId: string;
}

function sha256File(filePath: string): string | undefined {
  try {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * Read the identity of the CLI a host is about to launch from [entry]: the
 * version out of the package.json next to it and the sha256 of that package
 * bundle. Undefined when [entry] is not inside a real CLI package (e.g. a
 * LEWIS_CLI_PATH pointing at a loose script) — then identity checks are
 * skipped instead of restarting a daemon the host could not replace.
 */
export function readCliIdentity(entry: string): CliIdentity | undefined {
  try {
    const resolved = path.resolve(entry);
    if (!fs.existsSync(resolved)) return undefined;
    const layout = findCliPackageLayout(path.dirname(resolved));
    if (!layout) return undefined;
    const pkg = JSON.parse(fs.readFileSync(layout.packageJson, "utf8")) as {
      version?: unknown;
    };
    if (typeof pkg.version !== "string" || !pkg.version) return undefined;
    const buildId = sha256File(layout.bundle);
    if (!buildId) return undefined;
    return { version: pkg.version, buildId };
  } catch {
    return undefined;
  }
}

/** A daemon with no identity (old build) counts as a mismatch. */
export function daemonIdentityMatches(
  info: DaemonInfo | undefined,
  expected: CliIdentity,
): boolean {
  if (!info) return false;
  if (info.version !== expected.version) return false;
  if (expected.buildId && info.buildId !== expected.buildId) return false;
  return true;
}

/** Normalize a `getDaemonInfo` reply; old daemons and garbage read as undefined. */
export function parseDaemonInfo(raw: unknown): DaemonInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const info = raw as {
    version?: unknown;
    buildId?: unknown;
    pid?: unknown;
  };
  if (typeof info.version !== "string" || !info.version) return undefined;
  return {
    version: info.version,
    buildId: typeof info.buildId === "string" ? info.buildId : undefined,
    pid:
      typeof info.pid === "number" && Number.isFinite(info.pid)
        ? info.pid
        : undefined,
  };
}

/** The two daemon operations verification needs (LewisDaemonClient has both). */
export interface DaemonIdentityControl {
  getDaemonInfo(timeoutMs?: number): Promise<DaemonInfo | undefined>;
  restartDaemon(options?: {
    knownInfo?: DaemonInfo;
  }): Promise<DaemonInfo | undefined>;
}

export interface VerifyDaemonIdentityOptions {
  client: DaemonIdentityControl;
  /** Entry of the CLI this host would spawn — its identity is the expected one. */
  entry: string;
  log?: (...args: unknown[]) => void;
}

export type DaemonIdentityVerdict =
  | "skipped"
  | "matched"
  | "restarted"
  | "still-mismatched";

function describeDaemon(info: DaemonInfo | undefined): string {
  return info ? `${info.version}/${info.buildId ?? "no-build-id"}` : "no identity";
}

/**
 * Compare the running daemon identity with the CLI at [entry]. On mismatch
 * restart it once (gracefully — active sessions are destroyed); if it still
 * disagrees after that, log and give up instead of looping.
 *
 * Returns what happened so callers can decide whether to surface it; a restart
 * that throws is rethrown after logging.
 */
export async function verifyDaemonIdentity(
  options: VerifyDaemonIdentityOptions,
): Promise<DaemonIdentityVerdict> {
  const { client, entry } = options;
  const log = options.log ?? (() => {});
  const expected = readCliIdentity(entry);
  if (!expected) return "skipped";
  let info: DaemonInfo | undefined;
  try {
    info = await client.getDaemonInfo();
  } catch {
    info = undefined;
  }
  if (daemonIdentityMatches(info, expected)) return "matched";
  const seen = info
    ? describeDaemon(info)
    : "no identity (old daemon or unresponsive)";
  log(
    `local lewis daemon identity mismatch (daemon: ${seen}, expected: ${expected.version}/${expected.buildId}); restarting once — any active local sessions on the old daemon will be interrupted`,
  );
  let restarted: DaemonInfo | undefined;
  try {
    restarted = await client.restartDaemon({ knownInfo: info });
  } catch (error) {
    log(
      "automatic local lewis daemon restart failed; giving up",
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
  if (!daemonIdentityMatches(restarted, expected)) {
    const got = restarted ? describeDaemon(restarted) : "no identity";
    log(
      `local lewis daemon still mismatched after restart (got ${got}, expected: ${expected.version}/${expected.buildId}); giving up without retrying`,
    );
    return "still-mismatched";
  }
  log("local lewis daemon restarted", restarted?.version, restarted?.buildId);
  return "restarted";
}
