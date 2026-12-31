import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function read(relative: string): string {
  return readFileSync(path.join(ROOT, relative), "utf8");
}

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

const ICON_WRAPPER_FILES = [
  "src/components/HeaderIcons.tsx",
  "src/components/FilePaneToolbarIcons.tsx",
  "src/components/ChevronIcon.tsx",
  "src/components/CloseTabIcon.tsx",
  "src/components/FolderIcon.tsx",
  "src/components/GitBranchIcon.tsx",
  "src/components/HistoryIcon.tsx",
  "src/components/PanelKindIcon.tsx",
  "src/components/MessageActionButton.tsx",
  "src/components/ToastStack.tsx",
];

function validCodiconNames(): Set<string> {
  const css = read("node_modules/@vscode/codicons/dist/codicon.css");
  return new Set(
    [...css.matchAll(/\.codicon-([a-z0-9]+(?:-[a-z0-9]+)*)/g)].map((m) => m[1]),
  );
}

describe("S3 codicon icon migration guards", () => {
  it("uses @vscode/codicons for the shared icon wrappers and key glyph mappings", () => {
    const pkg = JSON.parse(read("package.json")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(deps["@vscode/codicons"]).toBeTruthy();
    expect(read("src/index.tsx")).toContain("@vscode/codicons/dist/codicon.css");

    for (const file of ICON_WRAPPER_FILES) {
      const text = read(file);
      expect(text, file).toMatch(/codicon/);
      expect(text, file).not.toContain("<svg");
    }

    const header = read("src/components/HeaderIcons.tsx");
    expect(header).toContain("codicon codicon-${name}");
    for (const name of [
      "add",
      "arrow-down",
      "arrow-left",
      "arrow-right",
      "arrow-up",
      "browser",
      "check-all",
      "checklist",
      "chevron-down",
      "chevron-right",
      "clock",
      "close",
      "code",
      "comment-add",
      "cursor",
      "device-desktop",
      "edit",
      "ellipsis",
      "extensions",
      "eye",
      "folder",
      "gear",
      "git-compare",
      "history",
      "info",
      "keyboard",
      "layout-panel-off",
      "layout-panel-right",
      "layout-sidebar-left",
      "layout-sidebar-left-off",
      "link-external",
      "mcp",
      "open-preview",
      "question",
      "refresh",
      "robot",
      "root-folder",
      "screen-full",
      "screen-normal",
      "search",
      "server",
      "settings",
      "shield",
      "sparkle",
      "split-horizontal",
      "terminal",
      "terminal-linux",
      "trash",
      "warning",
    ]) {
      expect(header, name).toContain('iconClass("' + name + '"');
    }
    expect(header).toContain('iconClass("loading"');
    expect(header).toContain("codicon-modifier-spin");
    expect(header).toContain("codicon-circle-filled");

    const toolbar = read("src/components/FilePaneToolbarIcons.tsx");
    for (const name of [
      "clippy",
      "code",
      "comment",
      "copy",
      "eye",
      "list-selection",
      "list-tree",
    ]) {
      expect(toolbar, name).toContain('iconClass("' + name + '"');
    }

    const chevron = read("src/components/ChevronIcon.tsx");
    expect(chevron).toContain("codicon-chevron-down");
    expect(chevron).toContain("codicon-chevron-right");
    const folder = read("src/components/FolderIcon.tsx");
    expect(folder).toContain("codicon-folder-opened");
    expect(folder).toContain('"codicon-folder"');
    expect(read("src/components/GitBranchIcon.tsx")).toContain("codicon-git-branch");
    expect(read("src/components/HistoryIcon.tsx")).toContain("codicon-history");
    expect(read("src/components/CloseTabIcon.tsx")).toContain("codicon-close");

    const panelKind = read("src/components/PanelKindIcon.tsx");
    for (const [kind, glyph] of Object.entries({
      preview: "globe",
      plan: "note",
      diff: "diff",
      terminal: "terminal",
      file: "file",
      tasks: "tasklist",
    })) {
      expect(panelKind).toMatch(new RegExp(kind + ': "' + glyph + '"'));
    }

    expect(read("src/components/MessageActionButton.tsx")).toContain(
      "codicon codicon-${icon}",
    );
    const toast = read("src/components/ToastStack.tsx");
    for (const [kind, glyph] of Object.entries({
      success: "pass",
      error: "error",
      info: "info",
    })) {
      expect(toast).toMatch(new RegExp(kind + ': "' + glyph + '"'));
    }
    expect(toast).toContain("codicon-loading");
    expect(toast).toContain("codicon-modifier-spin");
    // The loading sweep paints the Lewis wordmark, not a codicon glyph.
    const loadingLogo = read("src/components/LoadingLogo.tsx");
    expect(loadingLogo).toContain("LewisLogo");
    expect(loadingLogo).not.toMatch(/codicon-/);
  });

  it("only references glyph names present in the installed @vscode/codicons set", () => {
    const valid = validCodiconNames();
    expect(valid.size).toBeGreaterThan(500);
    const errors: string[] = [];
    const used = new Set<string>();
    const add = (file: string, name: string, where: string) => {
      used.add(name);
      if (!valid.has(name)) errors.push(rel(file) + ": " + where + " -> " + name);
    };

    for (const file of walk(path.join(ROOT, "src"), (f) =>
      /\.(ts|tsx)$/.test(f),
    )) {
      const text = readFileSync(file, "utf8");
      for (const match of text.matchAll(
        /codicon-([a-z0-9]+(?:-[a-z0-9]+)*)(?![a-z0-9-])/g,
      )) {
        add(file, match[1], "codicon-" + match[1]);
      }
      for (const match of text.matchAll(
        /iconClass\(["']([a-z0-9]+(?:-[a-z0-9]+)*)["']/g,
      )) {
        add(file, match[1], "iconClass(" + match[1] + ")");
      }
    }

    for (const [relative, marker] of [
      ["src/components/PanelKindIcon.tsx", "const KIND_ICON"],
      ["src/components/ToastStack.tsx", "const TOAST_GLYPH"],
    ] as const) {
      const file = path.join(ROOT, relative);
      const text = read(relative);
      const start = text.indexOf(marker);
      const end = text.indexOf("};", start);
      expect(start, relative).toBeGreaterThanOrEqual(0);
      expect(end, relative).toBeGreaterThan(start);
      const block = text.slice(start, end);
      for (const match of block.matchAll(/: *"([a-z0-9]+(?:-[a-z0-9]+)*)"/g)) {
        add(file, match[1], "mapping " + match[1]);
      }
    }

    expect(errors).toEqual([]);
    expect(used.size).toBeGreaterThan(50);
    for (const name of [
      "device-desktop",
      "layout-sidebar-left-off",
      "terminal-linux",
    ]) {
      expect(used.has(name), name).toBe(true);
    }
  });

  it("removes retired SVG-only icon modules, exports and dead styles", () => {
    expect(
      existsSync(path.join(ROOT, "src/components/CommentChipIcon.tsx")),
    ).toBe(false);
    const files = walk(path.join(ROOT, "src"), (f) =>
      /\.(ts|tsx|css)$/.test(f),
    );
    const all = files.map((file) => readFileSync(file, "utf8")).join("\n");
    for (const retired of [
      "CommentChipIcon",
      "CommentChipIconProps",
      "DesktopComposerPlusIcon",
      "DesktopComposerSlashIcon",
      "QuotaIcon",
      "ChevronDownIcon",
      "LoadingArcIcon",
      "RewindIcon",
      "JumpToBackgroundIcon",
      "ForkFromMessageIcon",
      "FileTextIcon",
      "MoreMenuConsoleIcon",
      "MoreMenuLogOutIcon",
      "HelpCircleIcon",
      "GatewayIcon",
      "MachineIcon",
      "BellIcon",
      "BellRingIcon",
      "FileCodeIcon",
      "PencilIcon",
      "InfoIcon",
    ]) {
      expect(all, retired).not.toMatch(
        new RegExp("(^|[^A-Za-z0-9_])" + retired + "([^A-Za-z0-9_]|$)"),
      );
    }
    for (const deadToken of [
      "loading-arc",
      "cc-loading-spin",
      "comment-chip-shadow",
    ]) {
      expect(all, deadToken).not.toContain(deadToken);
    }

    // Non-codicon exceptions stay: per-filetype glyphs, the custom radio /
    // checkbox indicators, the context-usage ring, and the Lewis brand mark.
    expect(existsSync(path.join(ROOT, "src/components/FileTypeIcon.tsx"))).toBe(
      true,
    );
    expect(existsSync(path.join(ROOT, "src/components/pierreFileIcons.ts"))).toBe(
      true,
    );
    expect(read("src/components/FileTypeIcon.tsx")).toContain("file-type-icon");
    const rawSvgFiles = walk(path.join(ROOT, "src"), (f) => /\.tsx$/.test(f))
      .filter((file) => readFileSync(file, "utf8").includes("<svg"))
      .map((file) => path.basename(file))
      .sort();
    expect(rawSvgFiles).toEqual([
      "ConfirmationDialog.tsx",
      "ContextUsage.tsx",
      "FileTypeIcon.tsx",
      "LewisLogo.tsx",
    ]);
  });

  it("inlines the codicon font into dist/chat.css for the desktop CSP", () => {
    const cssPath = path.join(ROOT, "dist", "chat.css");
    expect(existsSync(cssPath)).toBe(true);
    const css = readFileSync(cssPath, "utf8");
    expect(css).toContain("@font-face");
    expect(css).toContain("font-family:codicon");
    expect(css).toContain("data:font/ttf;base64,");
    expect(css).toContain(".codicon[class*=");
    expect(css).toContain(".codicon-chat-sparkle");
    expect(css).not.toMatch(/codechat|codewave|@wave\//i);
  });
});
