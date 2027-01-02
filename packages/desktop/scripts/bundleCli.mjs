#!/usr/bin/env node
/**
 * bundleCli — copy the lewis CLI into resources/cli/ so the desktop app can
 * run local sessions with its bundled Node runtime — no system Node.js/npm
 * required. Ships the entry shim (bin/lewis.js), the CLI's whole dist/ (the
 * self-contained bundle + the host surface) and the package.json the shim reads
 * for `lewis -v`.
 *
 * The runtime dependencies the CLI needs on demand (sharp, @vscode/ripgrep, the
 * embedded search tools, @anthropic-ai/sandbox-runtime) are NOT bundled: the
 * CLI installs them itself on first launch into the shared
 * `~/.lewis/cli/node_modules` (see `runtimeDeps.ts` in packages/cli).
 *
 * electron-builder ships the directory as an extraResource (package.json
 * build.extraResources); `resolveLewisBin()` publishes it into the shared copy
 * at `~/.lewis/cli` at runtime.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const cliRoot = path.resolve(desktopRoot, "../cli");
const outDir = path.join(desktopRoot, "resources", "cli");

const sourceBundle = path.join(cliRoot, "dist", "bundle", "lewis.mjs");
const sourceShim = path.join(cliRoot, "bin", "lewis.js");
const sourcePackageJson = path.join(cliRoot, "package.json");
for (const f of [sourceBundle, sourceShim, sourcePackageJson]) {
  if (!fs.existsSync(f)) {
    console.error(
      `[bundleCli] 缺少 lewis CLI 构建产物：${f}。请先构建 packages/cli（pnpm -F @lewis617/lewis build）。`,
    );
    process.exit(1);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, "bin"), { recursive: true });

fs.copyFileSync(sourceShim, path.join(outDir, "bin", "lewis.js"));
fs.copyFileSync(sourcePackageJson, path.join(outDir, "package.json"));
// Take the whole `dist/` rather than listing files: anything the CLI build
// emits belongs to the host, and a file-by-file list silently misses whatever a
// later build adds.
fs.cpSync(path.join(cliRoot, "dist"), path.join(outDir, "dist"), {
  recursive: true,
});
console.log(`[bundleCli] lewis CLI bundled → ${outDir}`);
