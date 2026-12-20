#!/usr/bin/env node
/**
 * syncWebview — materialize the desktop webview shell.
 *
 * S1 only ports and trims the Electron main process. The real webview UI is
 * scheduled for S2, so this script writes a minimal CSP-locked placeholder
 * page at packages/desktop/webview/index.html. It intentionally does not read
 * from any other workspace package, so the desktop package compiles and runs
 * standalone.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, "..");
const outDir = path.join(desktopRoot, "webview");

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
].join("; ");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark" data-host="desktop">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${CSP}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Lewis</title>
  <style>
    :root { color-scheme: dark; }
    html, body { height: 100%; margin: 0; }
    body {
      display: grid;
      place-items: center;
      background: #1e1e1e;
      color: #e6e6e6;
      font: 14px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif;
    }
    main { max-width: 420px; padding: 24px; text-align: center; }
    h1 { margin: 0 0 8px; font-size: 20px; }
    p { margin: 0; color: #a8a8a8; }
  </style>
</head>
<body>
  <main>
    <h1>Lewis</h1>
    <p>桌面界面尚未安装（S1 仅包含主进程）。</p>
  </main>
  <script src="./placeholder.js"></script>
</body>
</html>
`;

const script = `(() => {
  // Minimal S1 boot handshake: tell the main process the shell is ready so
  // DesktopHost can open the shared lewis daemon connection. The S2 webview
  // replaces this placeholder with the real UI.
  window.acquireVsCodeApi?.().postMessage({ command: "webviewReady" });
})();
`;

fs.writeFileSync(path.join(outDir, "index.html"), html, "utf-8");
fs.writeFileSync(path.join(outDir, "placeholder.js"), script, "utf-8");
console.log("[syncWebview] wrote placeholder to", outDir);
