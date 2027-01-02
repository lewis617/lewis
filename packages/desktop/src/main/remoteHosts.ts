/**
 * Remote host execution (S5): provisioning and reaching the lewis daemon on an
 * SSH host or a WSL distro.
 *
 * Unlike the upstream wave desktop (which talks to the remote CLI through a
 * --stdio child), lewis' CLI has no stdio mode: the desktop always speaks
 * JSON-RPC to a lewis daemon over a socket. Every remote host therefore runs
 * the same singleton daemon a local machine does — one socket per user,
 * shared by the desktop bridge and by any CLI / Feishu bridge on that host:
 *
 *   ssh host  -> node ~/.lewis/cli/bin/lewis.js --daemon ~/.lewis/daemon.sock
 *   wsl distro-> same command inside the distro, through wsl.exe
 *
 * The CLI itself (the 4 MB single-file bundle) is pushed over the transport:
 * tar stream on stdin into a staging dir, then an atomic rename swap. The
 * host is NOT assumed to have Node.js: a pinned managed Node runtime is
 * fetched from the mirror, shipped the same way, and installed to
 * ~/.lewis/runtime/node (see ensureRemoteRuntime). Every host-side script —
 * probes, daemon, WSL bridge — runs on that absolute binary, so neither the
 * host's PATH nor nvm installs are consulted.
 *
 * Reaching that daemon socket from the desktop:
 *   - POSIX ssh: ssh -N -L <local unix socket>:<remote socket>, then the
 *     desktop's LewisDaemonClient connects straight to the local socket.
 *   - Windows ssh: OpenSSH cannot bind a local unix socket, so ssh forwards to
 *     127.0.0.1:<port> and a local named-pipe endpoint proxy relays into it.
 *   - WSL: no ssh at all. A local endpoint proxy spawns one wsl.exe node bridge
 *     per connection (stdin/stdout <-> distro socket).
 *
 * All message text is English (personal build, no localization table).
 */

import { type ChildProcess } from "child_process";
import {
  HOST_PLATFORM_MARKER,
  MANAGED_NODE_VERSION,
  RUNTIME_MARKER_FILE,
  RUNTIME_MARKER_PREFIX,
  downloadNodeArchive,
  execFileAsyncHidden,
  nodeDistTarget,
  nodePlatformKey,
  parseHostPlatform,
  parseRuntimeMarker,
  runtimeMarker,
  spawnHidden,
  type StartupStage,
} from "@lewis617/lewis/host";
import { createHash } from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { Readable } from "stream";
import { c as createTarStream } from "tar";
import { resolveLewisBin } from "./daemon/transport";
import { MissingPathError } from "./host/shared";
import {
  buildSshSpawnArgs,
  buildSshTunnelArgs,
  shellQuote,
  withRemoteLoginShell,
} from "./sshHosts";
import {
  buildWslBridgeSpec,
  buildWslExecSpec,
  buildWslRawSpec,
  parseWslHostId,
} from "./wslHosts";

const PROBE_TIMEOUT_MS = 15_000;
export const DAEMON_START_TIMEOUT_MS = 10_000;
export const DAEMON_POLL_INTERVAL_MS = 500;
export const TUNNEL_READY_TIMEOUT_MS = 10_000;
export const REMOTE_FILE_TIMEOUT_MS = 15_000;

/** Files of the bundled CLI pushed to remote hosts (mirror of the local copy). */
const CLI_BUNDLE_FILES = ["bin", "dist", "package.json"] as const;

// ── Error helpers ────────────────────────────────────────────────

/** stderr noise emitted by bash/zsh -i without a TTY — skip, not an error. */
const JOB_CONTROL_NOISE =
  /^(bash|zsh): (cannot set terminal process group|no job control in this shell)$/;

export function describeError(error: unknown): string {
  const e = error as { stderr?: unknown; message?: string };
  const raw =
    typeof e?.stderr === "string" && e.stderr.trim()
      ? e.stderr
      : typeof e?.message === "string" && e.message.trim()
        ? e.message
        : String(error);
  const lines = raw.trim().split("\n");
  return (
    lines.find((line) => !JOB_CONTROL_NOISE.test(line.trim())) ??
    lines[0] ??
    String(error)
  );
}

/**
 * The ssh/wsl transport itself failed (host offline, network down, auth
 * rejected, probe timeout) — the probe cannot tell whether a directory exists.
 * Callers must NOT treat this as "directory gone": dropping a persisted
 * session entry on a transient outage would hide a session whose worktree is
 * still intact.
 */
export class RemoteHostUnreachableError extends Error {
  constructor(host: string, cause: unknown) {
    super("Cannot reach " + hostLabel(host) + ": " + describeError(cause));
    this.name = "RemoteHostUnreachableError";
  }
}

/**
 * Strip ANSI/OSC escape sequences from probe output. Interactive login shells
 * (zsh with shell integration, WSL banners) write them to stdout even without
 * a TTY, which would break the strict parsers below. ESC/BEL are interpolated
 * by char code so the regex source carries no control-character escapes.
 */
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_ESCAPE_RE = new RegExp(
  ESC + "\\]" +
    "[^" + BEL + ESC + "]*" +
    "(?:" + BEL + "|" + ESC + "\\\\)" +
    "|" + ESC + "\\[[0-9;?]*[ -/]*[@-~]",
  "g",
);

export function stripAnsiEscapes(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

/** Last non-empty line of probe output (rc banners precede command output). */
export function lastMeaningfulLine(text: string): string {
  const lines = stripAnsiEscapes(text).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line) return line;
  }
  return "";
}

/** The host as a noun for messages: "host dev-box" / "WSL distro Ubuntu". */
function hostLabel(host: string): string {
  const distro = parseWslHostId(host);
  return distro ? "WSL distro '" + distro + "'" : "host " + host;
}

// ── Paths ────────────────────────────────────────────────────────

/** Remote CLI copy root — the flat ~/.lewis/cli layout used locally too. */
export function remoteCliRootDir(homeDir: string): string {
  return path.posix.join(homeDir, ".lewis", "cli");
}

/** Remote CLI entry script, run through the host's managed node. */
export function remoteCliShimPath(homeDir: string): string {
  return path.posix.join(remoteCliRootDir(homeDir), "bin", "lewis.js");
}

/**
 * Remote daemon socket: the CLI default ~/.lewis/daemon.sock, same name as on
 * the local machine — the host has one daemon per user, shared by the desktop
 * bridge, a CLI running on that host and a Feishu bridge there.
 */
export function remoteDaemonSocketPath(homeDir: string): string {
  return path.posix.join(homeDir, ".lewis", "daemon.sock");
}

/**
 * Local endpoint the desktop's DaemonTransport connects to for a remote host:
 * a unix socket in the tmp dir on POSIX, a named pipe on Windows (Node cannot
 * listen on a filesystem socket path there the way we need).
 */
export function localDaemonEndpointPath(host: string): string {
  const slug = host.replace(/[^a-zA-Z0-9_.-]/g, "_");
  if (process.platform === "win32") {
    return "\\\\.\\pipe\\lewis-daemon-" + slug;
  }
  return path.join(os.tmpdir(), "lewis-daemon-" + slug + ".sock");
}

// ── Local CLI source (the bundle we push) ────────────────────────

export interface LocalCliSource {
  dir: string;
  shimPath: string;
  bundlePath: string;
  bundleSha256: string;
}

/**
 * Locate the local CLI files to push: derived from resolveLewisBin() (env
 * override LEWIS_CLI_PATH, or the app's bundled CLI published into the shared
 * copy at ~/.lewis/cli), then verified — the same files are tarred and shipped
 * to the remote host.
 */
export function resolveLocalCliSource(): LocalCliSource {
  const bin = resolveLewisBin();
  const candidates: string[] = [];
  const base = path.basename(bin);
  if (base === "lewis.js") {
    candidates.push(path.dirname(path.dirname(bin)));
  } else if (base === "lewis.mjs") {
    candidates.push(path.resolve(path.dirname(bin), "..", ".."));
  }
  for (const dir of candidates) {
    const shimPath = path.join(dir, "bin", "lewis.js");
    const bundlePath = path.join(dir, "dist", "bundle", "lewis.mjs");
    const packageJson = path.join(dir, "package.json");
    if (
      fs.existsSync(shimPath) &&
      fs.existsSync(bundlePath) &&
      fs.existsSync(packageJson)
    ) {
      const bundleSha256 = createHash("sha256")
        .update(fs.readFileSync(bundlePath))
        .digest("hex");
      return { dir, shimPath, bundlePath, bundleSha256 };
    }
  }
  throw new Error(
    "Bundled lewis CLI not found (expected bin/lewis.js, dist/bundle/lewis.mjs and package.json). Rebuild the app.",
  );
}

// ── Command construction (pure, unit-testable) ───────────────────

/**
 * The node that runs a remote command: the managed runtime's absolute path,
 * shell-quoted. The bare `node` default only applies when a caller has no
 * runtime yet (unit tests, the "existing install still works" fallback); every
 * resolved host path is absolute and needs no PATH.
 */
function nodeCommand(runtimePath?: string): string {
  return runtimePath ? shellQuote(runtimePath) : "node";
}

export function buildBundleShaProbeScript(
  cliDir: string,
  runtimePath?: string,
): string {
  const script =
    "const fs=require('fs'),crypto=require('crypto');" +
    "const dir=process.argv[1];" +
    "for (const rel of ['bin/lewis.js','package.json','dist/bundle/lewis.mjs']) {" +
    "  if (!fs.existsSync(dir+'/'+rel)) process.exit(1);" +
    "}" +
    "const h=crypto.createHash('sha256').update(fs.readFileSync(dir+'/dist/bundle/lewis.mjs')).digest('hex');" +
    "process.stdout.write(h);";
  return (
    nodeCommand(runtimePath) + " -e " + shellQuote(script) + " " + shellQuote(cliDir)
  );
}

/**
 * Remote shell script that receives the tar stream on stdin into a sibling
 * ".new" dir, then replaces the CLI payload (dist/, bin/lewis.js, package.json)
 * entry by entry. A failed push never touches the live files, so a running old
 * daemon is unaffected, and the remote node_modules/ (runtime dependencies the
 * CLI installed for itself) is never moved or deleted — the same rule as the
 * local shared copy.
 */
export function buildPushReceiveCommand(cliDir: string): string {
  const staging = cliDir + ".new";
  const binDir = path.posix.join(cliDir, "bin");
  const distDir = path.posix.join(cliDir, "dist");
  return (
    "rm -rf " + shellQuote(staging) + "; " +
    "mkdir -p " + shellQuote(staging) + " " + shellQuote(binDir) + "; " +
    "tar -xf - -C " + shellQuote(staging) +
    " && chmod +x " + shellQuote(path.posix.join(staging, "bin", "lewis.js")) +
    " || exit 3; " +
    "rm -rf " + shellQuote(distDir) + "; " +
    "mv " + shellQuote(path.posix.join(staging, "dist")) + " " + shellQuote(distDir) +
    " || exit 4; " +
    "mv -f " + shellQuote(path.posix.join(staging, "bin", "lewis.js")) +
    " " + shellQuote(path.posix.join(binDir, "lewis.js")) + " || exit 4; " +
    "mv -f " + shellQuote(path.posix.join(staging, "package.json")) +
    " " + shellQuote(path.posix.join(cliDir, "package.json")) + " || exit 4; " +
    "rm -rf " + shellQuote(staging)
  );
}

/**
 * Launch the remote daemon detached: `nohup <runtime> <shim> --daemon <socket>
 * </dev/null >/dev/null 2>&1 &`. The runtime is passed explicitly instead of
 * relying on the shim's shebang: a host without a system node has no `env
 * node` to resolve, and the managed runtime is the only guaranteed interpreter.
 */
export function buildDaemonStartCommand(
  shimPath: string,
  socketPath: string,
  runtimePath?: string,
): string {
  return (
    "nohup " +
    nodeCommand(runtimePath) +
    " " +
    shellQuote(shimPath) +
    " --daemon " +
    shellQuote(socketPath) +
    " </dev/null >/dev/null 2>&1 &"
  );
}

export function buildDaemonProbeScript(socketPath: string): string {
  return (
    "const s=require('net').connect(" +
    JSON.stringify(socketPath) +
    ");" +
    "s.on('connect',()=>process.exit(0));" +
    "s.on('error',()=>process.exit(1));" +
    "setTimeout(()=>process.exit(1),3000);"
  );
}

export function buildDaemonAliveCommand(
  socketPath: string,
  runtimePath?: string,
): string {
  return nodeCommand(runtimePath) + " -e " + shellQuote(buildDaemonProbeScript(socketPath));
}

/** Kill only the desktop's own daemon (the [l] trick keeps pkill's shell out). */
export function buildKillDaemonCommand(socketPath: string): string {
  const pattern = "[l]ewis.*--daemon.*" + socketPath;
  return "pkill -f " + shellQuote(pattern) + " || true";
}

// ── Run a command on a host (ssh or wsl) ─────────────────────────

export async function hostCommandSpec(
  host: string,
  command: string,
): Promise<{ file: string; args: string[] }> {
  const distro = parseWslHostId(host);
  if (distro) return buildWslExecSpec(distro, command);
  return {
    file: "ssh",
    args: buildSshSpawnArgs(host, await withRemoteLoginShell(host, command)),
  };
}

/** Run one command on host and buffer its output. */
export async function execOnHost(
  host: string,
  command: string,
  options: { timeout?: number; maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  const spec = await hostCommandSpec(host, command);
  const { stdout, stderr } = await execFileAsyncHidden(
    spec.file,
    spec.args,
    options,
  );
  return { stdout: stdout as string, stderr: stderr as string };
}

/**
 * Stream a local stream into a host command's stdin and await its exit code.
 * The push runs without a login shell (pure file transfer — no PATH needed
 * beyond tar), stderr is captured for the error summary.
 */
async function hostStreamCommand(
  host: string,
  command: string,
  input: Readable,
): Promise<void> {
  const distro = parseWslHostId(host);
  const transport = distro ? "wsl.exe" : "ssh";
  const spec = distro
    ? buildWslRawSpec(distro, command)
    : { file: transport, args: buildSshSpawnArgs(host, command) };
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnHidden(spec.file, spec.args, {
        stdio: ["pipe", "ignore", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      input.destroy();
      reject(
        new Error("Failed to start " + transport + ": " + describeError(error)),
      );
      return;
    }
    let stderr = "";
    let settled = false;
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      input.destroy();
      try {
        child.kill();
      } catch {
        // already gone
      }
      reject(new Error(message));
    };
    child.stderr?.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-2048);
    });
    child.once("error", (error) => {
      fail(transport + " transfer failed: " + describeError(error));
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        resolve();
        return;
      }
      fail(
        transport +
          " push failed (code: " +
          code +
          ", signal: " +
          (signal ?? "") +
          (stderr.trim() ? ": " + stderr.trim() : "") +
          ")",
      );
    });
    // EPIPE when the transport dies before consuming all input — the exit
    // handler above already settles the promise.
    child.stdin?.on("error", () => {});
    input.on("error", (error) =>
      fail("Failed to pack the CLI bundle: " + describeError(error)),
    );
    input.pipe(child.stdin!);
  });
}

// ── Managed Node runtime ─────────────────────────────────────────

/**
 * Remote runtime dir: `~/.lewis/runtime/node` (only `bin/node` and the
 * marker are kept — no npm, no headers, nothing the CLI needs). Fixed path
 * with a marker, unlike the versioned local dir: on a POSIX host a running
 * binary can be renamed over, so the .new/.old swap is safe there.
 */
export function remoteRuntimeDir(homeDir: string): string {
  return path.posix.join(homeDir, ".lewis", "runtime", "node");
}

/** The managed `node` binary — what the CLI and every remote script run on. */
export function remoteRuntimeNodePath(homeDir: string): string {
  return path.posix.join(remoteRuntimeDir(homeDir), "bin", "node");
}

/**
 * Decide glibc vs musl on the host. The bare presence of a musl loader is NOT
 * proof of a musl system: Ubuntu/Debian's `musl` + `musl-tools` packages
 * (installed by anyone cross-compiling) drop `/lib/ld-musl-x86_64.so.1` onto a
 * perfectly ordinary glibc machine. `getconf GNU_LIBC_VERSION` is glibc
 * answering about itself (musl's getconf prints nothing), so it is asked first;
 * the loader file is only consulted when getconf cannot answer, and glibc is
 * the default when neither does (macOS, minimal images).
 */
const LIBC_PROBE =
  "if getconf GNU_LIBC_VERSION >/dev/null 2>&1; then echo glibc; " +
  "elif [ -e /lib/ld-musl-x86_64.so.1 ] || [ -e /lib/ld-musl-aarch64.so.1 ]; then echo musl; " +
  "else echo glibc; fi";

/**
 * Probe the host's platform AND the installed runtime marker in one round trip
 * (an ssh round trip is the expensive unit here).
 */
async function probeRuntimeState(
  host: string,
  markerPath: string,
): Promise<{ platform: { os: string; arch: string; libc?: string }; marker: string }> {
  const command =
    `printf '%s\\n' "${HOST_PLATFORM_MARKER} $(uname -s)|$(uname -m)|$(${LIBC_PROBE})"; ` +
    `printf '%s\\n' "${RUNTIME_MARKER_PREFIX} $(cat ${shellQuote(markerPath)} 2>/dev/null)"`;
  const { stdout } = await execOnHost(host, command, {
    timeout: PROBE_TIMEOUT_MS,
  });
  const platform = parseHostPlatform(stripAnsiEscapes(stdout));
  if (!platform) {
    throw new Error(
      "Could not identify the platform of " +
        hostLabel(host) +
        " (uname printed: " +
        (lastMeaningfulLine(stdout) || "nothing") +
        ").",
    );
  }
  return {
    platform,
    marker: parseRuntimeMarker(stripAnsiEscapes(stdout)),
  };
}

/**
 * Download, ship and install the managed runtime, then swap it in. Same
 * .new/.old atomic swap as the CLI bundle: extract into a staging dir, keep
 * only `bin/node`, VERIFY IT RUNS on the host — the sha256 proves the bytes
 * crossed intact, only an exec proves the binary matches the host's libc and
 * CPU — then rename into place. A failed push leaves the previous runtime
 * untouched, so a running daemon keeps working.
 */
async function pushRemoteRuntime(
  host: string,
  homeDir: string,
  platformKey: string,
  onStage?: (stage: StartupStage) => void,
): Promise<void> {
  const target = nodeDistTarget(platformKey);
  // Only reached when the marker does not match, i.e. the download really
  // happens — a warm host never reports this (no false "downloading" text).
  notifyStage(onStage, "downloadingRuntime");
  const archive = await downloadNodeArchive(platformKey);
  notifyStage(onStage, "installingRuntime");
  const runtimeDir = remoteRuntimeDir(homeDir);
  const stagingDir = runtimeDir + ".new";
  const backupDir = runtimeDir + ".old";
  const stagingNode = path.posix.join(stagingDir, "bin", "node");
  const member = path.posix.join(stagingDir, target.member);
  const receive =
    "rm -rf " + shellQuote(stagingDir) + "; " +
    "mkdir -p " + shellQuote(path.posix.join(stagingDir, "bin")) + "; " +
    "tar -xzf - -C " + shellQuote(stagingDir) + " " + shellQuote(target.member) + " || exit 3; " +
    // Bundles built on Windows carry no executable bit; the runtime is exec'd
    // directly, so set it explicitly rather than trusting the archive.
    "chmod +x " + shellQuote(member) + " || exit 4; " +
    "mv " + shellQuote(member) + " " + shellQuote(stagingNode) + " || exit 5; " +
    "rm -rf " + shellQuote(path.posix.join(stagingDir, target.member.split("/")[0]));
  await hostStreamCommand(host, receive, Readable.from([archive]));

  const discard = async () => {
    try {
      await execOnHost(host, "rm -rf " + shellQuote(stagingDir), {
        timeout: PROBE_TIMEOUT_MS,
      });
    } catch {
      // Best effort — a leftover .new is wiped by the next push anyway.
    }
  };

  let versionOutput = "";
  try {
    ({ stdout: versionOutput } = await execOnHost(
      host,
      shellQuote(stagingNode) + " --version",
      { timeout: PROBE_TIMEOUT_MS },
    ));
  } catch (error) {
    await discard();
    throw new Error(
      "The managed Node.js runtime could not run on " +
        hostLabel(host) +
        " (" +
        describeError(error) +
        "). This host platform (" +
        platformKey +
        ") may not be supported.",
    );
  }
  const reported = lastMeaningfulLine(versionOutput);
  if (reported !== "v" + MANAGED_NODE_VERSION) {
    await discard();
    throw new Error(
      "The managed Node.js runtime on " +
        hostLabel(host) +
        " reported " +
        (reported || "no output") +
        " instead of v" +
        MANAGED_NODE_VERSION +
        ".",
    );
  }

  // The marker is written INTO the staging dir before the swap, so a runtime
  // that is installed is always a runtime with a marker — no window where the
  // next connect sees `bin/node` but no marker (and redownloads ~50 MB).
  const finalize =
    "printf '%s' " + shellQuote(runtimeMarker(platformKey)) + " > " +
    shellQuote(path.posix.join(stagingDir, RUNTIME_MARKER_FILE)) + " || exit 6; " +
    "rm -rf " + shellQuote(backupDir) + "; " +
    "mv " + shellQuote(runtimeDir) + " " + shellQuote(backupDir) + " 2>/dev/null || true; " +
    "mv " + shellQuote(stagingDir) + " " + shellQuote(runtimeDir) + " || exit 7; " +
    "rm -rf " + shellQuote(backupDir);
  try {
    await execOnHost(host, finalize, { timeout: PROBE_TIMEOUT_MS });
  } catch (error) {
    await discard();
    throw new Error(
      "Failed to install the managed Node.js runtime on " +
        hostLabel(host) +
        ": " +
        describeError(error),
    );
  }
}

/**
 * Ensure the host has the managed runtime and return the absolute `node` path.
 * One rule for every host kind — SSH remote and WSL distro alike: this is the
 * node that runs the host's one-shot probes, the daemon and the CLI, and what
 * the host itself has is never consulted. A marker matching {pinned version,
 * host platform} short-circuits, so the download happens only on first use,
 * after an upgrade that bumps MANAGED_NODE_VERSION, or when the host platform
 * changed.
 */
export async function ensureRemoteRuntime(
  host: string,
  homeDir: string,
  onStage?: (stage: StartupStage) => void,
): Promise<string> {
  const markerPath = path.posix.join(
    remoteRuntimeDir(homeDir),
    RUNTIME_MARKER_FILE,
  );
  const { platform, marker } = await probeRuntimeState(host, markerPath);
  const platformKey = nodePlatformKey(platform);
  if (marker !== runtimeMarker(platformKey)) {
    await pushRemoteRuntime(host, homeDir, platformKey, onStage);
  }
  return remoteRuntimeNodePath(homeDir);
}

export async function getRemoteHomeDir(host: string): Promise<string> {
  try {
    const { stdout } = await execOnHost(host, "echo $HOME", {
      timeout: PROBE_TIMEOUT_MS,
    });
    const home = lastMeaningfulLine(stdout);
    if (!home || !home.startsWith("/")) {
      throw new Error("unexpected $HOME: '" + home + "'");
    }
    return home;
  } catch (error) {
    throw new Error(
      "Failed to resolve the home directory on " +
        hostLabel(host) +
        ": " +
        describeError(error),
    );
  }
}

async function remoteFilePresent(
  host: string,
  filePath: string,
): Promise<boolean> {
  try {
    await execOnHost(host, "test -f " + shellQuote(filePath), {
      timeout: PROBE_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

// ── CLI bundle sync ──────────────────────────────────────────────

async function probeRemoteBundleSha256(
  host: string,
  homeDir: string,
  runtimePath: string,
): Promise<string | null> {
  try {
    const { stdout } = await execOnHost(
      host,
      buildBundleShaProbeScript(remoteCliRootDir(homeDir), runtimePath),
      { timeout: PROBE_TIMEOUT_MS },
    );
    const hex = lastMeaningfulLine(stdout);
    return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
  } catch {
    return null;
  }
}

async function pushRemoteCliBundle(
  host: string,
  source: LocalCliSource,
  homeDir: string,
): Promise<void> {
  for (const rel of CLI_BUNDLE_FILES) {
    if (!fs.existsSync(path.join(source.dir, rel))) {
      throw new Error(
        "Bundled CLI file is missing (" +
          path.join(source.dir, rel) +
          "). Rebuild the app.",
      );
    }
  }
  const receive = buildPushReceiveCommand(remoteCliRootDir(homeDir));
  // tar's Pack stream is structurally a Readable (pipe/on/destroy).
  const archive = createTarStream(
    { cwd: source.dir, gzip: false, portable: true },
    [...CLI_BUNDLE_FILES],
  ) as unknown as Readable;
  await hostStreamCommand(host, receive, archive);
}

export interface RemoteCliUpToDateResult {
  binaryPath: string;
  upgraded: boolean;
}

function notifyStage(
  reporter: ((stage: StartupStage) => void) | undefined,
  stage: StartupStage,
): void {
  try {
    reporter?.(stage);
  } catch {
    // Report-only — never fatal.
  }
}

/**
 * Ensure the remote CLI copy at ~/.lewis/cli has the same bundle bytes as
 * the local build (content hash, not version string). Returns whether the
 * bundle was replaced (the still-running daemon then executes old code and
 * must be restarted).
 */
export async function ensureRemoteCliUpToDate(
  host: string,
  homeDir: string,
  source: LocalCliSource,
  runtimePath: string,
  onStage?: (stage: StartupStage) => void,
): Promise<RemoteCliUpToDateResult> {
  const binaryPath = remoteCliShimPath(homeDir);
  const current = await probeRemoteBundleSha256(host, homeDir, runtimePath);
  if (current !== null && current === source.bundleSha256) {
    return { binaryPath, upgraded: false };
  }
  notifyStage(onStage, "syncingCli");
  await pushRemoteCliBundle(host, source, homeDir);
  return { binaryPath, upgraded: true };
}

// ── Remote daemon lifecycle ──────────────────────────────────────

/**
 * True when the remote daemon socket exists AND accepts a probe connection.
 * "test -S" cannot tell a live daemon from a stale socket left by a crash, and
 * a stale socket would never be relaunched — probe with node's net.connect,
 * run by the managed runtime (never the host's PATH node).
 */
export async function remoteDaemonAlive(
  host: string,
  socketPath: string,
  runtimePath?: string,
): Promise<boolean> {
  try {
    await execOnHost(host, buildDaemonAliveCommand(socketPath, runtimePath), {
      timeout: PROBE_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}

/** Launch the remote daemon detached (nohup) so ssh/wsl can return at once. */
export async function startRemoteDaemon(
  host: string,
  binaryPath: string,
  socketPath: string,
  runtimePath?: string,
): Promise<void> {
  await execOnHost(
    host,
    buildDaemonStartCommand(binaryPath, socketPath, runtimePath),
    { timeout: PROBE_TIMEOUT_MS },
  );
}

export async function waitForRemoteDaemon(
  host: string,
  socketPath: string,
  runtimePath?: string,
): Promise<void> {
  const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await remoteDaemonAlive(host, socketPath, runtimePath)) return;
    await new Promise((resolve) =>
      setTimeout(resolve, DAEMON_POLL_INTERVAL_MS),
    );
  }
  throw new Error(
    "Timed out waiting for the lewis daemon on " +
      hostLabel(host) +
      " to start (" +
      socketPath +
      ")",
  );
}

export async function waitForRemoteDaemonExit(
  host: string,
  socketPath: string,
  runtimePath?: string,
): Promise<void> {
  const deadline = Date.now() + DAEMON_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!(await remoteDaemonAlive(host, socketPath, runtimePath))) return;
    await new Promise((resolve) =>
      setTimeout(resolve, DAEMON_POLL_INTERVAL_MS),
    );
  }
  throw new Error(
    "The lewis daemon on " + hostLabel(host) + " did not exit (" + socketPath + ")",
  );
}

/**
 * Ensure a lewis daemon backed by THIS app's bundled CLI is running on host
 * (ssh host or WSL distro). Returns the remote socket path plus the managed
 * runtime's `node` path, which the caller needs again to start the WSL
 * bridge. A host without Node.js is fine: the managed runtime is fetched on
 * first use.
 *
 * CLI sync failures do not fail the whole connection when an earlier
 * installation still works: surface a notice and reuse/launch whatever is
 * there.
 */
export async function ensureRemoteDaemon(
  host: string,
  onNotice?: (message: string) => void,
  onStage?: (stage: StartupStage) => void,
): Promise<{ socketPath: string; runtimePath: string }> {
  notifyStage(onStage, "checkingEnvironment");
  const homeDir = await getRemoteHomeDir(host);
  const socketPath = remoteDaemonSocketPath(homeDir);
  const source = resolveLocalCliSource();
  const runtimePath = await ensureRemoteRuntime(host, homeDir, onStage);

  let upgraded = false;
  let syncError: string | null = null;
  try {
    const info = await ensureRemoteCliUpToDate(
      host,
      homeDir,
      source,
      runtimePath,
      onStage,
    );
    upgraded = info.upgraded;
  } catch (error) {
    syncError = describeError(error);
    onNotice?.(
      "Failed to sync the remote lewis CLI: " +
        syncError +
        ". An existing installation will be used if present; reconnect later to retry.",
    );
  }

  if (upgraded) {
    // The running daemon executes pre-sync code — restart it so the sync takes
    // effect. That is the host's shared daemon (same socket its CLI/Feishu use),
    // exactly like a local restart.
    try {
      await execOnHost(host, buildKillDaemonCommand(socketPath), {
        timeout: PROBE_TIMEOUT_MS,
      });
      await waitForRemoteDaemonExit(host, socketPath, runtimePath);
    } catch (error) {
      console.warn(
        "[remoteHosts] failed to stop the old daemon on " + host + ":",
        error,
      );
    }
  }

  if (await remoteDaemonAlive(host, socketPath, runtimePath)) {
    return { socketPath, runtimePath };
  }

  const binaryPath = remoteCliShimPath(homeDir);
  if (!(await remoteFilePresent(host, binaryPath))) {
    throw new Error(
      "The lewis CLI is not installed on " +
        hostLabel(host) +
        " and syncing it failed" +
        (syncError ? ": " + syncError : "") +
        ". Check the host and try again.",
    );
  }
  await startRemoteDaemon(host, binaryPath, socketPath, runtimePath);
  await waitForRemoteDaemon(host, socketPath, runtimePath);
  return { socketPath, runtimePath };
}

// ── Local endpoint proxy (what DaemonTransport connects to) ──────

export interface LocalEndpointProxy {
  /** Socket path (POSIX) or named pipe path (Windows) for DaemonTransport. */
  socketPath: string;
  close: () => void;
}

function listenEndpoint(endpointPath: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    if (process.platform !== "win32") {
      try {
        fs.unlinkSync(endpointPath);
      } catch {
        // no stale endpoint
      }
    }
    const server = net.createServer();
    server.once("error", reject);
    server.listen(endpointPath, () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });
}

function unlinkEndpoint(endpointPath: string): void {
  if (process.platform === "win32") return;
  try {
    fs.unlinkSync(endpointPath);
  } catch {
    // already gone
  }
}

async function allocateLoopbackPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

/** Local endpoint proxy relaying each connection to a loopback TCP port. */
export async function startTcpEndpointProxy(
  endpointPath: string,
  port: number,
): Promise<LocalEndpointProxy> {
  const server = await listenEndpoint(endpointPath);
  const sockets = new Set<net.Socket>();
  server.on("connection", (client) => {
    sockets.add(client);
    const upstream = net.createConnection({ host: "127.0.0.1", port });
    const dropBoth = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", dropBoth);
    upstream.on("error", dropBoth);
    client.on("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.on("close", () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
  return {
    socketPath: endpointPath,
    close: () => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      server.close();
      unlinkEndpoint(endpointPath);
    },
  };
}

/**
 * Local endpoint proxy for a WSL distro: every accepted desktop connection
 * spawns wsl.exe running an inline node bridge that pipes stdio to the daemon
 * socket inside the distro.
 */
export async function startWslEndpointProxy(
  host: string,
  remoteSocketPath: string,
  runtimePath?: string,
): Promise<LocalEndpointProxy> {
  const distro = parseWslHostId(host);
  if (!distro) throw new Error("Not a WSL host: " + host);
  const endpointPath = localDaemonEndpointPath(host);
  const server = await listenEndpoint(endpointPath);
  const sockets = new Set<net.Socket>();
  const children = new Set<ChildProcess>();
  server.on("connection", (client) => {
    sockets.add(client);
    const spec = buildWslBridgeSpec(distro, remoteSocketPath, runtimePath);
    let child: ChildProcess;
    try {
      child = spawnHidden(spec.file, spec.args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      sockets.delete(client);
      client.destroy();
      return;
    }
    children.add(child);
    const dropBoth = () => {
      client.destroy();
      try {
        child.kill();
      } catch {
        // already gone
      }
    };
    client.on("error", dropBoth);
    client.on("close", () => {
      sockets.delete(client);
      try {
        child.stdin?.end();
      } catch {
        // already closed
      }
    });
    child.on("error", dropBoth);
    child.on("exit", () => {
      children.delete(child);
      client.destroy();
    });
    child.stdin?.on("error", () => {});
    child.stderr?.on("data", () => {});
    client.pipe(child.stdin!);
    child.stdout!.pipe(client);
  });
  return {
    socketPath: endpointPath,
    close: () => {
      for (const client of sockets) client.destroy();
      sockets.clear();
      for (const child of children) {
        try {
          child.kill();
        } catch {
          // already gone
        }
      }
      children.clear();
      server.close();
      unlinkEndpoint(endpointPath);
    },
  };
}

// ── Connecting to a remote daemon endpoint ───────────────────────

/**
 * Open the local endpoint the desktop's DaemonTransport will connect to for
 * a remote host. The returned close() tears down tunnel/proxy/endpoint.
 */
export async function connectRemoteDaemon(
  host: string,
  remoteSocketPath: string,
  runtimePath?: string,
): Promise<LocalEndpointProxy> {
  if (parseWslHostId(host)) {
    return startWslEndpointProxy(host, remoteSocketPath, runtimePath);
  }
  if (process.platform === "win32") {
    return connectSshDaemonTcp(host, remoteSocketPath);
  }
  return connectSshDaemonSocket(host, remoteSocketPath);
}

function spawnTunnel(
  host: string,
  localForward: string,
  remoteSocketPath: string,
): { tunnel: ChildProcess; stderrText: () => string } {
  const tunnel = spawnHidden(
    "ssh",
    buildSshTunnelArgs(host, localForward, remoteSocketPath),
    {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    },
  );
  let tunnelStderr = "";
  tunnel.stderr?.on("data", (data: Buffer) => {
    tunnelStderr = (tunnelStderr + data.toString()).slice(-1024);
  });
  return {
    tunnel,
    stderrText: () => tunnelStderr.trim(),
  };
}

/**
 * POSIX ssh: forward the remote daemon socket to a local unix socket via
 * ssh -N -L. The probe connection closes right away — LewisDaemonClient opens
 * its own connection through the same local endpoint.
 */
export async function connectSshDaemonSocket(
  host: string,
  remoteSocketPath: string,
): Promise<LocalEndpointProxy> {
  const localSocket = localDaemonEndpointPath(host);
  try {
    fs.unlinkSync(localSocket);
  } catch {
    // no stale local socket
  }
  const { tunnel, stderrText } = spawnTunnel(host, localSocket, remoteSocketPath);
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      tunnel.once("exit", (code, signal) =>
        fail(
          new Error(
            "ssh tunnel exited (code: " +
              code +
              ", signal: " +
              signal +
              (stderrText() ? ": " + stderrText() : "") +
              ")",
          ),
        ),
      );
      tunnel.once("error", (error) =>
        fail(new Error("Failed to start ssh tunnel: " + describeError(error))),
      );
      const deadline = Date.now() + TUNNEL_READY_TIMEOUT_MS;
      const attempt = () => {
        if (settled) return;
        if (Date.now() >= deadline) {
          fail(
            new Error("Local tunnel socket did not become ready (" + localSocket + ")"),
          );
          return;
        }
        if (!fs.existsSync(localSocket)) {
          setTimeout(attempt, 100);
          return;
        }
        const sock = net.createConnection(localSocket);
        sock.once("connect", () => {
          sock.destroy();
          settled = true;
          resolve();
        });
        sock.once("error", () => {
          sock.destroy();
          setTimeout(attempt, 100);
        });
      };
      attempt();
    });
  } catch (error) {
    try {
      tunnel.kill();
    } catch {
      // already gone
    }
    unlinkEndpoint(localSocket);
    throw new Error(
      "Cannot connect to the lewis daemon on " +
        hostLabel(host) +
        ": " +
        describeError(error),
    );
  }
  return {
    socketPath: localSocket,
    close: () => {
      try {
        tunnel.kill();
      } catch {
        // already gone
      }
      unlinkEndpoint(localSocket);
    },
  };
}

/**
 * Windows ssh: OpenSSH cannot bind a local unix socket for -L, so forward the
 * remote daemon socket to 127.0.0.1:<port> and expose a local named pipe
 * endpoint proxy that relays into that port.
 */
export async function connectSshDaemonTcp(
  host: string,
  remoteSocketPath: string,
): Promise<LocalEndpointProxy> {
  const port = await allocateLoopbackPort();
  const { tunnel, stderrText } = spawnTunnel(
    host,
    "127.0.0.1:" + port,
    remoteSocketPath,
  );
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      tunnel.once("exit", (code, signal) =>
        fail(
          new Error(
            "ssh tunnel exited (code: " +
              code +
              ", signal: " +
              signal +
              (stderrText() ? ": " + stderrText() : "") +
              ")",
          ),
        ),
      );
      tunnel.once("error", (error) =>
        fail(new Error("Failed to start ssh tunnel: " + describeError(error))),
      );
      const deadline = Date.now() + TUNNEL_READY_TIMEOUT_MS;
      const attempt = () => {
        if (settled) return;
        if (Date.now() >= deadline) {
          fail(
            new Error("Local tunnel port did not become ready (127.0.0.1:" + port + ")"),
          );
          return;
        }
        const sock = net.createConnection({ host: "127.0.0.1", port });
        sock.once("connect", () => {
          sock.destroy();
          settled = true;
          resolve();
        });
        sock.once("error", () => {
          sock.destroy();
          setTimeout(attempt, 100);
        });
      };
      attempt();
    });
    const proxy = await startTcpEndpointProxy(localDaemonEndpointPath(host), port);
    return {
      socketPath: proxy.socketPath,
      close: () => {
        proxy.close();
        try {
          tunnel.kill();
        } catch {
          // already gone
        }
      },
    };
  } catch (error) {
    try {
      tunnel.kill();
    } catch {
      // already gone
    }
    throw new Error(
      "Cannot connect to the lewis daemon on " +
        hostLabel(host) +
        ": " +
        describeError(error),
    );
  }
}

// ── Remote file read (file panel / preview source) ───────────────

export const REMOTE_FILE_MAX_LINES = 2000;
export const REMOTE_FILE_MAX_BYTES = 2 * 1024 * 1024;
export const REMOTE_FILE_MARKER = "LEWIS_REMOTE_FILE_V1";

export interface RemoteFileReadResult {
  type: "text" | "image" | "binary";
  /** Lowercased mime type of the remote file (e.g. text/plain, image/png). */
  mime: string;
  /** Full-file line count (text only; undefined when unreadable). */
  totalLines?: number;
  /** True when the payload was truncated to REMOTE_FILE_MAX_* (text only). */
  truncated?: boolean;
  /** base64-encoded text content (text only). */
  contentBase64?: string;
  /** ready-to-render data URL of an image (image only). */
  imageBase64?: string;
}

/**
 * POSIX shell command that reads remotePath for the file panel: reports mime
 * via file (with multiple flag fallbacks and an extension map), inlines
 * images as base64, NUL-detects binaries in the first 8 KB, caps text at
 * 2 MB / 2000 lines, and emits a fixed-position header + one base64 line.
 * Exit codes: 3 = missing, 4 = unreadable.
 */
export function buildReadRemoteFileCommand(remotePath: string): string {
  // NOTE: "$" + "{p#'~'}" keeps the shell parameter expansion out of TS
  // template literals in this file's tests / tooling.
  const expandHome =
    "case \"$p\" in '~') p=\"$HOME\";; '~/'*) p=\"$HOME" +
    "$" +
    "{p#'~'}" +
    "\";; esac; ";
  return (
    "p=" + shellQuote(remotePath) + "; " +
    expandHome +
    "test -f \"$p\" || { echo 'File not found' >&2; exit 3; }; " +
    "test -r \"$p\" || { echo 'File not readable' >&2; exit 4; }; " +
    "mime=$(file -b --mime-type \"$p\" 2>/dev/null | head -1 | tr -d ' \\r\\n'); " +
    "[ -z \"$mime\" ] && mime=$(file -b -I \"$p\" 2>/dev/null | head -1 | tr -d ' \\r\\n'); " +
    "[ -z \"$mime\" ] && mime=$(file -b -i \"$p\" 2>/dev/null | head -1 | tr -d ' \\r\\n'); " +
    "mime=$(printf '%s' \"$mime\" | cut -d';' -f1); " +
    "mime=$(printf '%s' \"$mime\" | tr 'A-Z' 'a-z'); " +
    "if [ -z \"$mime\" ]; then case \"$p\" in " +
    "*.png|*.PNG) mime=image/png;; " +
    "*.jpg|*.JPG|*.jpeg|*.JPEG) mime=image/jpeg;; " +
    "*.gif|*.GIF) mime=image/gif;; " +
    "*.webp|*.WEBP) mime=image/webp;; " +
    "*.bmp|*.BMP) mime=image/bmp;; " +
    "*.ico|*.ICO) mime=image/x-icon;; " +
    "*.svg|*.SVG) mime=image/svg+xml;; esac; fi; " +
    "case \"$mime\" in image/*) " +
    "printf '" + REMOTE_FILE_MARKER + "\\ntype=image\\nmime=%s\\ntotal=-\\ntruncated=-\\n%s\\n' " +
    "\"$mime\" \"$(base64 \"$p\" | tr -d '\\n')\"; exit 0;; esac; " +
    "prefix=$(head -c 8192 \"$p\" | wc -c | tr -d ' '); " +
    "nul=$(head -c 8192 \"$p\" | LC_ALL=C tr -d '\\000' | wc -c | tr -d ' '); " +
    "if [ \"$nul\" -lt \"$prefix\" ]; then " +
    "printf '" + REMOTE_FILE_MARKER + "\\ntype=binary\\nmime=%s\\ntotal=-\\ntruncated=-\\n\\n' \"$mime\"; exit 0; fi; " +
    "total=$(awk 'END { print NR }' \"$p\" | tr -d ' '); " +
    "content=$(head -c " + REMOTE_FILE_MAX_BYTES + " \"$p\" | head -n " + REMOTE_FILE_MAX_LINES + "); " +
    "outbytes=$(printf '%s' \"$content\" | wc -c | tr -d ' '); " +
    "if [ \"$outbytes\" -ge " + REMOTE_FILE_MAX_BYTES + " ] || [ \"$total\" -gt " + REMOTE_FILE_MAX_LINES + " ]; then truncated=1; else truncated=0; fi; " +
    "printf '" + REMOTE_FILE_MARKER + "\\ntype=text\\nmime=%s\\ntotal=%s\\ntruncated=%s\\n%s\\n' " +
    "\"$mime\" \"$total\" \"$truncated\" \"$(printf '%s' \"$content\" | base64 | tr -d '\\n')\""
  );
}

/** Parse the fixed-position header + base64 payload printed by the command. */
export function parseRemoteFileOutput(stdout: string): RemoteFileReadResult {
  const all = stripAnsiEscapes(stdout).split("\n");
  // The login shell's banner/motd precedes the payload — locate the header
  // instead of assuming line 0.
  const start = all.indexOf(REMOTE_FILE_MARKER);
  if (start < 0) {
    throw new Error("Unrecognized response while reading the remote file");
  }
  const lines = all.slice(start);
  const type = (lines[1] ?? "").replace(/^type=/, "");
  const mime = (lines[2] ?? "").replace(/^mime=/, "");
  const totalLines = Number((lines[3] ?? "").replace(/^total=/, ""));
  const truncated = lines[4] === "truncated=1";
  const payload = lines
    .slice(5)
    .join("\n")
    .replace(/\s+$/, "");
  if (type === "image") {
    return { type: "image", mime, imageBase64: "data:" + mime + ";base64," + payload };
  }
  if (type === "binary") return { type: "binary", mime };
  if (type !== "text") {
    throw new Error("Unrecognized response while reading the remote file");
  }
  return {
    type: "text",
    mime,
    totalLines: Number.isFinite(totalLines) ? totalLines : undefined,
    truncated,
    contentBase64: payload,
  };
}

/**
 * Read a remote file for the file panel (text <= 2 MB / 2000 lines, images
 * inlined, binaries flagged). Throws MissingPathError when the file is gone
 * so the panel can mark the tab unavailable instead of reporting an error.
 */
export async function readRemoteFile(
  host: string,
  remotePath: string,
): Promise<RemoteFileReadResult> {
  const command = buildReadRemoteFileCommand(remotePath);
  try {
    const { stdout } = await execOnHost(host, command, {
      timeout: REMOTE_FILE_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    });
    return parseRemoteFileOutput(stdout);
  } catch (error) {
    const e = error as { code?: unknown };
    if (e.code === 3) throw new MissingPathError("Remote file not found: " + remotePath);
    if (e.code === 4) throw new Error("Remote file is not readable: " + remotePath);
    throw new Error("Failed to read remote file: " + describeError(error));
  }
}
