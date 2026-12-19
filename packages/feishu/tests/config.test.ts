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
});
