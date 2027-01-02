import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  daemonIdentityMatches,
  parseDaemonInfo,
  readCliIdentity,
  verifyDaemonIdentity,
  type CliIdentity,
  type DaemonInfo,
} from "../../src/host/index.js";

let tmp: string;
let pkgDir: string;
let entry: string;

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function writeCliPackage(dir: string, version: string, bundle: string): void {
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist", "bundle"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "@lewis617/lewis", version }),
  );
  fs.writeFileSync(path.join(dir, "bin", "lewis.js"), "#!/usr/bin/env node\n");
  fs.writeFileSync(path.join(dir, "dist", "bundle", "lewis.mjs"), bundle);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-daemon-identity-"));
  pkgDir = path.join(tmp, ".lewis", "cli");
  entry = path.join(pkgDir, "bin", "lewis.js");
  writeCliPackage(pkgDir, "2.3.4", "bundle-bytes");
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const matching: CliIdentity = {
  version: "2.3.4",
  buildId: sha256Hex("bundle-bytes"),
};

describe("readCliIdentity", () => {
  it("reads the version and bundle hash of the package the entry lives in", () => {
    expect(readCliIdentity(entry)).toEqual(matching);
  });

  it("is undefined for an entry outside a CLI package", () => {
    const loose = path.join(tmp, "loose.js");
    fs.writeFileSync(loose, "// loose");
    expect(readCliIdentity(loose)).toBeUndefined();
    expect(readCliIdentity(path.join(tmp, "missing.js"))).toBeUndefined();
  });

  it("is undefined when the package has no version", () => {
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({}));
    expect(readCliIdentity(entry)).toBeUndefined();
  });
});

describe("daemonIdentityMatches", () => {
  it("requires both version and buildId to agree", () => {
    expect(daemonIdentityMatches(undefined, matching)).toBe(false);
    expect(daemonIdentityMatches({ version: "2.3.4", buildId: matching.buildId }, matching)).toBe(true);
    expect(daemonIdentityMatches({ version: "2.3.3", buildId: matching.buildId }, matching)).toBe(false);
    expect(daemonIdentityMatches({ version: "2.3.4", buildId: "other" }, matching)).toBe(false);
    // A daemon with no identity (old build) is a mismatch.
    expect(daemonIdentityMatches({ version: "2.3.4" }, matching)).toBe(false);
  });
});

describe("parseDaemonInfo", () => {
  it("normalizes a getDaemonInfo reply", () => {
    expect(
      parseDaemonInfo({ version: "1.0.0", buildId: "abc", pid: 42 }),
    ).toEqual({ version: "1.0.0", buildId: "abc", pid: 42 });
  });

  it("drops garbage and old-daemon shapes", () => {
    expect(parseDaemonInfo(undefined)).toBeUndefined();
    expect(parseDaemonInfo("nope")).toBeUndefined();
    expect(parseDaemonInfo({})).toBeUndefined();
    expect(parseDaemonInfo({ version: "" })).toBeUndefined();
    expect(parseDaemonInfo({ version: "1.0.0", buildId: 5, pid: "x" })).toEqual({
      version: "1.0.0",
      buildId: undefined,
      pid: undefined,
    });
  });
});

describe("verifyDaemonIdentity", () => {
  it("skips when the entry cannot be identified", async () => {
    const getDaemonInfo = vi.fn(async () => undefined);
    const restartDaemon = vi.fn(async () => undefined);
    const verdict = await verifyDaemonIdentity({
      client: { getDaemonInfo, restartDaemon },
      entry: path.join(tmp, "loose.js"),
    });
    expect(verdict).toBe("skipped");
    expect(getDaemonInfo).not.toHaveBeenCalled();
    expect(restartDaemon).not.toHaveBeenCalled();
  });

  it("matches without restarting when the daemon reports the same identity", async () => {
    const getDaemonInfo = vi.fn(async () => ({
      version: matching.version,
      buildId: matching.buildId,
    }));
    const restartDaemon = vi.fn(async () => undefined);
    const log = vi.fn();
    const verdict = await verifyDaemonIdentity({
      client: { getDaemonInfo, restartDaemon },
      entry,
      log,
    });
    expect(verdict).toBe("matched");
    expect(restartDaemon).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("restarts once on mismatch and reports the new identity", async () => {
    const stale: DaemonInfo = { version: "1.0.0", buildId: "old", pid: 7 };
    const getDaemonInfo = vi.fn(async () => stale);
    const restartDaemon = vi.fn(async () => ({
      version: matching.version,
      buildId: matching.buildId,
      pid: 9,
    }));
    const log = vi.fn();
    const verdict = await verifyDaemonIdentity({
      client: { getDaemonInfo, restartDaemon },
      entry,
      log,
    });
    expect(verdict).toBe("restarted");
    expect(restartDaemon).toHaveBeenCalledTimes(1);
    expect(restartDaemon).toHaveBeenCalledWith({ knownInfo: stale });
    expect(log).toHaveBeenNthCalledWith(
      1,
      "local lewis daemon identity mismatch (daemon: " +
        stale.version +
        "/old, expected: " +
        matching.version +
        "/" +
        matching.buildId +
        "); restarting once — any active local sessions on the old daemon will be interrupted",
    );
    expect(log).toHaveBeenNthCalledWith(
      2,
      "local lewis daemon restarted",
      matching.version,
      matching.buildId,
    );
  });

  it("treats an unresponsive daemon as a mismatch", async () => {
    const getDaemonInfo = vi.fn(async () => {
      throw new Error("no reply");
    });
    const restartDaemon = vi.fn(async () => ({
      version: matching.version,
      buildId: matching.buildId,
    }));
    const log = vi.fn();
    const verdict = await verifyDaemonIdentity({
      client: { getDaemonInfo, restartDaemon },
      entry,
      log,
    });
    expect(verdict).toBe("restarted");
    expect(String(log.mock.calls[0][0])).toContain(
      "daemon: no identity (old daemon or unresponsive)",
    );
    expect(restartDaemon).toHaveBeenCalledWith({ knownInfo: undefined });
  });

  it("gives up without looping when the restarted daemon still mismatches", async () => {
    const stale: DaemonInfo = { version: "1.0.0", buildId: "old", pid: 7 };
    const getDaemonInfo = vi.fn(async () => stale);
    const restartDaemon = vi.fn(async () => ({ ...stale, pid: 9 }));
    const log = vi.fn();
    const verdict = await verifyDaemonIdentity({
      client: { getDaemonInfo, restartDaemon },
      entry,
      log,
    });
    expect(verdict).toBe("still-mismatched");
    expect(restartDaemon).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenNthCalledWith(
      2,
      "local lewis daemon still mismatched after restart (got " +
        stale.version +
        "/old, expected: " +
        matching.version +
        "/" +
        matching.buildId +
        "); giving up without retrying",
    );
  });

  it("logs and rethrows when the automatic restart fails", async () => {
    const getDaemonInfo = vi.fn(async () => ({ version: "1.0.0" }));
    const restartDaemon = vi.fn(async () => {
      throw new Error("boom");
    });
    const log = vi.fn();
    await expect(
      verifyDaemonIdentity({
        client: { getDaemonInfo, restartDaemon },
        entry,
        log,
      }),
    ).rejects.toThrow("boom");
    expect(log).toHaveBeenNthCalledWith(
      2,
      "automatic local lewis daemon restart failed; giving up",
      "boom",
    );
  });
});
