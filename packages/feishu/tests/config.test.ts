import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { defaultLewisBin, defaultWorkdir, loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("defaults lewisBin to packages/cli/bin/lewis.js and workdir to ~/.lewis/workspace", () => {
    const config = loadConfig({}, undefined);

    expect(config.lewisBin).toBe(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "..",
        "cli",
        "bin",
        "lewis.js",
      ),
    );
    expect(existsSync(config.lewisBin)).toBe(true);
    const expectedWorkdir = path.join(os.homedir(), ".lewis", "workspace");
    expect(defaultWorkdir()).toBe(expectedWorkdir);
    expect(config.workdir).toBe(expectedWorkdir);
    expect(loadConfig({ LEWIS_BIN: "/custom/lewis.js" }, undefined).lewisBin).toBe(
      "/custom/lewis.js",
    );
  });

  it("keeps defaultLewisBin working from the bundled dist location", () => {
    const packageRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
    );
    const expected = path.resolve(packageRoot, "..", "cli", "bin", "lewis.js");

    // Source layout (src/config.ts) and bundled layout (dist/index.js) both
    // live one directory under the package root.
    expect(defaultLewisBin()).toBe(expected);
    expect(defaultLewisBin(path.join(packageRoot, "dist"))).toBe(expected);
  });

  it("finds the sibling CLI in either packages/cli or packages/lewis layout", () => {
    const workspace = mkdtempSync(path.join(os.tmpdir(), "lewis-feishu-config-"));
    try {
      const moduleDir = path.join(workspace, "packages", "feishu", "dist");
      const cliBin = path.join(workspace, "packages", "cli", "bin", "lewis.js");
      mkdirSync(moduleDir, { recursive: true });
      mkdirSync(path.dirname(cliBin), { recursive: true });
      writeFileSync(cliBin, "#!/usr/bin/env node\n");
      expect(defaultLewisBin(moduleDir)).toBe(cliBin);

      const lewisBin = path.join(workspace, "packages", "lewis", "bin", "lewis.js");
      mkdirSync(path.dirname(lewisBin), { recursive: true });
      writeFileSync(lewisBin, "#!/usr/bin/env node\n");
      expect(defaultLewisBin(moduleDir)).toBe(cliBin);

      rmSync(path.dirname(cliBin), { recursive: true, force: true });
      expect(defaultLewisBin(moduleDir)).toBe(lewisBin);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("resolves workdir as env > credentials file > ~/.lewis/workspace", () => {
    const expectedWorkdir = path.join(os.homedir(), ".lewis", "workspace");
    // env wins over both the credentials file and the default fallback.
    expect(
      loadConfig({ LEWIS_BRIDGE_WORKDIR: "/env/workdir" }, "/creds/workdir").workdir,
    ).toBe("/env/workdir");
    // credentials file wins over the default fallback and is trimmed.
    expect(loadConfig({}, "  /creds/workdir  ").workdir).toBe("/creds/workdir");
    // blank env / creds values fall through to the default fallback.
    expect(
      loadConfig({ LEWIS_BRIDGE_WORKDIR: "   " }, "   ").workdir,
    ).toBe(expectedWorkdir);
    expect(loadConfig({}, undefined).workdir).toBe(expectedWorkdir);
    // the default does not depend on where the bridge was started from.
    expect(loadConfig({}, undefined).workdir).not.toBe(process.cwd());
  });

  it("defaults the sendFile MCP port to 0 and accepts explicit or invalid values via LEWIS_FEISHU_MCP_PORT", () => {
    expect(loadConfig({}, undefined).mcpPort).toBe(0);
    expect(loadConfig({ LEWIS_FEISHU_MCP_PORT: "0" }, undefined).mcpPort).toBe(0);
    expect(
      loadConfig({ LEWIS_FEISHU_MCP_PORT: "41891" }, undefined).mcpPort,
    ).toBe(41891);
    expect(
      loadConfig({ LEWIS_FEISHU_MCP_PORT: "not-a-port" }, undefined).mcpPort,
    ).toBe(0);
    expect(
      loadConfig({ LEWIS_FEISHU_MCP_PORT: "-7" }, undefined).mcpPort,
    ).toBe(0);
  });

  it("disables the per-turn wall-clock timeout by default and keeps it opt-in", () => {
    expect(loadConfig({}, undefined).turnTimeoutMs).toBe(0);
    expect(loadConfig({ LEWIS_BRIDGE_TIMEOUT_MS: "0" }, undefined).turnTimeoutMs).toBe(0);
    expect(
      loadConfig({ LEWIS_BRIDGE_TIMEOUT_MS: "600000" }, undefined).turnTimeoutMs,
    ).toBe(600_000);
  });
});

describe("portability", () => {
  it("has no hardcoded personal home paths in src or README", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const srcDir = path.join(root, "src");
    const srcFiles = readdirSync(srcDir, { recursive: true })
      .map((entry) => entry.toString())
      .filter((entry) => /\.(ts|tsx|md|json)$/.test(entry))
      .map((entry) => path.join(srcDir, entry));
    const files = [...srcFiles, path.join(root, "README.md")];
    expect(files.length).toBeGreaterThan(0);

    // Any /home/<user> or /Users/<user> absolute path is machine-specific.
    const personalHomePath = /\/(?:home|Users)\/[A-Za-z0-9._-]+/;
    const offenders = files.filter((file) =>
      personalHomePath.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
