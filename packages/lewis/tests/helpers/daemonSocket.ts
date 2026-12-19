/**
 * A socket address the daemon tests can actually bind on this platform.
 *
 * POSIX gets a file socket under the temp dir. Windows has no file sockets at all
 * (libuv rejects a non-`\\.\pipe\` path with `EACCES`), so the same tests run
 * against a named pipe — which is also what the shipped default socket is on that
 * platform (`src/daemon/socketPath.ts`). Deriving the address here keeps the
 * suite exercising the real transport on Windows instead of skipping it.
 *
 * POSIX socket paths are length-limited by `sun_path` (104 bytes on macOS,
 * 108 on Linux). `os.tmpdir()` alone eats ~50 bytes on macOS
 * (`/var/folders/…/T/`) and a descriptive file name pushes the whole path
 * past the limit, making `listen` fail with `EINVAL`. So the directory and
 * the generated name are both kept short, and the seed is truncated rather than
 * spelled out in full.
 *
 * Seeds must stay unique per server: pipe names live in a machine-global
 * namespace, so concurrent workers must not collide.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

let counter = 0;

/** Shortest writable temp dir: `/tmp` when it exists, else the OS temp dir. */
function shortTempDir(): string {
  return process.platform !== "win32" && fs.existsSync("/tmp")
    ? "/tmp"
    : os.tmpdir();
}

export function daemonTestSocketPath(seed: string): string {
  // pid + per-process counter + a timestamp tail: unique across concurrent
  // workers (which may share a pid) while staying a handful of bytes.
  const unique = `${process.pid.toString(36)}${counter++}-${Date.now().toString(36).slice(-4)}`;
  if (process.platform === "win32") {
    const safeSeed = seed.replace(/[^a-zA-Z0-9]+/g, "-");
    return `\\\\.\\pipe\\lewis-daemon-test-${safeSeed}-${unique}`;
  }
  const safeSeed = seed.replace(/[^a-zA-Z0-9]+/g, "-").slice(0, 16) || "t";
  return path.join(shortTempDir(), `lw-${safeSeed}-${unique}.sock`);
}
