import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

describe("package entrypoints", () => {
  it("exposes main + an executable thin bin that loads dist/index.js", () => {
    const pkg = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ) as {
      main?: string;
      bin?: Record<string, string>;
    };
    expect(pkg.main).toBe("dist/index.js");
    expect(pkg.bin).toEqual({
      "lewis-feishu-bridge": "bin/lewis-feishu-bridge.js",
    });

    const binPath = path.join(
      packageRoot,
      pkg.bin?.["lewis-feishu-bridge"] ?? "",
    );
    expect(existsSync(binPath)).toBe(true);
    const binSource = readFileSync(binPath, "utf8");
    expect(binSource.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(binSource).toContain("../dist/index.js");
    if (process.platform !== "win32") {
      expect(statSync(binPath).mode & 0o111).not.toBe(0);
    }
  });
});
