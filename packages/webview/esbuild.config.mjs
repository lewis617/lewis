import * as esbuild from "esbuild";
import * as fs from "node:fs";
import * as path from "node:path";

const argv = process.argv.slice(2);
const production = argv.includes("--production");
const watch = argv.includes("--watch");
const out = (name) => path.join("dist", name);

const baseConfig = {
  bundle: true,
  format: "iife",
  platform: "browser",
  minify: production,
  sourcemap: !production,
  sourcesContent: false,
  logLevel: "warning",
  loader: {
    ".ttf": "dataurl",
    ".woff": "dataurl",
    ".woff2": "dataurl",
  },
  define: {
    "process.env.NODE_ENV": production ? '"production"' : '"development"',
  },
};

// Desktop chat UI. Emits dist/chat.js + dist/chat.css.
const frontendConfig = {
  ...baseConfig,
  entryPoints: ["src/index.tsx"],
  outfile: out("chat.js"),
};

// xterm.css still references the legacy editor token prefix. Map it to the
// single --lewis-* namespace at bundle time so the terminal chunk follows our
// theme without modifying the third-party package on disk.
const LEGACY_TOKEN_PREFIX = "--" + "vscode" + "-";
const LEWIS_TOKEN_PREFIX = "--lewis-";
const xtermTokenShim = {
  name: "xterm-token-shim",
  setup(build) {
    build.onLoad(
      { filter: /[\\/]@xterm[\\/]xterm[\\/]css[\\/]xterm\.css$/ },
      async (args) => ({
        contents: (await fs.promises.readFile(args.path, "utf8")).replaceAll(
          LEGACY_TOKEN_PREFIX,
          LEWIS_TOKEN_PREFIX,
        ),
        loader: "css",
      }),
    );
  },
};

// Desktop-only terminal chunk (xterm.js), lazy-injected by TerminalPane.
// Exposes window.LewisTerminal. Emits dist/terminal.js + dist/terminal.css.
const terminalConfig = {
  ...baseConfig,
  entryPoints: ["src/terminal-entry.ts"],
  globalName: "LewisTerminal",
  outfile: out("terminal.js"),
  plugins: [xtermTokenShim],
};

// Desktop-only code editor chunk (CodeMirror 6), lazy-injected by the file
// panel's edit mode. Exposes window.LewisEditor. Emits dist/editor.js.
const editorConfig = {
  ...baseConfig,
  entryPoints: ["src/editor-entry.ts"],
  globalName: "LewisEditor",
  outfile: out("editor.js"),
};

async function main() {
  const configs = [frontendConfig, terminalConfig, editorConfig];
  const contexts = await Promise.all(configs.map((c) => esbuild.context(c)));
  if (watch) {
    console.log("[watch] webview build started");
    await Promise.all(contexts.map((ctx) => ctx.watch()));
  } else {
    console.log("[build] webview started");
    for (const ctx of contexts) {
      await ctx.rebuild();
      await ctx.dispose();
    }
    console.log("[build] webview finished");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
