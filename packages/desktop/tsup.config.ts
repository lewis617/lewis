import { defineConfig } from "tsup";

const shared = {
  format: ["cjs"],
  platform: "node",
  target: "node22",
  outDir: "dist",
  sourcemap: true,
  clean: false,
  dts: false,
  external: ["electron"],
} as const;

export default defineConfig([
  {
    ...shared,
    entry: {
      "main/index": "src/main/index.ts",
      "main/preload": "src/main/preload.ts",
    },
    // Bundle the narrow lewis host surface (daemon client + protocol helpers)
    // so the packaged app does not depend on node_modules layout.
    noExternal: ["@lewis617/lewis"],
    inject: ["scripts/import-meta-url-shim.js"],
    define: { "import.meta.url": "import_meta_url" },
  },
  {
    ...shared,
    entry: { "main/pickerPreload": "src/main/pickerPreload.ts" },
  },
]);
