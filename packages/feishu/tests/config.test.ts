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
import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveDaemonSocket } from "@lewis617/lewis/host";

import { defaultCliSourceDir, defaultWorkdir, loadConfig } from "../src/config.js";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const hostState = vi.hoisted(() => ({
  resolveCalls: [] as Array<Record<string, unknown>>,
  resolved: "/shared/lewis/cli/bin/lewis.js" as string | undefined,
}));

// loadConfig must not publish a copy into the real ~/.lewis/cli under test;
// only resolveCliEntry is replaced, resolveDaemonSocket stays real.
vi.mock("@lewis617/lewis/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lewis617/lewis/host")>();
  return {
    ...actual,
    resolveCliEntry: (options: Record<string, unknown>): string | undefined => {
      hostState.resolveCalls.push(options);
      return hostState.resolved;
    },
  };
});

const tempDirs: string[] = [];

afterEach(() => {
  hostState.resolveCalls = [];
  hostState.resolved = "/shared/lewis/cli/bin/lewis.js";
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "lewis-feishu-config-"));
  tempDirs.push(dir);
  return dir;
}

function writeCliPackage(packageDir: string): void {
  mkdirSync(path.join(packageDir, "bin"), { recursive: true });
  writeFileSync(path.join(packageDir, "package.json"), JSON.stringify({ version: "1.2.3" }));
  writeFileSync(path.join(packageDir, "bin", "lewis.js"), "#!/usr/bin/env node\n");
}

describe("loadConfig", () => {
  it("publishes the sibling CLI package into the shared copy and defaults workdir to ~/.lewis/workspace", () => {
    const config = loadConfig({}, undefined);
    const cliDir = path.resolve(packageRoot, "..", "cli");

    expect(config.lewisBin).toBe("/shared/lewis/cli/bin/lewis.js");
    expect(hostState.resolveCalls).toHaveLength(1);
    expect(hostState.resolveCalls[0]).toMatchObject({
      bundledDir: cliDir,
      envOverrides: ["LEWIS_BIN"],
      env: {},
    });
    const missingSourceError = hostState.resolveCalls[0].missingSourceError as (
      entry: string,
    ) => string;
    expect(missingSourceError(path.join(cliDir, "bin", "lewis.js"))).toContain(
      "pnpm run build",
    );

    const expectedWorkdir = path.join(os.homedir(), ".lewis", "workspace");
    expect(defaultWorkdir()).toBe(expectedWorkdir);
    expect(config.workdir).toBe(expectedWorkdir);
    expect(config.daemonSocket).toBe(
      resolveDaemonSocket(
        process.platform,
        path.join(os.homedir(), ".lewis", "daemon.sock"),
      ),
    );
  });

  it("keeps LEWIS_BIN as an explicit override", () => {
    hostState.resolved = "/custom/lewis.js";
    const env = { LEWIS_BIN: "/custom/lewis.js" };
    expect(loadConfig(env, undefined).lewisBin).toBe("/custom/lewis.js");
    expect(hostState.resolveCalls[0]).toMatchObject({
      envOverrides: ["LEWIS_BIN"],
      env,
    });
  });

  it("throws when no CLI entry can be resolved", () => {
    hostState.resolved = undefined;
    expect(() => loadConfig({}, undefined)).toThrow("LEWIS_BIN");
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

describe("defaultCliSourceDir", () => {
  it("finds the sibling CLI package in either packages/cli or packages/lewis layout", () => {
    const workspace = tempWorkspace();
    const moduleDir = path.join(workspace, "packages", "feishu", "dist");
    const cliDir = path.join(workspace, "packages", "cli");
    const lewisDir = path.join(workspace, "packages", "lewis");
    mkdirSync(moduleDir, { recursive: true });
    writeCliPackage(cliDir);
    expect(defaultCliSourceDir(moduleDir)).toBe(cliDir);

    writeCliPackage(lewisDir);
    expect(defaultCliSourceDir(moduleDir)).toBe(cliDir);

    rmSync(cliDir, { recursive: true, force: true });
    expect(defaultCliSourceDir(moduleDir)).toBe(lewisDir);
  });

  it("resolves the repo sibling CLI from source and bundled layouts", () => {
    const expected = path.resolve(packageRoot, "..", "cli");
    expect(defaultCliSourceDir()).toBe(expected);
    expect(defaultCliSourceDir(path.join(packageRoot, "dist"))).toBe(expected);
    expect(existsSync(path.join(expected, "bin", "lewis.js"))).toBe(true);
  });

  it("throws when no sibling CLI package exists", () => {
    const workspace = tempWorkspace();
    const moduleDir = path.join(workspace, "packages", "feishu", "dist");
    mkdirSync(moduleDir, { recursive: true });
    expect(() => defaultCliSourceDir(moduleDir)).toThrow(
      "Cannot find the lewis CLI package",
    );
  });
});

describe("portability", () => {
  it("has no hardcoded personal home paths in src or README", () => {
    const srcDir = path.join(packageRoot, "src");
    const srcFiles = readdirSync(srcDir, { recursive: true })
      .map((entry) => entry.toString())
      .filter((entry) => /\.(ts|tsx|md|json)$/.test(entry))
      .map((entry) => path.join(srcDir, entry));
    const files = [...srcFiles, path.join(packageRoot, "README.md")];
    expect(files.length).toBeGreaterThan(0);

    // Any /home/<user> or /Users/<user> absolute path is machine-specific.
    const personalHomePath = /\/(?:home|Users)\/[A-Za-z0-9._-]+/;
    const offenders = files.filter((file) =>
      personalHomePath.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
