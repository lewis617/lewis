import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { DEFAULT_WORKDIR, loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("defaults lewisBin to packages/lewis/bin/lewis.js and keeps the repo workdir", () => {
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
    expect(DEFAULT_WORKDIR).toBe("/home/liuyiqi/github/lewis");
    expect(config.workdir).toBe(DEFAULT_WORKDIR);
  });

  it("disables the per-turn wall-clock timeout by default and keeps it opt-in", () => {
    expect(loadConfig({}, undefined).turnTimeoutMs).toBe(0);
    expect(loadConfig({ LEWIS_BRIDGE_TIMEOUT_MS: "0" }, undefined).turnTimeoutMs).toBe(0);
    expect(
      loadConfig({ LEWIS_BRIDGE_TIMEOUT_MS: "600000" }, undefined).turnTimeoutMs,
    ).toBe(600_000);
  });
});
