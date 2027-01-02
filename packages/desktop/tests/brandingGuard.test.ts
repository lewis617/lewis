import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const packageRoot = path.resolve(__dirname, "..");
const workspaceRoot = path.resolve(packageRoot, "..", "..");

function readFile(relative: string): string {
  return fs.readFileSync(path.join(packageRoot, relative), "utf8");
}

function listTextFiles(root: string): string[] {
  const results: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (
        /\.(?:ts|tsx|mjs|cjs|js|nsh|html)$/.test(entry.name)
      ) {
        results.push(full);
      }
    }
  };
  walk(root);
  return results;
}

const SOURCE_FORBIDDEN: Array<{ label: string; re: RegExp }> = [
  { label: "CodeChat", re: /codechat/i },
  { label: "CodeWave", re: /codewave/i },
  { label: "legacy home", re: /~\/\.wave\b/ },
  { label: "legacy scheme", re: /wave:\/\//i },
  { label: "legacy scope", re: /@wave\//i },
  { label: "wave-agent-sdk", re: /wave-agent-sdk/ },
  { label: "wave-webview", re: /wave-webview/ },
  { label: "auto-update", re: /electron-updater|updateAutoUpdater|autoUpdater/ },
  {
    label: "mods protocol",
    re: /\b(?:ModPanel|ModStatus|ModToast|ModPrompt|ModCopy|ModNotice|modPanel|modStatus|modToast|modRasterFrame|renderMod|sendModPanelEvent)\b/,
  },
  {
    label: "removed CodeChat features",
    re: /remoteControl|RemoteControl|accountUsage|artifacts?/i,
  },
];

function findForbidden(
  files: string[],
  patterns: Array<{ label: string; re: RegExp }>,
): string[] {
  const hits: string[] = [];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const { label, re } of patterns) {
      const match = re.exec(text);
      if (match) {
        const line = text.slice(0, match.index).split("\n").length;
        hits.push(`${label}: ${path.relative(packageRoot, file)}:${line}`);
      }
    }
  }
  return hits;
}

describe("Lewis desktop branding and packaging guard", () => {
  const pkg = JSON.parse(readFile("package.json")) as {
    name: string;
    productName: string;
    main: string;
    scripts: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    build: {
      appId: string;
      productName: string;
      protocols: Array<{ name: string; schemes: string[]; role?: string }>;
      files: string[];
      mac: {
        identity: unknown;
        hardenedRuntime: unknown;
        notarize: unknown;
        icon: string;
      };
      win: { target: unknown; icon: string };
      asar?: boolean;
      asarUnpack?: string[];
      extraResources?: Array<{ from: string; to: string }>;
      npmRebuild?: boolean;
    };
  };

  it("package metadata, protocol, and build config target Lewis only", () => {
    expect(pkg.name).toBe("@lewis617/lewis-desktop");
    expect(pkg.productName).toBe("Lewis");
    expect(pkg.main).toBe("./dist/main/index.cjs");
    expect(pkg.build.appId).toBe("com.lewis.desktop");
    expect(pkg.build.productName).toBe("Lewis");
    expect(pkg.build.protocols).toEqual([
      { name: "Lewis", schemes: ["lewis"], role: "Editor" },
    ]);
    expect(pkg.build.mac.identity).toBeNull();
    expect(pkg.build.mac.hardenedRuntime).toBe(false);
    expect(pkg.build.mac.notarize).toBe(false);
    expect(pkg.build.files).not.toContain("resources/wave-cli");
    // The bundled CLI ships as an extraResource (copied out of the asar so the
    // daemon can run it under the managed Node.js runtime).
    expect(pkg.build.extraResources).toEqual([
      { from: "resources/cli", to: "cli" },
    ]);
    expect(pkg.build.files).toContain("assets/icon.png");
    expect(pkg.build.mac.icon).toBe("assets/icon.png");
    expect(pkg.build.win.icon).toBe("assets/icon.png");
    // node-pty ships N-API prebuilds for every target, so packaging must not
    // trigger an @electron/rebuild node-gyp pass: local mac/win builds stay
    // possible without Xcode CLT / Visual Studio build tools.
    expect(pkg.build.npmRebuild).toBe(false);
    expect(pkg.build.asarUnpack).toEqual([
      "**/node_modules/node-pty/build/**",
      "**/node_modules/node-pty/prebuilds/**",
    ]);
    expect(JSON.stringify(pkg.build)).not.toMatch(/electron-updater|autoUpdate/i);
  });

  it("dependencies contain no upstream SDK, webview, or auto-updater packages", () => {
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const forbidden of [
      "electron-updater",
      "wave-agent-sdk",
      "wave-webview",
      "wave-webview-fixtures",
    ]) {
      expect(all[forbidden]).toBeUndefined();
    }
    expect(Object.keys(all).filter((name) => name.startsWith("@wave/"))).toEqual(
      [],
    );
    expect(all["@lewis617/lewis"]).toBe("workspace:*");
  });

  it("local-only build scripts exist and removed release/updater scripts do not", () => {
    for (const script of [
      "dev.mjs",
      "prerun.mjs",
      "syncWebview.mjs",
      "afterPack.js",
      "crashSmoke.cjs",
      "import-meta-url-shim.js",
      "installer.nsh",
      "install.mjs",
    ]) {
      expect(fs.existsSync(path.join(packageRoot, "scripts", script))).toBe(true);
    }
    const gitignore = readFile(".gitignore");
    expect(gitignore).not.toMatch(/wave/i);
    // The bundled CLI (resources/cli) is generated at build time — never commit it.
    expect(gitignore).toContain("resources/cli/");
    const scriptNames = fs.readdirSync(path.join(packageRoot, "scripts"));
    expect(
      scriptNames.filter((name) => /releaseNotes|binaryResolver/.test(name)),
    ).toEqual([]);
    expect(scriptNames).toContain("bundleCli.mjs");
    expect(pkg.scripts).toMatchObject({
      "sync:webview": "node scripts/syncWebview.mjs",
      prerun: "node scripts/prerun.mjs",
      run: "pnpm run compile && node scripts/dev.mjs",
    });
  });

  it("desktop:install builds with --dir and overwrites (or fresh-installs) the Lewis app", () => {
    const rootPkg = JSON.parse(
      fs.readFileSync(path.join(workspaceRoot, "package.json"), "utf8"),
    ) as { scripts?: Record<string, string> };
    expect(rootPkg.scripts?.["desktop:install"]).toBe(
      "node packages/desktop/scripts/install.mjs",
    );

    const install = readFile("scripts/install.mjs");
    expect(install).toContain("build:desktop");
    expect(install).toContain("electron-builder");
    expect(install).toContain("--dir");
    expect(install).toContain("--config.mac.identity=null");
    expect(install).toContain("--config.npmRebuild=false");
    // appId comes from packages/desktop/package.json's build.appId.
    expect(install).toContain(".build?.appId");
    expect(install).not.toContain("com.lewis.desktop");
    expect(install).toContain("LEWIS_INSTALL_DIR");
    expect(install).toContain("mac-arm64");
    expect(install).toContain("/Applications/Lewis.app");
    expect(install).toContain("win-unpacked");
    expect(install).toContain("Programs");
    // Fresh machine: no existing install dir/registry falls back to the
    // default directory and creates it before copying.
    expect(install).toContain("installing fresh to");
    expect(install).toContain("mkdirSync(dest, { recursive: true })");
    // No upstream brand/legacy env traces in the ported script.
    expect(install).not.toMatch(/wave/i);
  });

  it("ships a Lewis manga-ink app icon and matching native icon references", () => {
    const svg = readFile("assets/icon.svg");
    expect(svg).toContain('width="1024"');
    expect(svg).toContain('height="1024"');
    expect(svg).toContain('viewBox="0 0 1024 1024"');
    // macOS rounded-square grid: 824x824 centered on the 1024 canvas.
    expect(svg).toContain('x="100"');
    expect(svg).toContain('y="100"');
    expect(svg).toContain('width="824"');
    expect(svg).toContain('height="824"');
    expect(svg).toContain('rx="185"');
    // Manga-panel identity: ink illustration traced from the author's GitHub
    // avatar (github.com/lewis617), clipped to the rounded-square panel.
    expect(svg).toContain("github.com/lewis617");
    expect(svg).toContain('fill="#14120F"');
    expect(svg).toContain('fill="#F7F4EC"');
    expect(svg).toContain('clip-path="url(#panel)"');
    expect(svg).toMatch(/fill-rule="evenodd" d="M/);
    // The icon carries no brand red and no stock codicon glyph.
    expect(svg).not.toMatch(/d23a3f|a31e23|c1292e/i);
    expect(svg).not.toContain("@vscode/codicons");
    expect(svg).toContain('fill="none"');
    expect(svg).not.toMatch(
      /codechat|codewave|@wave\/|wave-agent-sdk|wave-webview|~\/\.wave/i,
    );

    const png = fs.readFileSync(path.join(packageRoot, "assets", "icon.png"));
    expect(png.length).toBeGreaterThan(1024);
    expect(png.subarray(0, 8)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    expect(png.readUInt32BE(16)).toBe(1024);
    expect(png.readUInt32BE(20)).toBe(1024);
    expect(png[24]).toBe(8);
    expect(png[25]).toBe(6);

    expect(readFile("src/main/tray.ts")).toContain(
      'TRAY_ICON_PATH = "../../assets/icon.png"',
    );
    expect(readFile("src/main/notificationService.ts")).toContain(
      'NOTIFICATION_ICON_PATH = "../../assets/icon.png"',
    );
    const index = readFile("src/main/index.ts");
    expect(index).toContain("app.dock?.setIcon");
    expect(index).toContain('"../../assets/icon.png"');
  });

  it("webview sources and generated host page embed codicon fonts under CSP", () => {
    const webviewSource = path.join(workspaceRoot, "packages", "webview", "src");
    const indexTsx = fs.readFileSync(path.join(webviewSource, "index.tsx"), "utf8");
    expect(indexTsx).toContain("@vscode/codicons/dist/codicon.css");
    expect(
      fs.existsSync(path.join(webviewSource, "components", "CommentChipIcon.tsx")),
    ).toBe(false);
    const headerIcons = fs.readFileSync(
      path.join(webviewSource, "components", "HeaderIcons.tsx"),
      "utf8",
    );
    expect(headerIcons).toContain("codicon codicon-");
    expect(headerIcons).not.toContain("<svg");

    const sync = readFile("scripts/syncWebview.mjs");
    expect(sync).toContain('"font-src \'self\' data:"');
    expect(sync).toContain("const chatCss = fs.readFileSync");
    expect(sync).toContain("${chatCss}");

    const distCssPath = path.join(
      workspaceRoot,
      "packages",
      "webview",
      "dist",
      "chat.css",
    );
    if (fs.existsSync(distCssPath)) {
      const css = fs.readFileSync(distCssPath, "utf8");
      expect(css).toContain("font-family:codicon");
      expect(css).toContain("data:font/ttf;base64,");
      expect(css).not.toMatch(/codechat|codewave|@wave\//i);
    }

    const hostHtmlPath = path.join(packageRoot, "webview", "index.html");
    if (fs.existsSync(hostHtmlPath)) {
      const html = fs.readFileSync(hostHtmlPath, "utf8");
      expect(html).toContain("font-src 'self' data:");
      expect(html).toContain("font-family:codicon");
      expect(html).toContain("data:font/ttf;base64,");
      expect(html).toContain(".codicon[class*=");
      expect(html).not.toMatch(
        /codechat|codewave|@wave\/|wave-agent-sdk|wave-webview/i,
      );
    }
  });

  it("syncWebview copies the sibling webview bundle and generates the Lewis host page", () => {
    expect(
      fs.existsSync(path.resolve(workspaceRoot, "packages", "webview", "package.json")),
    ).toBe(true);
    const sync = readFile("scripts/syncWebview.mjs");
    // Resolves packages/webview as a sibling of packages/desktop.
    expect(sync).toContain("../webview/dist");
    expect(sync).toContain("../webview/theme");
    for (const file of [
      "chat.js",
      "chat.css",
      "terminal.js",
      "terminal.css",
      "editor.js",
      "theme-base-dark.css",
      "theme-base-light.css",
    ]) {
      expect(sync).toContain(file);
    }
    expect(sync).toContain("pnpm --filter @lewis617/lewis-webview compile");
    // No S1 placeholder shell is generated anymore.
    expect(sync).not.toContain("桌面界面尚未安装");
    expect(sync).not.toMatch(/placeholder\.js/i);
    // Lewis host page shell with both theme variable sets inlined.
    expect(sync).toContain("<title>Lewis</title>");
    expect(sync).toContain('lang="zh-CN" data-theme="dark"');
    expect(sync).not.toContain("data-host");
    expect(sync).toContain('<div id="root"></div>');
    expect(sync).toContain('<script src="./chat.js"></script>');
    expect(sync).toContain(':root[data-theme="${theme}"] {');
    // CSP keeps the renderer local-only: no network, inline theme CSS allowed.
    for (const directive of [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: https:",
      "font-src 'self' data:",
      "connect-src 'none'",
    ]) {
      expect(sync).toContain(directive);
    }
    expect(sync).not.toMatch(/CodeWave|CodeChat/i);
    // Generated webview output stays ignored by git.
    expect(readFile(".gitignore")).toMatch(/^webview\/$/m);
  });

  it("app, tray, scheme, config and log paths are Lewis-branded", () => {
    const index = readFile("src/main/index.ts");
    expect(index).toContain('title: "Lewis"');
    expect(index).toContain('app.setAppUserModelId("com.lewis.desktop")');
    expect(index).toContain('preload.cjs');
    expect(index).toContain("lewis-desktop-dev");
    expect(readFile("src/main/tray.ts")).toContain('TRAY_TOOLTIP = "Lewis"');
    expect(readFile("src/main/tray.ts")).toContain("显示 Lewis");
    expect(readFile("src/main/deepLink.ts")).toContain(
      'DEEP_LINK_SCHEME = "lewis"',
    );
    expect(readFile("src/main/configStore.ts")).toContain(
      '"lewis-desktop.json"',
    );
    const hostLog = readFile("src/main/hostLog.ts");
    expect(hostLog).toContain('path.join(os.homedir(), ".lewis", "logs")');
    expect(hostLog).toContain('"desktop.log"');
    expect(hostLog).toContain("LEWIS_LOGS_DIR");
    const transport = readFile("src/main/daemon/transport.ts");
    expect(transport).toContain("LEWIS_CLI_PATH");
    // CLI entry and daemon log path come from the shared ~/.lewis layout
    // (resolveCliEntry publishes into ~/.lewis/cli; defaultDaemonLogPath is
    // ~/.lewis/logs/daemon.log).
    expect(transport).toContain("bundledCliDir");
    expect(transport).toContain("resolveCliEntry");
    expect(transport).toContain("defaultDaemonLogPath");
    expect(transport).toContain("内置 CLI 缺失");
  });

  it("source and scripts contain no CodeChat, mods, auto-update, or legacy wave traces", () => {
    const files = [
      ...listTextFiles(path.join(packageRoot, "src", "main")),
      ...listTextFiles(path.join(packageRoot, "scripts")),
    ];
    const hits = findForbidden(files, SOURCE_FORBIDDEN);
    expect(hits).toEqual([]);
  });

  it("built dist artifacts contain no CodeChat, mods, auto-update, or legacy wave traces", () => {
    const distDir = path.join(packageRoot, "dist");
    if (!fs.existsSync(distDir)) return;
    const expected = [
      "main/index.cjs",
      "main/preload.cjs",
      "main/pickerPreload.cjs",
    ];
    for (const relative of expected) {
      expect(fs.existsSync(path.join(distDir, relative))).toBe(true);
    }
    const files = listTextFiles(distDir);
    const hits = findForbidden(files, [
      ...SOURCE_FORBIDDEN,
      { label: "legacy CLI resource", re: /resources\/wave-cli/ },
    ]);
    expect(hits).toEqual([]);
  });
});
