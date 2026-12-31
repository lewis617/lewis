/**
 * Identity of the local CLI the desktop would launch: package.json version
 * plus a sha256 of the bundled entry point. Compared with the running daemon's
 * `getDaemonInfo` reply to decide whether that daemon belongs to this build.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DaemonInfo } from "@lewis617/lewis/host";

export interface LocalCliIdentity {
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
 * Walk up from `lewisBin` looking for a real CLI package (bin/lewis.js,
 * package.json and dist/bundle/lewis.mjs). Returns undefined when the desktop
 * cannot point at a launchable CLI — e.g. a `LEWIS_CLI_PATH` pointing at a
 * script outside an installed package — so version checks are skipped instead
 * of restarting a daemon we could not replace.
 */
export function readLocalCliIdentity(
  lewisBin: string,
): LocalCliIdentity | undefined {
  try {
    const binPath = path.resolve(lewisBin);
    if (!fs.existsSync(binPath)) return undefined;
    let dir = path.dirname(binPath);
    for (let depth = 0; depth < 6; depth += 1) {
      const pkgPath = path.join(dir, "package.json");
      const bundlePath = path.join(dir, "dist", "bundle", "lewis.mjs");
      if (
        fs.existsSync(pkgPath) &&
        fs.existsSync(bundlePath) &&
        fs.existsSync(path.join(dir, "bin", "lewis.js"))
      ) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
          version?: unknown;
        };
        if (typeof pkg.version !== "string" || !pkg.version) return undefined;
        const buildId = sha256File(bundlePath);
        if (!buildId) return undefined;
        return { version: pkg.version, buildId };
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** A daemon with no identity (old build) counts as a mismatch. */
export function daemonIdentityMatches(
  info: DaemonInfo | undefined,
  expected: LocalCliIdentity,
): boolean {
  if (!info) return false;
  if (info.version !== expected.version) return false;
  if (expected.buildId && info.buildId !== expected.buildId) return false;
  return true;
}
