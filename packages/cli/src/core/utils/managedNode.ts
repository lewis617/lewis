/**
 * Managed Node.js runtime — the node lewis runs itself on when the process
 * hosting it is not a plain node.
 *
 * The desktop app's main process is Electron: `process.execPath` is the
 * installed app binary, and a resident daemon spawned through it keeps that exe
 * — and with it the install directory — locked for its whole life (on Windows
 * electron-builder cannot replace the install dir while it is in use). Running
 * the daemon on Electron with `ELECTRON_RUN_AS_NODE=1` has the same problem,
 * so the answer is to carry our own node instead of borrowing the host's:
 * download the official Node.js distribution for this platform from the npm
 * mirror, verify it against the mirror's SHASUMS256.txt, extract only the node
 * binary, confirm it actually runs, and keep it under `~/.lewis/runtime`.
 *
 * The remote side (packages/desktop/src/main/remoteHosts.ts) uses the same
 * pinned version, mirror, checksum list and marker — it just installs on the
 * host over ssh/wsl instead of locally.
 *
 * Nothing here consults a node on PATH: a machine with (or without) a system
 * node resolves to the same runtime, so behaviour is reproducible across
 * machines and a host upgrade cannot change which node runs lewis.
 */
import { execFileSyncHidden } from "./execFileHidden.js";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";

/**
 * The Node version lewis ships. Pinned, not "latest >= 22": the runtime must be
 * reproducible across machines and reinstalls, and an existing install at this
 * version is reused as-is. Bumping this constant is the only way an installed
 * runtime gets replaced.
 */
export const MANAGED_NODE_VERSION = "22.14.0";

/** Base URL of the Node.js distribution mirror (`<base>/v<version>/<file>`). */
const DEFAULT_NODE_MIRROR = "https://registry.npmmirror.com/-/binary/node";

/** Env override: point every download at an internal mirror. */
export const NODE_MIRROR_ENV = "LEWIS_NODE_MIRROR";

/** Records the installed runtime's {version, platform} next to the binary. */
export const RUNTIME_MARKER_FILE = ".lewis-runtime.json";

/** A Node archive is ~30-50 MB — slow links need far more headroom than a probe. */
export const RUNTIME_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;

/** Markers the remote probe prints ahead of its payloads (located by name). */
export const HOST_PLATFORM_MARKER = "LEWIS_HOST_PLATFORM_V1";
export const RUNTIME_MARKER_PREFIX = "LEWIS_RUNTIME_MARKER_V1";

/** Base URL the Node archives come from, without a trailing slash. */
export function nodeMirrorBase(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[NODE_MIRROR_ENV]?.trim();
  return (override || DEFAULT_NODE_MIRROR).replace(/\/+$/, "");
}

export interface HostPlatform {
  /** `uname -s` verbatim (e.g. Linux, Darwin) or Node's `process.platform`. */
  os: string;
  /** `uname -m` verbatim (e.g. x86_64, aarch64) or Node's `process.arch`. */
  arch: string;
  /** `musl` when the host links musl (Alpine), else `glibc`. */
  libc?: string;
}

/**
 * Map a host's platform onto Node's official dist key (`linux-x64`,
 * `darwin-arm64`, `win-x64` …). Accepts both `uname` spellings (remote hosts)
 * and Node's own `process.platform`/`process.arch` (local).
 *
 * Only the four targets per OS exist; anything else gets an actionable error
 * rather than a download that cannot work. musl is called out specifically
 * because the official dist has NO musl build at all, so an Alpine host cannot
 * be served by a download and a silent glibc fallback would only die later at
 * exec with a cryptic dynamic-loader error.
 */
export function nodePlatformKey(platform: HostPlatform): string {
  const os = platform.os.trim().toLowerCase();
  const osName =
    os === "win32" || os === "windows" || os === "win"
      ? "win"
      : os === "darwin" || os === "macos"
        ? "darwin"
        : os === "linux"
          ? "linux"
          : "";
  const rawArch = platform.arch.trim().toLowerCase();
  const arch =
    rawArch === "x64" || rawArch === "x86_64" || rawArch === "amd64"
      ? "x64"
      : rawArch === "arm64" || rawArch === "aarch64"
        ? "arm64"
        : rawArch;
  if (!osName || (arch !== "x64" && arch !== "arm64")) {
    throw new Error(
      "Unsupported platform (" +
        platform.os +
        " " +
        platform.arch +
        "): cannot fetch a managed Node.js runtime. Supported targets: linux, darwin and win32 on x64 and arm64.",
    );
  }
  if (platform.libc === "musl") {
    throw new Error(
      "Unsupported musl libc on " +
        platform.os +
        " (" +
        platform.arch +
        "): the official Node.js distribution has no musl build, so the managed runtime cannot be installed automatically. Use a glibc distribution instead.",
    );
  }
  return osName + "-" + arch;
}

export interface NodeDistTarget {
  /** Archive name on the mirror (e.g. node-v22.14.0-linux-x64.tar.gz). */
  file: string;
  /** Member inside the archive that becomes the managed node binary. */
  member: string;
}

/**
 * Official Node distribution layout per platform: POSIX ships
 * `<top>/bin/node` in a `.tar.gz` (`.tar.xz` is smaller but neither macOS
 * nor a bare ssh host is guaranteed to have `xz`), Windows ships
 * `<top>/node.exe` in a `.zip`.
 */
export function nodeDistTarget(platformKey: string): NodeDistTarget {
  const top = "node-v" + MANAGED_NODE_VERSION + "-" + platformKey;
  if (platformKey.startsWith("win-")) {
    return { file: top + ".zip", member: top + "/node.exe" };
  }
  return { file: top + ".tar.gz", member: top + "/bin/node" };
}

/** Marker body written after a successful install; compared verbatim. */
export function runtimeMarker(platformKey: string): string {
  return JSON.stringify({
    version: MANAGED_NODE_VERSION,
    platform: platformKey,
  });
}

/** sha256 for `file` from an official `SHASUMS256.txt` body. */
export function parseSha256Sums(text: string, file: string): string {
  for (const raw of text.split("\n")) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(raw.trim());
    if (match && match[2].trim() === file) return match[1];
  }
  throw new Error(
    "The mirror's SHASUMS256.txt has no checksum for " + file + ".",
  );
}

export interface DownloadNodeOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

async function fetchMirror(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<Buffer> {
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error("HTTP " + response.status + " " + response.statusText);
  }
  return Buffer.from(await response.arrayBuffer());
}

function describeCause(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function runtimeDownloadError(
  url: string,
  env: NodeJS.ProcessEnv,
  cause: unknown,
): Error {
  return new Error(
    "Failed to download the managed Node.js runtime: " +
      describeCause(cause) +
      ". URL " +
      url +
      "; if this network cannot reach the default mirror, point " +
      NODE_MIRROR_ENV +
      " at an internal mirror (current " +
      nodeMirrorBase(env) +
      ") and retry.",
  );
}

/**
 * Download the pinned Node archive and verify it against the mirror's own
 * checksum list. The bytes cross a network and are then executed, so an
 * unverified download is not acceptable — and SHASUMS256.txt is served next to
 * the archive, so the real hash is always available.
 */
export async function downloadNodeArchive(
  platformKey: string,
  options: DownloadNodeOptions = {},
): Promise<Buffer> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? RUNTIME_DOWNLOAD_TIMEOUT_MS;
  const base = nodeMirrorBase(env) + "/v" + MANAGED_NODE_VERSION;
  const target = nodeDistTarget(platformKey);
  const sumsUrl = base + "/SHASUMS256.txt";
  const archiveUrl = base + "/" + target.file;
  let sums = "";
  try {
    sums = (await fetchMirror(sumsUrl, fetchImpl, timeoutMs)).toString("utf8");
  } catch (error) {
    throw runtimeDownloadError(sumsUrl, env, error);
  }
  let expected = "";
  try {
    expected = parseSha256Sums(sums, target.file);
  } catch (error) {
    throw new Error(
      describeCause(error) + " Mirrors: " + sumsUrl + " try " + NODE_MIRROR_ENV + ".",
    );
  }
  let archive: Buffer;
  try {
    archive = await fetchMirror(archiveUrl, fetchImpl, timeoutMs);
  } catch (error) {
    throw runtimeDownloadError(archiveUrl, env, error);
  }
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) {
    throw new Error(
      "Managed Node.js runtime checksum mismatch (" +
        target.file +
        "): expected sha256 " +
        expected +
        ", got " +
        actual +
        ". Check the mirror integrity (" +
        archiveUrl +
        ").",
    );
  }
  return archive;
}

/** Read a NUL-terminated (or full-length) utf8 field out of a tar header. */
function readTarField(block: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const limit = offset + length;
  while (end < limit && block[end] !== 0) end++;
  return Buffer.from(block.subarray(offset, end)).toString("utf8");
}

const TAR_BLOCK = 512;

/** Pull one regular-file member out of a gzipped tar (no dependency). */
function extractTarGzMember(archive: Buffer, member: string): Buffer {
  const tar = gunzipSync(archive);
  let offset = 0;
  let longName = "";
  while (offset + TAR_BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    offset += TAR_BLOCK;
    if (header.every((byte) => byte === 0)) break;
    const name = readTarField(header, 0, 100);
    const size = Number.parseInt(readTarField(header, 124, 12).trim(), 8);
    const typeFlag = String.fromCharCode(header[156]);
    const prefix = readTarField(header, 345, 155);
    const fullPath = longName || (prefix ? prefix + "/" + name : name);
    longName = "";
    if (!Number.isInteger(size) || size < 0) {
      throw new Error("Corrupt Node archive: bad size field for " + fullPath);
    }
    const data = tar.subarray(offset, offset + size);
    if (data.length < size) {
      throw new Error("Corrupt Node archive: truncated entry " + fullPath);
    }
    offset += Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    // GNU long name for the next entry; pax headers (x/g) carry no payload we
    // need — the member we look for has a short path.
    if (typeFlag === "L") {
      longName = Buffer.from(data).toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (typeFlag === "x" || typeFlag === "g") continue;
    if (fullPath.replace(/^\.\//, "") !== member) continue;
    if (typeFlag === "0" || typeFlag === "\0") return Buffer.from(data);
    throw new Error(
      "Unexpected archive member type \"" + typeFlag + "\" for " + member + ".",
    );
  }
  throw new Error("The Node archive does not contain " + member + ".");
}

const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_SIGNATURE = 0x04034b50;

/** Pull one member out of a zip archive (stored or deflate), no dependency. */
function extractZipMember(archive: Buffer, member: string): Buffer {
  const minEocd = 22;
  const searchFrom = archive.length - minEocd;
  const searchTo = Math.max(0, searchFrom - 0xffff);
  let eocd = -1;
  for (let i = searchFrom; i >= searchTo; i--) {
    if (archive.readUInt32LE(i) === ZIP_EOCD_SIGNATURE) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new Error("Invalid Node archive: zip end of central directory not found.");
  }
  const entryCount = archive.readUInt16LE(eocd + 10);
  const cdSize = archive.readUInt32LE(eocd + 12);
  const cdOffset = archive.readUInt32LE(eocd + 16);
  // The Node zip is far below 4 GiB, so ZIP64 is rejected rather than parsed.
  if (
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("Unsupported Node archive: ZIP64 is not supported.");
  }
  let offset = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (archive.readUInt32LE(offset) !== ZIP_CENTRAL_SIGNATURE) {
      throw new Error("Invalid Node archive: bad central directory entry.");
    }
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLen = archive.readUInt16LE(offset + 28);
    const extraLen = archive.readUInt16LE(offset + 30);
    const commentLen = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const entryName = archive.toString(
      "utf8",
      offset + 46,
      offset + 46 + nameLen,
    );
    offset += 46 + nameLen + extraLen + commentLen;
    if (entryName !== member) continue;
    if (archive.readUInt32LE(localOffset) !== ZIP_LOCAL_SIGNATURE) {
      throw new Error("Invalid Node archive: bad local header for " + member + ".");
    }
    const localNameLen = archive.readUInt16LE(localOffset + 26);
    const localExtraLen = archive.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = archive.subarray(dataStart, dataStart + compressedSize);
    if (method === 0) return Buffer.from(data);
    if (method === 8) return inflateRawSync(data);
    throw new Error(
      "Unsupported zip compression method " + method + " for " + member + ".",
    );
  }
  throw new Error("The Node archive does not contain " + member + ".");
}

/** Extract the node binary (the only member we keep) from the Node archive. */
export function extractNodeBinary(
  archive: Buffer,
  target: NodeDistTarget,
): Buffer {
  return target.file.endsWith(".zip")
    ? extractZipMember(archive, target.member)
    : extractTarGzMember(archive, target.member);
}

export interface EnsureManagedNodeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  homeDir?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onStage?: (stage: "downloadingRuntime" | "installingRuntime") => void;
  log?: (message: string) => void;
}

/** Local runtime dir for one pinned version + platform. */
export function localManagedNodeDir(
  homeDir: string,
  platformKey: string,
): string {
  return path.join(
    homeDir,
    ".lewis",
    "runtime",
    "node-v" + MANAGED_NODE_VERSION + "-" + platformKey,
  );
}

/** The managed node binary inside [localManagedNodeDir]. */
export function localManagedNodeBinary(
  homeDir: string,
  platformKey: string,
): string {
  const dir = localManagedNodeDir(homeDir, platformKey);
  return platformKey.startsWith("win-")
    ? path.join(dir, "node.exe")
    : path.join(dir, "bin", "node");
}

/** One download per target, shared by concurrent callers in this process. */
const inFlightInstalls = new Map<string, Promise<string>>();

/**
 * Ensure the local managed runtime is installed and return the node path.
 * A warm install (binary present) returns immediately — no network, no probe.
 * Concurrent callers for the same home+platform share ONE download: the
 * desktop can open several daemon transports at once, and two installs would
 * race on the same staging dir and fetch the archive twice.
 */
export async function ensureLocalManagedNode(
  options: EnsureManagedNodeOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const homeDir = options.homeDir ?? os.homedir();
  const platformKey = nodePlatformKey({ os: platform, arch });
  const binaryPath = localManagedNodeBinary(homeDir, platformKey);
  if (fs.existsSync(binaryPath)) return binaryPath;
  const key = homeDir + "|" + platformKey;
  const running = inFlightInstalls.get(key);
  if (running) return running;
  const task = installLocalManagedNode(
    options,
    platform,
    arch,
    homeDir,
    platformKey,
    binaryPath,
  );
  inFlightInstalls.set(key, task);
  try {
    return await task;
  } finally {
    inFlightInstalls.delete(key);
  }
}

async function installLocalManagedNode(
  options: EnsureManagedNodeOptions,
  platform: NodeJS.Platform,
  arch: string,
  homeDir: string,
  platformKey: string,
  binaryPath: string,
): Promise<string> {
  const target = nodeDistTarget(platformKey);
  options.onStage?.("downloadingRuntime");
  options.log?.(
    "downloading the managed Node.js runtime (" + target.file + ")",
  );
  const archive = await downloadNodeArchive(platformKey, {
    env: options.env,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });
  options.onStage?.("installingRuntime");
  const binary = extractNodeBinary(archive, target);

  const dir = localManagedNodeDir(homeDir, platformKey);
  const stagingDir = dir + ".new-" + process.pid;
  const stagingBinary = platformKey.startsWith("win-")
    ? path.join(stagingDir, "node.exe")
    : path.join(stagingDir, "bin", "node");
  try {
    fs.mkdirSync(path.dirname(stagingBinary), { recursive: true });
    fs.writeFileSync(stagingBinary, binary);
    if (platform !== "win32") fs.chmodSync(stagingBinary, 0o755);
    fs.writeFileSync(
      path.join(stagingDir, RUNTIME_MARKER_FILE),
      runtimeMarker(platformKey),
    );
    // The sha256 proves the bytes crossed intact; only an exec proves the
    // binary matches this machine's OS and CPU.
    let reported = "";
    try {
      reported = String(
        execFileSyncHidden(stagingBinary, ["--version"], {
          encoding: "utf8",
          timeout: 15_000,
        }),
      ).trim();
    } catch (error) {
      throw new Error(
        "The managed Node.js runtime could not run (" +
          platformKey +
          "): " +
          describeCause(error),
      );
    }
    if (reported !== "v" + MANAGED_NODE_VERSION) {
      throw new Error(
        "The managed Node.js runtime reported " +
          (reported || "no output") +
          " instead of v" +
          MANAGED_NODE_VERSION +
          " (" +
          stagingBinary +
          ").",
      );
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(stagingDir, dir);
  } catch (error) {
    fs.rmSync(stagingDir, { recursive: true, force: true });
    throw error;
  }
  pruneOldRuntimes(path.join(homeDir, ".lewis", "runtime"), path.basename(dir));
  options.log?.("installed the managed Node.js runtime at " + binaryPath);
  return binaryPath;
}

/**
 * Best-effort cleanup of superseded runtimes and abandoned staging dirs. Never
 * fails the install: a leftover dir is only disk space, and an old version may
 * still be executing a daemon on Windows.
 */
function pruneOldRuntimes(runtimeRoot: string, keepDirName: string): void {
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(runtimeRoot, { withFileTypes: true });
  } catch {
    return;
  }
  const staleBefore = Date.now() - 60 * 60_000;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === keepDirName) continue;
    const full = path.join(runtimeRoot, entry.name);
    const isRuntime = entry.name.startsWith("node-v");
    const isStaging = entry.name.includes(".new-");
    if (!isRuntime && !isStaging) continue;
    try {
      if (isStaging && fs.statSync(full).mtimeMs > staleBefore) continue;
      fs.rmSync(full, { recursive: true, force: true });
    } catch {
      // In use (an older daemon still runs from it) — try again next install.
    }
  }
}

/**
 * Parse the `LEWIS_HOST_PLATFORM_V1 <os>|<arch>|<libc>` probe line out of
 * remote probe output (login-shell banners precede it).
 */
export function parseHostPlatform(text: string): HostPlatform | null {
  const line = text
    .split("\n")
    .reverse()
    .find((candidate) => candidate.trim().startsWith(HOST_PLATFORM_MARKER));
  if (!line) return null;
  const [os, arch, libc] = line
    .trim()
    .slice(HOST_PLATFORM_MARKER.length)
    .trim()
    .split("|");
  if (!os || !arch) return null;
  return { os, arch, libc: libc || "glibc" };
}

/** Marker body read back from a remote probe ("" when the file is absent). */
export function parseRuntimeMarker(text: string): string {
  const line = text
    .split("\n")
    .reverse()
    .find((candidate) =>
      candidate.trim().startsWith(RUNTIME_MARKER_PREFIX),
    );
  return line ? line.trim().slice(RUNTIME_MARKER_PREFIX.length).trim() : "";
}
