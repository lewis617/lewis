import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { defaultWorkdir, loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("defaults lewisBin to packages/lewis/bin/lewis.js and falls back to the startup cwd", () => {
    const config = loadConfig({}, undefined);

    expect(config.lewisBin).toBe(
      path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "..",
        "lewis",
        "bin",
        "lewis.js",
      ),
    );
    expect(existsSync(config.lewisBin)).toBe(true);
    expect(defaultWorkdir()).toBe(process.cwd());
    expect(config.workdir).toBe(process.cwd());
  });

  it("resolves workdir as env > credentials file > startup cwd", () => {
    // env wins over both the credentials file and the cwd fallback.
    expect(
      loadConfig({ LEWIS_BRIDGE_WORKDIR: "/env/workdir" }, "/creds/workdir").workdir,
    ).toBe("/env/workdir");
    // credentials file wins over the cwd fallback and is trimmed.
    expect(loadConfig({}, "  /creds/workdir  ").workdir).toBe("/creds/workdir");
    // blank env / creds values fall through to the cwd fallback.
    expect(
      loadConfig({ LEWIS_BRIDGE_WORKDIR: "   " }, "   ").workdir,
    ).toBe(process.cwd());
    expect(loadConfig({}, undefined).workdir).toBe(process.cwd());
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
