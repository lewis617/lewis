// Bundle the narrow host entry (`@lewis617/lewis/host`) into a single ESM
// file that desktop / external host processes import directly.
//
// The host entry must never pull in the CLI app graph (Ink, React, highlight.js,
// agent runtime, ...): it is imported by a long-lived host process that cannot
// evaluate UI/native modules at load time. Bundling keeps the host closure in
// one file whose only remaining imports are Node builtins. Type declarations
// are emitted separately by `tsrs -p tsconfig.host.json` (see package.json
// `build`).
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outfile = path.join(root, "dist", "host", "index.mjs");

const start = Date.now();
await build({
  entryPoints: [path.join(root, "src", "host", "index.ts")],
  outfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  logLevel: "warning",
});

const size = fs.statSync(outfile).size;
console.log(
  `bundled host in ${Date.now() - start} ms -> ${path.relative(root, outfile)} (${(size / 1024).toFixed(1)} KB)`,
);
