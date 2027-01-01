/**
 * WSL distro hosts (S5).
 *
 * A distro is the Linux environment inside this Windows machine, so its host
 * identity, POSIX paths and CLI provisioning semantics match an SSH remote —
 * but the transport is local: the desktop reaches the distro's lewis daemon
 * through a local socket endpoint (unix socket on POSIX, named pipe on
 * Windows) whose every connection spawns a small node bridge through
 * wsl.exe. No ssh, no tunnel; sessions die with the desktop app.
 *
 * Host id: "wsl:<distro>". "local" is the local sentinel and SSH hosts are
 * connection ids, so the three never collide.
 */

import { spawnHidden } from "@lewis617/lewis/host";
import * as fs from "fs";
import * as path from "path";
import { shellQuote } from "./sshHosts";

/** Hard timeout for "wsl.exe --list --verbose" (normally a few hundred ms). */
const WSL_PROBE_TIMEOUT_MS = 10_000;
const WSL_PROBE_MAX_BUFFER = 8 * 1024 * 1024;
const WSL_HOST_PREFIX = "wsl:";

export interface WslDistro {
  name: string;
  /** WSL version (1 or 2). Only 2 works: the session runs a Linux daemon inside. */
  version: number;
  isDefault: boolean;
  running: boolean;
}

/** WSL only exists on Windows; elsewhere the WSL entries never show up. */
export function isWslSupportedPlatform(): boolean {
  return process.platform === "win32";
}

export function wslHostId(distro: string): string {
  return WSL_HOST_PREFIX + distro;
}

/** "wsl:Ubuntu" -> "Ubuntu"; null when the host is not a WSL host. */
export function parseWslHostId(host: string): string | null {
  if (!host.startsWith(WSL_HOST_PREFIX)) return null;
  const distro = host.slice(WSL_HOST_PREFIX.length);
  return distro ? distro : null;
}

export function isWslHost(host: string): boolean {
  return parseWslHostId(host) !== null;
}

/**
 * Absolute path to wsl.exe. The System32 copy is usually on PATH, but a GUI
 * app's inherited PATH is not always complete, so prefer the absolute path and
 * fall back to the bare name (Store-installed WSL).
 */
export function wslExePath(): string {
  const root =
    process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
  const absolute = path.win32.join(root, "System32", "wsl.exe");
  try {
    return fs.existsSync(absolute) ? absolute : "wsl.exe";
  } catch {
    return "wsl.exe";
  }
}

/**
 * Decode wsl.exe output: UTF-16LE by default (BOM FF FE, or a NUL in every
 * ASCII high byte), UTF-8 when WSL_UTF8=1 is honoured. Both must decode — a
 * mis-decoded list is an empty list, indistinguishable from "no WSL".
 */
export function decodeWslOutput(buf: Buffer): string {
  const utf16 =
    (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) || buf.includes(0);
  return buf.toString(utf16 ? "utf16le" : "utf8").replace(/^\uFEFF/, "");
}

/**
 * Parse "wsl.exe --list --verbose":
 *
 *   NAME            STATE           VERSION
 * * Ubuntu-24.04    Running         2
 *   Debian          Stopped         2
 *
 * NAME may contain spaces, STATE is one word, VERSION is digits — the last two
 * whitespace-separated tokens are STATE and VERSION, the rest is the name.
 */
export function parseWslDistroList(text: string): WslDistro[] {
  const distros: WslDistro[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/\0/g, "").trimEnd();
    if (!line.trim()) continue;
    const match = /^\s*(\*)?\s*(.*?)\s+(\S+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    const name = match[2].trim();
    const version = Number(match[4]);
    if (!name || !Number.isFinite(version)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    distros.push({
      name,
      version,
      isDefault: match[1] === "*",
      running: /^running$/i.test(match[3]),
    });
  }
  return distros;
}

function runWslRaw(args: string[]): Promise<{ code: number; stdout: Buffer }> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnHidden(wslExePath(), args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, WSL_UTF8: "1" },
      });
    } catch (error) {
      reject(error);
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child?.kill();
      reject(new Error("wsl.exe timed out"));
    }, WSL_PROBE_TIMEOUT_MS);
    child.stdout?.on("data", (data: Buffer) => {
      if (bytes < WSL_PROBE_MAX_BUFFER) chunks.push(data);
      bytes += data.length;
    });
    child.stderr?.on("data", () => {});
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: Buffer.concat(chunks) });
    });
  });
}

/**
 * Enumerate this machine's distros. Any failure (WSL missing, service down,
 * old wsl.exe without --verbose) yields [] — the picker then shows no WSL
 * group at all, which is what a machine without WSL looks like.
 */
export async function listWslDistros(): Promise<WslDistro[]> {
  if (!isWslSupportedPlatform()) return [];
  try {
    const { code, stdout } = await runWslRaw(["--list", "--verbose"]);
    if (code !== 0) return [];
    return parseWslDistroList(decodeWslOutput(stdout));
  } catch {
    return [];
  }
}

/**
 * Preflight before a session: the list is the single source of truth for
 * "installed" and "is it WSL 2".
 */
export async function assertWslDistroReady(distro: string): Promise<WslDistro> {
  const distros = await listWslDistros();
  if (distros.length === 0) {
    throw new Error(
      "No WSL distro detected. If WSL is not installed, run " +
        "'wsl --install' as administrator and reboot; otherwise check " +
        "'wsl --status'.",
    );
  }
  const wanted = distro.toLowerCase();
  const target = distros.find((d) => d.name.toLowerCase() === wanted);
  if (!target) {
    throw new Error(
      "WSL distro '" +
        distro +
        "' does not exist. Run 'wsl --list' to see installed distros.",
    );
  }
  if (target.version !== 2) {
    throw new Error(
      "WSL distro '" +
        distro +
        "' is WSL 1. Sessions need WSL 2 (Linux binaries) — run " +
        "'wsl --set-version " +
        distro +
        " 2' first.",
    );
  }
  return target;
}

/** Per-distro login shell, probed once and reused (mirrors the ssh path). */
const wslShellCache = new Map<string, Promise<string>>();

/** Test-only: drop the per-distro login shell cache. */
export function resetWslShellCache(): void {
  wslShellCache.clear();
}

/**
 * The distro user's login shell, probed with a plain sh -c. Every command then
 * runs under it with -lic so the user's environment (PATH, proxies, rc files)
 * is what the command sees.
 */
export function getWslLoginShell(distro: string): Promise<string> {
  let cached = wslShellCache.get(distro);
  if (!cached) {
    cached = runWslRaw(["-d", distro, "-e", "sh", "-c", 'printf %s "$SHELL"'])
      .then(({ stdout }) => decodeWslOutput(stdout).trim() || "/bin/sh")
      .catch(() => "/bin/sh");
    wslShellCache.set(distro, cached);
  }
  return cached;
}

export interface WslExecSpec {
  file: string;
  args: string[];
}

/** wsl.exe -d <distro> -e <login shell> -lic '<command>'. */
export async function buildWslExecSpec(
  distro: string,
  command: string,
): Promise<WslExecSpec> {
  const shell = await getWslLoginShell(distro);
  return {
    file: wslExePath(),
    args: ["-d", distro, "-e", shell, "-lic", command],
  };
}

/**
 * Spawn spec for a command run by sh (no login shell): pure file transfers need
 * no PATH, and login shell rc noise would only pollute stderr.
 */
export function buildWslRawSpec(distro: string, command: string): WslExecSpec {
  return {
    file: wslExePath(),
    args: ["-d", distro, "-e", "sh", "-c", command],
  };
}

/**
 * Inline node bridge for one proxied connection: connects to the daemon socket
 * inside the distro and pipes the wsl.exe stdio channel to it. The desktop's
 * local endpoint proxy spawns this once per incoming socket connection.
 */
export const WSL_BRIDGE_SCRIPT =
  "const net=require('net');" +
  "const s=net.connect(process.argv[1]);" +
  "s.on('error',()=>process.exit(1));" +
  "process.stdin.pipe(s);s.pipe(process.stdout);" +
  "s.on('close',()=>process.exit(0));";

/**
 * Spawn spec for one bridge connection to the distro daemon socket. The bridge
 * runs on the managed runtime's absolute `node` path (passed by the caller);
 * the bare `node` default only keeps the spec valid when no runtime is known.
 */
export function buildWslBridgeSpec(
  distro: string,
  remoteSocketPath: string,
  runtimePath?: string,
): WslExecSpec {
  return {
    file: wslExePath(),
    args: [
      "-d",
      distro,
      "-e",
      runtimePath ?? "node",
      "-e",
      WSL_BRIDGE_SCRIPT,
      remoteSocketPath,
    ],
  };
}

/**
 * Windows-side view of a distro path (\\wsl.localhost\<distro>\<path>), used
 * where a Windows API needs a path ("open in system"). Returns null for
 * anything that is not an absolute POSIX path.
 */
export function wslUncPath(distro: string, posixPath: string): string | null {
  if (!posixPath.startsWith("/")) return null;
  if (posixPath.includes("\0") || posixPath.includes("\\")) return null;
  const segments = posixPath.split("/").slice(1);
  if (segments.some((s) => s === "..")) return null;
  return "\\\\wsl.localhost\\" + distro + posixPath.replace(/\//g, "\\");
}

/** Unused re-export guard: shellQuote is kept here for callers building WSL commands. */
export { shellQuote };
