import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPackageOnDisk } from "./packageOnDisk.js";

/**
 * Lazy access to the optional `esbuild` transpiler.
 *
 * ## Why a runtime require
 *
 * esbuild's JS API refuses to run from inside a bundle — `esbuild/lib/main.js`
 * throws `The esbuild JavaScript API cannot be bundled` the first time it is
 * asked for its binary, because it locates that binary with
 * `require.resolve("@esbuild/<platform>-<arch>/bin/esbuild")` relative to its
 * own file. A bundled copy sits in `dist/bundle/lewis.mjs`, so the relative walk
 * points nowhere. Resolution therefore goes through
 * `createRequire(import.meta.url)` from this package's own `node_modules`.
 * Same mechanism as `ripgrep.ts`.
 *
 * It is *not* resolved at module-evaluation time: lazy resolution keeps the
 * bundle from loading esbuild (and its platform package) until a TSX mod is
 * compiled. The memoised result is reset for tests via {@link resetEsbuild}.
 *
 * ## Why the platform package is probed separately, and from esbuild's own dir
 *
 * `require("esbuild")` succeeds even when `@esbuild/<platform>-<arch>` is
 * absent — the lookup happens lazily on the first `transform()`/`build()`, and
 * then fails with "You installed esbuild for another platform". Reporting the
 * transpiler as available in that state would surface as a confusing failure at
 * mod-compile time instead of the honest "TSX mod 需要 esbuild" summary.
 *
 * The probe cannot run from the same anchor as `esbuild` itself: pnpm's strict
 * layout installs the platform package under
 * `.pnpm/esbuild@<v>/node_modules/@esbuild/<key>`, where it is a *sibling of
 * esbuild*, invisible from the SDK's own `node_modules`. Probing from the
 * caller's anchor therefore reported a healthy install as broken. `esbuild`
 * resolves it with a `require.resolve` relative to itself, so the check goes
 * through a require rooted at the resolved esbuild package — the same place, so
 * the two agree by construction.
 */
export type EsbuildApi = typeof import("esbuild");

/** The platform package esbuild looks for on this machine. */
export const ESBUILD_PLATFORM_PACKAGE = `@esbuild/${process.platform}-${process.arch}`;

let cached: EsbuildApi | undefined;
let resolutionAttempted = false;

/** Whether the platform binary package sits next to the resolved esbuild. */
function hasPlatformPackage(esbuildEntry: string): boolean {
  // `<pkg>/lib/main.js` → `<pkg>`.
  const packageDir = path.dirname(path.dirname(esbuildEntry));
  const requireFn = createRequire(path.join(packageDir, "package.json"));
  const dirs = requireFn.resolve?.paths?.(ESBUILD_PLATFORM_PACKAGE);
  if (!dirs) return false;
  return dirs.some((dir) =>
    fs.existsSync(path.join(dir, ESBUILD_PLATFORM_PACKAGE)),
  );
}

/**
 * Load esbuild through [requireFn], or `undefined` when it (or its platform
 * binary) is not installed. [requireFn] is injectable so tests can exercise
 * both outcomes without the real package.
 */
export function resolveEsbuild(requireFn: NodeRequire): EsbuildApi | undefined {
  if (!isPackageOnDisk(requireFn, "esbuild")) return undefined;
  try {
    const entry = requireFn.resolve("esbuild");
    if (!hasPlatformPackage(entry)) return undefined;
    return requireFn("esbuild") as EsbuildApi;
  } catch {
    return undefined;
  }
}

/**
 * The esbuild API, or `undefined` when TSX mods cannot be compiled. Memoised
 * once resolved.
 */
export function getEsbuild(): EsbuildApi | undefined {
  if (!resolutionAttempted) {
    resolutionAttempted = true;
    cached = resolveEsbuild(createRequire(import.meta.url));
  }
  return cached;
}

/**
 * Forget the memoised API so the next {@link getEsbuild} resolves again (tests).
 */
export function resetEsbuild(): void {
  cached = undefined;
  resolutionAttempted = false;
}

/**
 * Stop esbuild's resident service, keeping the memoised API for the next batch.
 *
 * `transform()` starts a long-lived `<platform> esbuild --service` child (the
 * sync API does not), and esbuild pins that child's working directory to
 * `process.cwd()` **as captured when `esbuild/lib/main.js` was evaluated** —
 * for a session started in a worktree, that is the worktree directory itself.
 * On Windows a live process whose cwd sits in a directory blocks
 * `RemoveDirectoryW` (ERROR_SHARING_VIOLATION → `EBUSY`), so deleting the
 * worktree on exit failed with the directory left as an empty shell.
 *
 * Compilation is one-shot — what runs afterwards is the compiled CJS, never the
 * compiler — so the service is released as soon as a batch is done. The next
 * compile respawns it (23ms measured, against 41ms cold). Claude Code has no
 * such process at all: it transpiles in-process with `Bun.Transpiler`.
 */
export async function releaseEsbuild(): Promise<void> {
  await cached?.stop();
}

/** 编译批次排队用：同一时刻只有一批在跑。 */
let batchQueue: Promise<void> = Promise.resolve();

/**
 * Run one compilation batch, one batch at a time, releasing the service when it
 * ends.
 *
 * Batches are serialised because they share **one** esbuild service: two Agents
 * created at the same moment (in two sessions at once) each compile their own
 * plugins, and a `stop()` that landed inside the other one's `transform()` would
 * come back as "The service was stopped" in that session. Queueing also makes the
 * release ordering trivial — the next batch starts only after the previous
 * release finished, so it simply respawns (23ms).
 *
 * [release] is injectable so tests can watch the ordering without a real
 * compiler.
 */
export function withEsbuildBatch<T>(
  task: () => Promise<T>,
  release: () => Promise<void> = releaseEsbuild,
): Promise<T> {
  const run = batchQueue.then(task, task);
  batchQueue = run.then(release, release).then(
    () => undefined,
    () => undefined,
  );
  return run;
}
