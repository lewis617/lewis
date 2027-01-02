/**
 * The one CLI copy every local host runs the daemon from.
 *
 * A daemon is a singleton per user (one socket), so whichever host spawns it
 * first decides which CLI build and which node the resident process runs.
 * Left to each host that meant three copies and three answers: the desktop app
 * kept `~/.lewis/cli/desktop` (refreshed from its bundled resources), the CLI
 * re-executed whatever entry happened to be running it, and the Feishu bridge
 * pointed straight at a repo checkout.
 *
 * There is now exactly one copy at [cliHomeDir] (`~/.lewis/cli`, the layout of
 * a plain npm install: bin/lewis.js + package.json + dist/ next to the shared
 * node_modules/ of runtime dependencies). Every host publishes its own build
 * into it before launching or verifying the daemon (sync on spawn, last writer
 * wins) and then checks the running daemon identity against it (see
 * host/client/daemonIdentity.ts).
 *
 * Node builtins only: this module is part of the host surface and must not pull
 * anything heavier into a host process.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cliHomeDir } from "./cliHome.js";

const BUNDLE_REL = path.join("dist", "bundle", "lewis.mjs");
const DEFAULT_MAX_DEPTH = 6;

/** `<home>/.lewis/cli/bin/lewis.js` — the shared copy entry (cliHomeDir by default). */
export function sharedCliEntry(homeDir?: string): string {
  return path.join(homeDir ?? cliHomeDir(), "bin", "lewis.js");
}

/** `~/.lewis/logs/daemon.log` — where every host sends an auto-started daemon stderr. */
export function defaultDaemonLogPath(): string {
  return path.join(os.homedir(), ".lewis", "logs", "daemon.log");
}

export interface CliPackageLayout {
  root: string;
  entry: string;
  bundle: string;
  packageJson: string;
}

function layoutAt(dir: string): CliPackageLayout | undefined {
  const packageJson = path.join(dir, "package.json");
  const entry = path.join(dir, "bin", "lewis.js");
  const bundle = path.join(dir, BUNDLE_REL);
  if (!fs.existsSync(packageJson)) return undefined;
  if (!fs.existsSync(entry)) return undefined;
  if (!fs.existsSync(bundle)) return undefined;
  return { root: dir, entry, bundle, packageJson };
}

/**
 * Walk up from [startDir] looking for a launchable CLI package: package.json,
 * bin/lewis.js and dist/bundle/lewis.mjs in the same directory. Undefined when
 * none is found within [maxDepth] levels.
 */
export function findCliPackageLayout(
  startDir: string,
  maxDepth = DEFAULT_MAX_DEPTH,
): CliPackageLayout | undefined {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const layout = layoutAt(dir);
    if (layout) return layout;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * The CLI package this process is executing out of, when it can be
 * republished: only the bundle itself (`dist/bundle/lewis.mjs`) qualifies. A
 * source run (`tsx src/index.ts`) has a package whose dist may be stale, and a
 * host bundle (`dist/host/index.mjs`, or a host app bundling the host surface)
 * is not a CLI at all.
 */
export function ownCliPackageLayout(): CliPackageLayout | undefined {
  try {
    const self = fileURLToPath(import.meta.url);
    if (path.basename(self) !== "lewis.mjs") return undefined;
    return findCliPackageLayout(path.dirname(self));
  } catch {
    return undefined;
  }
}

export interface PublishCliOptions {
  /** Message used when the source is not a complete CLI package. */
  missingSourceError?: (sourceEntry: string) => string;
}

function sha256File(filePath: string): string {
  try {
    return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
  } catch {
    return "";
  }
}

function isSamePath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === "win32"
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

/**
 * Sync [sourceDir] into the shared copy (bin/lewis.js, package.json, dist/) and
 * return the copy entry. The copy is rewritten only when it is missing or when
 * the bundle or package.json bytes differ — a version bump alone is enough to
 * trigger it, since the daemon is compared by version too.
 *
 * The sibling node_modules/ (the runtime dependencies the CLI unpacks for
 * itself) is never touched: it is shared, not part of any build.
 */
export function publishCliCopy(
  sourceDir: string,
  targetHomeDir?: string,
  options: PublishCliOptions = {},
): string {
  const source = path.resolve(sourceDir);
  const sourceEntry = path.join(source, "bin", "lewis.js");
  const sourceBundle = path.join(source, BUNDLE_REL);
  const sourcePackageJson = path.join(source, "package.json");
  if (
    !fs.existsSync(sourceEntry) ||
    !fs.existsSync(sourceBundle) ||
    !fs.existsSync(sourcePackageJson)
  ) {
    throw new Error(
      options.missingSourceError?.(sourceEntry) ??
        "Incomplete lewis CLI package: " + source,
    );
  }
  const target = path.resolve(targetHomeDir ?? cliHomeDir());
  const targetEntry = path.join(target, "bin", "lewis.js");
  // Publishing onto itself would delete the dist being copied.
  if (isSamePath(source, target)) return targetEntry;
  const needCopy =
    !fs.existsSync(targetEntry) ||
    sha256File(sourceBundle) !== sha256File(path.join(target, BUNDLE_REL)) ||
    sha256File(sourcePackageJson) !==
      sha256File(path.join(target, "package.json"));
  if (!needCopy) return targetEntry;
  fs.mkdirSync(path.join(target, "bin"), { recursive: true });
  fs.rmSync(path.join(target, "dist"), { recursive: true, force: true });
  fs.cpSync(path.join(source, "dist"), path.join(target, "dist"), {
    recursive: true,
  });
  fs.copyFileSync(sourceEntry, targetEntry);
  fs.copyFileSync(sourcePackageJson, path.join(target, "package.json"));
  return targetEntry;
}

export interface ResolveCliEntryOptions {
  /** The caller own copy of the CLI (desktop: resources/cli; Feishu: the sibling repo package). */
  bundledDir?: string;
  /** Where to publish the copy (defaults to cliHomeDir(); tests redirect it). */
  targetHomeDir?: string;
  /** Env vars checked first (trimmed, returned as-is without touching the fs). */
  envOverrides?: readonly string[];
  env?: NodeJS.ProcessEnv;
  missingSourceError?: (sourceEntry: string) => string;
}

/**
 * Resolve the CLI entry a host should launch the daemon with.
 *
 * Order: explicit env overrides (a path the user named — used verbatim) → the
 * caller-supplied [bundledDir], or this process own package, published into
 * the shared copy → an existing shared copy when this process has nothing to
 * publish (source run). Undefined when none of those yields an entry; a
 * [bundledDir] that is not a CLI package is an error, not a fallback.
 */
export function resolveCliEntry(
  options: ResolveCliEntryOptions = {},
): string | undefined {
  const env = options.env ?? process.env;
  for (const name of options.envOverrides ?? []) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  const publishOptions: PublishCliOptions = {
    missingSourceError: options.missingSourceError,
  };
  if (options.bundledDir !== undefined) {
    const source = findCliPackageLayout(options.bundledDir);
    if (!source) {
      const missing = path.join(options.bundledDir, "bin", "lewis.js");
      throw new Error(
        options.missingSourceError?.(missing) ??
          "lewis CLI is missing: " + missing,
      );
    }
    return publishCliCopy(source.root, options.targetHomeDir, publishOptions);
  }
  const own = ownCliPackageLayout();
  if (own) {
    return publishCliCopy(own.root, options.targetHomeDir, publishOptions);
  }
  const existing = sharedCliEntry(options.targetHomeDir);
  return fs.existsSync(existing) ? existing : undefined;
}
