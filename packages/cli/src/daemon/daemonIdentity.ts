/**
 * Identity of the CLI process that owns a daemon: its package version plus a
 * hash of the bundle file it is actually executing. Both are captured once at
 * startup so a build overwriting files on disk cannot make a still-running old
 * daemon claim the new identity.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readNearestPackageJson } from "../utils/readPackageJson.js";
import type { DaemonInfo } from "../core/types/stdioProtocol.js";

const BUNDLE_REL = path.join("dist", "bundle", "lewis.mjs");

function sha256File(filePath: string): string | undefined {
  try {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return undefined;
  }
}

function findPackageRoot(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function computeRuntimeBuildId(): string | undefined {
  try {
    const self = fileURLToPath(import.meta.url);
    // When running the esbuild bundle, this module lives inside that exact
    // file: hash it directly.
    if (path.basename(self) === "lewis.mjs") return sha256File(self);
    const root = findPackageRoot(path.dirname(self));
    return root ? sha256File(path.join(root, BUNDLE_REL)) : undefined;
  } catch {
    return undefined;
  }
}

const RUNTIME_IDENTITY = (() => {
  let version = "0.0.0";
  try {
    version = readNearestPackageJson().version;
  } catch {
    // Keep the fallback so daemon startup never fails on identity metadata.
  }
  return { version, buildId: computeRuntimeBuildId() };
})();

/** Snapshot the daemon identity once and include the owning pid. */
export function readDaemonIdentity(): DaemonInfo {
  return { ...RUNTIME_IDENTITY, pid: process.pid };
}
