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
      mac: { identity: unknown; hardenedRuntime: unknown; notarize: unknown };
      win: { target: unknown };
      asar?: boolean;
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
    ]) {
      expect(fs.existsSync(path.join(packageRoot, "scripts", script))).toBe(true);
    }
    const gitignore = readFile(".gitignore");
    expect(gitignore).not.toMatch(/wave|bundleCli/i);
    const scriptNames = fs.readdirSync(path.join(packageRoot, "scripts"));
    expect(
      scriptNames.filter((name) =>
        /releaseNotes|bundleCli|binaryResolver|install\.mjs/.test(name),
      ),
    ).toEqual([]);
    expect(pkg.scripts).toMatchObject({
      "sync:webview": "node scripts/syncWebview.mjs",
      prerun: "node scripts/prerun.mjs",
      run: "pnpm run compile && node scripts/dev.mjs",
    });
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
    expect(sync).toContain(
      'lang="zh-CN" data-theme="dark" data-host="desktop"',
    );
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
    expect(transport).toContain(
      'path.join(os.homedir(), ".lewis", "logs", "daemon.log")',
    );
    expect(transport).toContain("packages/cli/bin/lewis.js");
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
