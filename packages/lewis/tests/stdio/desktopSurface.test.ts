import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AgentBridge } from "../../src/stdio/agentBridge.js";
import { METHOD_NOT_FOUND } from "../../src/stdio/protocol.js";
import * as host from "../../src/host/index.js";

const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

const EXCLUDED_CODECAT_MODS_METHODS = [
  "remoteControlStatus",
  "remoteControlConnect",
  "remoteControlDisconnect",
  "modPanelEvent",
  "modPaneView",
  "getModPanels",
  "modPanelRender",
  "modBandRender",
  "modPromptHintRender",
  "modPromptFillResult",
  "modPromptReadResult",
  "modPromptSuggestResult",
  "promptEdit",
  "modCopyResult",
  "writeArtifactFile",
  "artifactGalleryList",
  "artifactShareView",
  "artifactShareSave",
  "artifactDelete",
  "artifactMembersSearch",
  "getAuthStatus",
  "getAccountInfo",
  "login",
  "logout",
  "installGitCredentialHelper",
  "authUrl",
  "getCompletion",
  "reportCompletionOutcome",
  "reportNextEditOutcome",
  "getNextEdit",
];

const REQUIRED_HOST_METHODS = [
  "getMessages",
  "getTranscriptOutline",
  "exportTranscript",
  "getImagePreview",
  "getTextPreview",
  "listDirectories",
  "listDirectoryEntries",
  "listGitBranches",
  "getWorkspaceDiff",
  "getWorktreeChanges",
  "getUserSettings",
  "updateUserSettings",
  "getViewMode",
];

function readSource(relativePath: string): string {
  return readFileSync(path.join(PACKAGE_ROOT, relativePath), "utf8");
}

function sourceFilesUnder(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...sourceFilesUnder(full));
    else if (/\.(ts|tsx|mjs)$/.test(entry.name)) files.push(full);
  }
  return files;
}

describe("desktop protocol surface", () => {
  it("declares the S0 host methods and excludes CodeChat / mods / completion methods", () => {
    const protocol = readSource("src/core/types/stdioProtocol.ts");
    for (const method of REQUIRED_HOST_METHODS) {
      expect(protocol).toContain(`"${method}"`);
    }
    for (const method of EXCLUDED_CODECAT_MODS_METHODS) {
      expect(protocol).not.toMatch(new RegExp(`\\b${method}\\b`));
    }
  });

  it("keeps excluded methods out of the bridge switch and answers Method-not-found", async () => {
    const bridgeSource = readSource("src/stdio/agentBridge.ts");
    for (const method of EXCLUDED_CODECAT_MODS_METHODS) {
      expect(bridgeSource).not.toMatch(new RegExp(`case "${method}"`));
    }
    const bridge = new AgentBridge({ emit: () => {} });
    for (const method of [
      "writeArtifactFile",
      "getAuthStatus",
      "modPanelRender",
      "getCompletion",
      "remoteControlConnect",
    ]) {
      await expect(
        bridge.handleRequest(method as never, {}, "s1"),
      ).rejects.toMatchObject({ code: METHOD_NOT_FOUND });
    }
  });

  it("exports the narrow host surface without CodeChat / mods symbols or the CLI barrel", () => {
    const hostSource = readSource("src/host/index.ts");
    expect(hostSource).not.toContain('from "../core/index.js"');
    expect(hostSource).not.toContain('from "../index.js"');
    expect(hostSource).toContain('from "./client/daemonClient.js"');

    const exported = Object.keys(host);
    expect(exported).toContain("LewisDaemonClient");
    expect(exported).toContain("readUserPreferenceSettings");
    expect(exported).toContain("isRequest");
    expect(exported).toContain("takeTailFromMemory");
    expect(exported).toContain("contextLengthToContextWindow");
    for (const name of exported) {
      expect(name).not.toMatch(
        /^(Mod|mod(M|P|S|T|R)|CodeChat|Artifact|writeArtifact|remoteControl|getAuthStatus|getAccountInfo|login$|logout$|installGitCredential)/,
      );
    }
  });

  it("removes the CLI mods subsystem while keeping plugins / skills / MCP", () => {
    for (const gone of [
      "src/core/mods",
      "src/core/managers/modManager.ts",
      "src/core/types/mods.ts",
      "src/core/builtin/plugins.ts",
      "src/components/mods",
    ]) {
      expect(existsSync(path.join(PACKAGE_ROOT, gone)), gone).toBe(false);
    }
    for (const kept of [
      "src/core/managers/pluginManager.ts",
      "src/core/managers/skillManager.ts",
      "src/core/managers/mcpManager.ts",
      "src/core/services/pluginLoader.ts",
    ]) {
      expect(existsSync(path.join(PACKAGE_ROOT, kept)), kept).toBe(true);
    }
    const forbidden =
      /(?:ModManager|modManager|ModPrompt|ModSurface|ModPane|ModRaster|ModTreeView|modPanel|modPrompt|MODS\.md|@core\/mods|types\/mods|core\/mods|classic\.)/;
    const hits: string[] = [];
    for (const file of sourceFilesUnder(path.join(PACKAGE_ROOT, "src"))) {
      const content = readFileSync(file, "utf8");
      if (forbidden.test(content)) {
        hits.push(path.relative(PACKAGE_ROOT, file));
      }
    }
    expect(hits).toEqual([]);
  });
});

describe("desktop filesystem and git RPCs", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "lewis-desktop-surface-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("lists directories and one level of entries with dirs-first order and junk filtering", async () => {
    mkdirSync(path.join(root, "alpha"));
    mkdirSync(path.join(root, "beta"));
    writeFileSync(path.join(root, "z.txt"), "z");
    writeFileSync(path.join(root, "a.txt"), "a");
    writeFileSync(path.join(root, ".DS_Store"), "junk");

    const bridge = new AgentBridge({ emit: () => {} });
    const dirs = (await bridge.handleRequest("listDirectories", {
      dir: root,
    })) as { resolvedPath: string; dirs: string[] };
    expect(dirs.resolvedPath).toBe(realpathSync(root));
    expect(dirs.dirs).toEqual(["alpha", "beta"]);

    const entries = (await bridge.handleRequest("listDirectoryEntries", {
      dir: root,
    })) as {
      resolvedPath: string;
      entries: Array<{ name: string; type: "dir" | "file" }>;
      total: number;
    };
    expect(entries.resolvedPath).toBe(realpathSync(root));
    expect(entries.entries).toEqual([
      { name: "alpha", type: "dir" },
      { name: "beta", type: "dir" },
      { name: "a.txt", type: "file" },
      { name: "z.txt", type: "file" },
    ]);
    expect(entries.total).toBe(4);
  });

  it(
    "answers listGitBranches and getWorkspaceDiff from a real repository",
    async () => {
      const git = (args: string[]) =>
        execFileSync("git", args, { cwd: root, stdio: "ignore" });
      git(["init", "-q"]);
      git(["symbolic-ref", "HEAD", "refs/heads/main"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test"]);
      writeFileSync(path.join(root, "a.txt"), "hello\n");
      git(["add", "a.txt"]);
      git(["commit", "-q", "-m", "init"]);
      git(["branch", "feature"]);
      writeFileSync(path.join(root, "a.txt"), "hello\nworld\n");
      writeFileSync(path.join(root, "new.txt"), "new\n");

      const bridge = new AgentBridge({ emit: () => {} });
      const branches = (await bridge.handleRequest("listGitBranches", {
        workdir: root,
      })) as { branches: string[]; current: string | null };
      expect(branches.branches).toEqual(
        expect.arrayContaining(["main", "feature"]),
      );
      expect(branches.current).toBe("main");

      const diff = (await bridge.handleRequest("getWorkspaceDiff", {
        workdir: root,
        scope: "uncommitted",
      })) as {
        kind: string;
        files?: Array<{ path: string; status: string }>;
      };
      expect(diff.kind).toBe("ok");
      expect(diff.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "a.txt", status: "modified" }),
          expect.objectContaining({ path: "new.txt", status: "untracked" }),
        ]),
      );
    },
    15_000,
  );
});
