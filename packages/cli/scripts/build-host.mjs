// Bundle the narrow host entry (`@lewis617/lewis/host`) into a single ESM
// file that desktop / external host processes import directly, plus the
// browser-safe constants-only entry selected by the `browser` export condition.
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
const hostOutfile = path.join(root, "dist", "host", "index.mjs");
const browserOutfile = path.join(root, "dist", "host", "browser.mjs");

const start = Date.now();
await build({
  entryPoints: [path.join(root, "src", "host", "index.ts")],
  outfile: hostOutfile,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node22",
  logLevel: "warning",
});
await build({
  entryPoints: [path.join(root, "src", "host", "browser.ts")],
  outfile: browserOutfile,
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2020",
  logLevel: "warning",
});

const sizeOf = (file) => (fs.statSync(file).size / 1024).toFixed(1);
console.log(
  `bundled host in ${Date.now() - start} ms -> ${path.relative(root, hostOutfile)} (${sizeOf(hostOutfile)} KB), ${path.relative(root, browserOutfile)} (${sizeOf(browserOutfile)} KB)`,
);
