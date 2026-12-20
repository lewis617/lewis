#!/usr/bin/env node
/**
 * Sync the shared webview bundle (packages/webview/dist) into
 * packages/desktop/webview and generate the index.html the BrowserWindow
 * loads. CSS is inlined (style-src allows 'unsafe-inline'); the JS bundle is
 * referenced as a file so script-src can stay 'self'.
 *
 * Both VS Code theme variable sets (theme-base-dark/light) are inlined with
 * `:root[data-theme="dark|light"]` selectors so the renderer can switch themes
 * by toggling the `data-theme` attribute on <html>. chat.css follows the
 * variable sets so `var(--vscode-*)` resolves against the active theme.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const webviewDist = path.resolve(desktopRoot, "../webview/dist");
const themeDir = path.resolve(desktopRoot, "../webview/theme");
const outDir = path.join(desktopRoot, "webview");

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: https:",
  "font-src 'self' data:",
  "connect-src 'none'",
].join("; ");

const REQUIRED_DIST_FILES = [
  "chat.js",
  "chat.css",
  "terminal.js",
  "terminal.css",
  "editor.js",
];
const REQUIRED_THEME_FILES = [
  "theme-base-dark.css",
  "theme-base-light.css",
];

const missing = [];
for (const file of REQUIRED_DIST_FILES) {
  if (!fs.existsSync(path.join(webviewDist, file))) {
    missing.push(path.join(webviewDist, file));
  }
}
for (const file of REQUIRED_THEME_FILES) {
  if (!fs.existsSync(path.join(themeDir, file))) {
    missing.push(path.join(themeDir, file));
  }
}
if (missing.length > 0) {
  console.error("[syncWebview] Missing required webview files:");
  for (const file of missing) {
    console.error(`  - ${file}`);
  }
  console.error(
    "[syncWebview] Run `pnpm --filter @lewis617/lewis-webview compile` first.",
  );
  process.exit(1);
}

// Recreate the output directory so stale files from older shells (for example
// the retired S1 boot script) are dropped before the real bundle is copied.
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

fs.copyFileSync(
  path.join(webviewDist, "chat.js"),
  path.join(outDir, "chat.js"),
);
// Desktop-only terminal chunk — lazy-injected by TerminalPane via a same-origin
// <script> tag (CSP script-src 'self' allows it); its CSS is inlined up front.
fs.copyFileSync(
  path.join(webviewDist, "terminal.js"),
  path.join(outDir, "terminal.js"),
);
// Desktop-only code editor chunk — lazy-injected by the file panel's edit mode
// the same way (same-origin <script>).
fs.copyFileSync(
  path.join(webviewDist, "editor.js"),
  path.join(outDir, "editor.js"),
);

// Rewrite each theme-base `:root { ... }` block to only apply when <html>
// carries the matching `data-theme` attribute, so both sets can coexist in one
// <style>.
const rewriteThemeBase = (css, theme) =>
  css.replace(/:root\s*\{/g, `:root[data-theme="${theme}"] {`);

const chatCss = fs.readFileSync(path.join(webviewDist, "chat.css"), "utf-8");
const terminalCss = fs.readFileSync(
  path.join(webviewDist, "terminal.css"),
  "utf-8",
);
const darkThemeCss = rewriteThemeBase(
  fs.readFileSync(path.join(themeDir, "theme-base-dark.css"), "utf-8"),
  "dark",
);
const lightThemeCss = rewriteThemeBase(
  fs.readFileSync(path.join(themeDir, "theme-base-light.css"), "utf-8"),
  "light",
);
const html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark" data-host="desktop">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${CSP}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Lewis</title>
  <style>
${darkThemeCss}
${lightThemeCss}
${chatCss}
${terminalCss}
  </style>
</head>
<body>
  <div id="root"></div>
  <script src="./chat.js"></script>
</body>
</html>
`;
fs.writeFileSync(path.join(outDir, "index.html"), html, "utf-8");

const formatSize = (bytes) =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
    : `${(bytes / 1024).toFixed(1)} KB`;

const summary = fs
  .readdirSync(outDir)
  .sort()
  .map((name) => {
    const size = fs.statSync(path.join(outDir, name)).size;
    return `${name} (${formatSize(size)})`;
  });
console.log(`[syncWebview] webview synced to ${outDir}`);
console.log(`[syncWebview] ${summary.join(", ")}`);
