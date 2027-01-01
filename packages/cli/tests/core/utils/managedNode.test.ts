import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  MANAGED_NODE_VERSION,
  RUNTIME_MARKER_FILE,
  downloadNodeArchive,
  ensureLocalManagedNode,
  extractNodeBinary,
  localManagedNodeBinary,
  localManagedNodeDir,
  nodeDistTarget,
  nodeMirrorBase,
  nodePlatformKey,
  parseHostPlatform,
  parseRuntimeMarker,
  parseSha256Sums,
  runtimeMarker,
} from "../../../src/core/utils/managedNode.js";

/** Build a one-entry ustar tar.gz (header checksum is not validated). */
function tarGz(member: string, body: string): Buffer {
  const data = Buffer.from(body);
  const header = Buffer.alloc(512);
  header.write(member, 0, 100, "utf8");
  header.write("0000755\0", 100, 8, "utf8");
  header.write("0000000\0", 108, 8, "utf8");
  header.write("0000000\0", 116, 8, "utf8");
  header.write(data.length.toString(8).padStart(11, "0") + "\0", 124, 12, "utf8");
  header.write("00000000000\0", 136, 12, "utf8");
  header.write("        ", 148, 8, "utf8");
  header.write("0", 156, 1, "utf8");
  header.write("ustar\0", 257, 6, "utf8");
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return gzipSync(Buffer.concat([header, data, pad, Buffer.alloc(1024)]));
}

/** Build a one-entry zip using stored (uncompressed) compression. */
function storedZip(member: string, body: string): Buffer {
  const name = Buffer.from(member, "utf8");
  const data = Buffer.from(body, "utf8");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt32LE(0, 42);
  const centralOffset = local.length + name.length + data.length;
  const centralSize = central.length + name.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, name, data, central, name, eocd]);
}

describe("managedNode", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps uname and node spellings to a Node dist key", () => {
    expect(nodePlatformKey({ os: "Linux", arch: "x86_64", libc: "glibc" })).toBe(
      "linux-x64",
    );
    expect(nodePlatformKey({ os: "Darwin", arch: "arm64" })).toBe("darwin-arm64");
    expect(nodePlatformKey({ os: "win32", arch: "x64" })).toBe("win-x64");
    expect(nodePlatformKey({ os: "linux", arch: "aarch64" })).toBe("linux-arm64");
  });

  it("rejects unsupported platforms and musl with actionable errors", () => {
    expect(() => nodePlatformKey({ os: "FreeBSD", arch: "x64" })).toThrow(
      "Unsupported platform",
    );
    expect(() => nodePlatformKey({ os: "linux", arch: "ia32" })).toThrow(
      "Unsupported platform",
    );
    expect(() =>
      nodePlatformKey({ os: "Linux", arch: "x86_64", libc: "musl" }),
    ).toThrow("musl");
  });

  it("builds the archive target per platform", () => {
    expect(nodeDistTarget("linux-x64")).toEqual({
      file: "node-v" + MANAGED_NODE_VERSION + "-linux-x64.tar.gz",
      member: "node-v" + MANAGED_NODE_VERSION + "-linux-x64/bin/node",
    });
    expect(nodeDistTarget("win-x64")).toEqual({
      file: "node-v" + MANAGED_NODE_VERSION + "-win-x64.zip",
      member: "node-v" + MANAGED_NODE_VERSION + "-win-x64/node.exe",
    });
  });

  it("picks the sum for the requested file out of SHASUMS256.txt", () => {
    const sums =
      "a".repeat(64) +
      "  node-v22.14.0-linux-x64.tar.gz\n" +
      "b".repeat(64) +
      " *node-v22.14.0-win-x64.zip\n";
    expect(parseSha256Sums(sums, "node-v22.14.0-linux-x64.tar.gz")).toBe(
      "a".repeat(64),
    );
    expect(parseSha256Sums(sums, "node-v22.14.0-win-x64.zip")).toBe(
      "b".repeat(64),
    );
    expect(() => parseSha256Sums(sums, "missing.tar.gz")).toThrow(
      "no checksum for missing.tar.gz",
    );
  });

  it("extracts the node member from a POSIX tar.gz archive", () => {
    const target = nodeDistTarget("linux-x64");
    const archive = tarGz(target.member, "ELF-bytes");
    expect(extractNodeBinary(archive, target).toString("utf8")).toBe(
      "ELF-bytes",
    );
    expect(() =>
      extractNodeBinary(tarGz("other/file", "x"), target),
    ).toThrow("does not contain");
  });

  it("extracts the node member from a Windows zip archive", () => {
    const target = nodeDistTarget("win-x64");
    const archive = storedZip(target.member, "MZ-bytes");
    expect(extractNodeBinary(archive, target).toString("utf8")).toBe("MZ-bytes");
  });

  it("verifies the archive against the mirror checksum list", async () => {
    const target = nodeDistTarget("linux-x64");
    const archive = tarGz(target.member, "ELF-bytes");
    const validSum = createSum(archive);
    const requested: string[] = [];
    const fetchOk = (sum: string) => async (url: string) => {
      requested.push(url);
      const body = url.endsWith("SHASUMS256.txt")
        ? sum + "  " + target.file + "\n"
        : archive;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        arrayBuffer: async () => body,
      };
    };
    const got = await downloadNodeArchive("linux-x64", {
      env: { LEWIS_NODE_MIRROR: "https://mirror.internal/node/" },
      fetchImpl: fetchOk(validSum) as unknown as typeof fetch,
    });
    expect(got.equals(archive)).toBe(true);
    expect(requested).toEqual([
      "https://mirror.internal/node/v" +
        MANAGED_NODE_VERSION +
        "/SHASUMS256.txt",
      "https://mirror.internal/node/v" +
        MANAGED_NODE_VERSION +
        "/" +
        target.file,
    ]);
    await expect(
      downloadNodeArchive("linux-x64", {
        env: {},
        fetchImpl: fetchOk("c".repeat(64)) as unknown as typeof fetch,
      }),
    ).rejects.toThrow("checksum mismatch");
  });

  it("builds and parses the runtime marker and host platform lines", () => {
    expect(parseHostPlatform("banner\nLEWIS_HOST_PLATFORM_V1 Linux|x86_64|glibc\n")).toEqual(
      { os: "Linux", arch: "x86_64", libc: "glibc" },
    );
    expect(parseHostPlatform("no marker here")).toBeNull();
    const marker = runtimeMarker("linux-x64");
    expect(parseRuntimeMarker("job control\nLEWIS_RUNTIME_MARKER_V1 " + marker + "\n")).toBe(
      marker,
    );
    expect(parseRuntimeMarker("nothing")).toBe("");
  });

  it("reuses an installed runtime without touching the network", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-node-"));
    tempDirs.push(homeDir);
    const platformKey = nodePlatformKey({ os: "win32", arch: "x64" });
    const binary = localManagedNodeBinary(homeDir, platformKey);
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, "installed");
    const result = await ensureLocalManagedNode({
      platform: "win32",
      arch: "x64",
      homeDir,
      fetchImpl: (async () => {
        throw new Error("must not download when the binary is present");
      }) as unknown as typeof fetch,
    });
    expect(result).toBe(binary);
    expect(result).toBe(path.join(localManagedNodeDir(homeDir, platformKey), "node.exe"));
  });

  it("shares one download between concurrent callers for the same home", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-node-"));
    tempDirs.push(homeDir);
    const target = nodeDistTarget("win-x64");
    const garbage = Buffer.from("not an archive");
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    const fetchImpl = (async (url: string) => {
      calls += 1;
      await gate;
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        arrayBuffer: async () =>
          url.endsWith("SHASUMS256.txt")
            ? createSum(garbage) + "  " + target.file + "\n"
            : garbage,
      };
    }) as unknown as typeof fetch;
    const first = ensureLocalManagedNode({
      platform: "win32",
      arch: "x64",
      homeDir,
      fetchImpl,
    });
    const second = ensureLocalManagedNode({
      platform: "win32",
      arch: "x64",
      homeDir,
      fetchImpl,
    });
    release();
    const results = await Promise.allSettled([first, second]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(calls).toBe(2);
  });

  it("cleans up the staging dir when the archive cannot be extracted", async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-node-"));
    tempDirs.push(homeDir);
    const platformKey = nodePlatformKey({ os: "win32", arch: "x64" });
    const target = nodeDistTarget(platformKey);
    const garbage = Buffer.from("not an archive");
    const fetchImpl = (async (url: string) => ({
      ok: true,
      status: 200,
      statusText: "OK",
      arrayBuffer: async () => (url.endsWith("SHASUMS256.txt") ? createSum(garbage) + "  " + target.file + "\n" : garbage),
    })) as unknown as typeof fetch;
    await expect(
      ensureLocalManagedNode({
        platform: "win32",
        arch: "x64",
        homeDir,
        fetchImpl,
      }),
    ).rejects.toThrow("Invalid Node archive");
    expect(fs.existsSync(localManagedNodeDir(homeDir, platformKey))).toBe(false);
    const runtimeRoot = path.join(homeDir, ".lewis", "runtime");
    if (fs.existsSync(runtimeRoot)) {
      expect(fs.readdirSync(runtimeRoot)).toEqual([]);
    }
    expect(RUNTIME_MARKER_FILE.startsWith(".")).toBe(true);
    expect(nodeMirrorBase({ LEWIS_NODE_MIRROR: "https://x/" })).toBe("https://x");
  });
});

function createSum(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}
