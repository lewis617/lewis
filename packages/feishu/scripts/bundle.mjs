// Bundle the Feishu bridge into a single ESM file so it can run with plain
// `node dist/index.js` instead of the tsx/esbuild stack (~325 MB less RSS;
// ~200 MB less when still launched through `pnpm --filter ... start`).
//
// Notes:
// - createRequire banner: some bundled CJS deps (e.g. @larksuiteoapi/node-sdk
//   and its deps) call require() at runtime, and ws lazily requires optional
//   native addons (bufferutil / utf-8-validate) inside try/catch.
// - Keep the output at dist/index.js (one level under the package root, same
//   depth as src/config.ts); defaultCliSourceDir() walks up to find the sibling
//   packages/{cli,lewis} package in both dev and bundled layouts, and its build
//   is published into the shared copy at ~/.lewis/cli before the daemon starts.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outfile = path.join(root, "dist", "index.js");

const start = Date.now();
await build({
  entryPoints: [path.join(root, "src", "index.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  banner: {
    // CJS deps bundled into this ESM file may call require() at runtime (lark
    // SDK) and reference __dirname/__filename (lark's package.json version probe).
    js: [
      'import { createRequire as __createRequire } from "node:module";',
      'import __nodePath from "node:path";',
      'import { fileURLToPath as __fileURLToPath } from "node:url";',
      "const require = __createRequire(import.meta.url);",
      "const __filename = __fileURLToPath(import.meta.url);",
      "const __dirname = __nodePath.dirname(__filename);",
    ].join("\n"),
  },
  // Bundle all JS dependencies (lark SDK, MCP SDK, zod, ...) into the output:
  // measured 98 MB RSS vs 130 MB with @larksuiteoapi/node-sdk left external,
  // and runtime no longer depends on the pnpm node_modules layout. Only the
  // optional native ws accelerators stay external (ws requires them lazily
  // inside try/catch and works without them).
  external: ["bufferutil", "utf-8-validate"],
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});

const size = fs.statSync(outfile).size;
console.log(
  `bundled feishu bridge in ${Date.now() - start} ms -> ${path.relative(root, outfile)} (${(size / 1024 / 1024).toFixed(1)} MB)`,
);
