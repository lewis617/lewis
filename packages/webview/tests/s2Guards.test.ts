import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir: string, predicate: (file: string) => boolean): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, predicate));
    else if (predicate(full)) out.push(full);
  }
  return out;
}

const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");
const sourceFiles = [
  ...walk(path.join(ROOT, "src"), (f) => /\.(ts|tsx|css)$/.test(f)),
  ...walk(path.join(ROOT, "theme"), (f) => f.endsWith(".css")),
];

describe("S2 webview desktop subset guards", () => {
  it("contains no CodeChat/Wave branding or removed backend coupling", () => {
    const banned = [
      /codechat/i,
      /codewave/i,
      /\bwave\b/i,
      /~\.wave\b/,
      /@wave\//,
      /wave-agent-sdk/,
      /wave-webview-fixtures/,
      /remote-page/i,
      /remoteControl/i,
      /RemoteSession/,
      /RemoteResume/,
      /AccountCard/,
      /ArtifactsPage/,
      /ArtifactCard/,
      /SettingsRemoteControl/,
      /ModPanel/,
      /ModIdePanes/,
      /ModAbovePrompt/,
      /modPanel/,
      /modBand/,
      /modPrompt/,
      /desktopArtifacts/,
      /uploadFilesToArtifacts/,
      /desktopRefreshAccountUsage/,
      /desktopSaveSshConnection/,
      /desktopDeleteSshConnection/,
      /desktopListRemoteDir/,
      /desktopSelectRemotePath/,
      /desktop-host-item-edit/,
      /desktop-host-item-hint/,
      /desktop-host-add-input/,
      /desktop-host-menu-group/,
      /desktop-host-menu-pinned/,
      /desktop-session-group-host/,
      /desktop-remote-browser/,
      /message-file-card/,
      /artifact-card/,
      /settings-remote-/,
      /mod-suggestion/,
      /data-mod-dock/,
      /data-host-kind="ssh"/,
      /\bartifact\b/i,
      /setUpdateChannel/,
      /desktopUpdateRestart/,
      /settings-preview-entry/,
      /plan-preview-entry/,
      /qrcode\.react/,
    ];
    const hits: string[] = [];
    for (const file of sourceFiles) {
      const text = readFileSync(file, "utf8");
      for (const pattern of banned) {
        if (pattern.test(text)) hits.push(`${rel(file)}: ${pattern}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("removes IDE-only preference keys, editor host CSS and remote-page CSS", () => {
    const banned = [
      /completionModel/,
      /completionEnabled/,
      /nextEditEnabled/,
      /enableKnowledgeBase/,
      /data-host(?!-)/,
      /\[data-remote-page\]/,
    ];
    const hits: string[] = [];
    for (const file of sourceFiles) {
      const text = readFileSync(file, "utf8");
      for (const pattern of banned) {
        if (pattern.test(text)) hits.push(`${rel(file)}: ${pattern}`);
      }
    }
    expect(hits).toEqual([]);
    for (const deleted of [
      "src/styles/remote-page.css",
      "src/styles/plugin-controls.css",
      "src/styles/plugin-typography.css",
      "src/styles/ArtifactsPage.css",
      "src/styles/AccountCard.css",
      "src/components/AccountCard.tsx",
      "src/components/ArtifactsPage.tsx",
      "src/components/RemoteSessionListPage.tsx",
      "src/components/SettingsRemoteControlView.tsx",
      "src/components/ModPanelRenderer.tsx",
      "src/settings-preview-entry.tsx",
      "src/plan-preview-entry.ts",
    ]) {
      expect(existsSync(path.join(ROOT, deleted)), deleted).toBe(false);
    }
  });

  it("never imports the CLI runtime or non-host @lewis617/lewis subpath", () => {
    const hits: string[] = [];
    for (const file of sourceFiles.filter((f) => /\.(ts|tsx)$/.test(f))) {
      const text = readFileSync(file, "utf8");
      const imports = text.matchAll(
        /(?:import|export)\s+(type\s+)?[^;]*?from\s+["']([^"']+)["']/g,
      );
      for (const match of imports) {
        const source = match[2];
        if (!source.startsWith("@lewis617/lewis")) continue;
        // Only the narrow host entry is allowed. Type-only imports are erased;
        // value imports (shared pure constants) are allowed from /host only.
        if (source !== "@lewis617/lewis/host") {
          hits.push(`${rel(file)}: ${source}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it("keeps the package surface desktop-only", () => {
    const pkg = JSON.parse(
      readFileSync(path.join(ROOT, "package.json"), "utf8"),
    ) as {
      name: string;
      private?: boolean;
      scripts?: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.name).toBe("@lewis617/lewis-webview");
    expect(pkg.private).toBe(true);
    for (const script of ["compile", "build", "type-check", "lint", "test"]) {
      expect(pkg.scripts?.[script], script).toBeTruthy();
    }
    for (const script of Object.keys(pkg.scripts ?? {})) {
      expect(script).not.toMatch(/remote|prototype|e2e|demo|preview/);
    }
    const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    expect(allDeps["qrcode.react"]).toBeUndefined();
    expect(allDeps["wave-agent-sdk"]).toBeUndefined();
    expect(allDeps["wave-webview-fixtures"]).toBeUndefined();

    const esbuild = readFileSync(path.join(ROOT, "esbuild.config.mjs"), "utf8");
    expect(esbuild).not.toMatch(/remote|prototype|plan-preview|settings-preview/);
    expect(esbuild).toContain("src/index.tsx");
    expect(esbuild).toContain("src/terminal-entry.ts");
    expect(esbuild).toContain("src/editor-entry.ts");
  });

  it("builds the expected desktop bundles with sane sizes and no removed coupling", () => {
    const dist = path.join(ROOT, "dist");
    const expected = [
      "chat.js",
      "chat.css",
      "terminal.js",
      "terminal.css",
      "editor.js",
    ];
    for (const name of expected) {
      const full = path.join(dist, name);
      expect(existsSync(full), name).toBe(true);
      expect(statSync(full).size, name).toBeGreaterThan(0);
    }
    const files = readdirSync(dist);
    expect(files.sort()).not.toContain("placeholder.js");

    const sizes: Record<string, number> = {};
    for (const name of files) {
      const text = readFileSync(path.join(dist, name), "utf8");
      sizes[name] = Buffer.byteLength(text);
      expect(text, name).not.toMatch(
        /codechat|codewave|@wave\/|~\.wave|electron-updater|remoteControl|uploadFilesToArtifacts|desktopArtifacts/,
      );
      expect(text, name).not.toMatch(
        /\bartifacts\b/i,
      );
      expect(text, name).not.toMatch(
        /desktop-host-item-edit|desktop-host-item-hint|desktop-host-add-input|desktop-host-menu-group|desktop-host-menu-pinned|desktop-session-group-host|desktop-remote-browser|message-file-card|artifact-card|settings-remote-|mod-suggestion|data-mod-dock|data-host-kind="ssh"/,
      );
      expect(text, name).not.toMatch(
        /completionModel|completionEnabled|nextEditEnabled|enableKnowledgeBase/,
      );
    }
    // chat.js carries React + mermaid (inlined, ~10.7 MB) + marked +
    // highlight.js; keep a ceiling so an accidental runtime import regression
    // is caught.
    expect(sizes["chat.js"]).toBeLessThan(12 * 1024 * 1024);
    expect(sizes["terminal.js"]).toBeLessThan(2 * 1024 * 1024);
    expect(sizes["editor.js"]).toBeLessThan(2 * 1024 * 1024);
  });
});
