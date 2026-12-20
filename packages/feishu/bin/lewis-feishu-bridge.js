#!/usr/bin/env node

// Thin launcher mirroring packages/lewis/bin/lewis.js: keep this entry tiny and
// load the single-file bundle from dist/index.js. Works both as
// `node packages/feishu/bin/lewis-feishu-bridge.js` and as the npm/pnpm bin
// shim after `pnpm link --global` (command name: lewis-feishu-bridge).
import("../dist/index.js").catch((error) => {
  console.error("Failed to start Feishu bridge:", error);
  process.exit(1);
});
