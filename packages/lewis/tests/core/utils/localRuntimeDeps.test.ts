import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const RUNTIME_PACKAGES = [
  "sharp",
  "@vscode/ripgrep",
  "wave-search-tools",
  "esbuild",
  "@anthropic-ai/sandbox-runtime",
] as const;

describe("local runtime dependencies", () => {
  const packageJsonUrl = new URL("../../../package.json", import.meta.url);
  const pkg = JSON.parse(readFileSync(packageJsonUrl, "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const requireFromRoot = createRequire(packageJsonUrl);

  it.each(RUNTIME_PACKAGES)(
    "declares %s as a direct dependency",
    (name) => {
      expect(pkg.dependencies?.[name]).toBeTruthy();
    },
  );

  it.each(RUNTIME_PACKAGES)(
    "resolves %s from the package's own node_modules",
    (name) => {
      expect(() => requireFromRoot.resolve(name)).not.toThrow();
    },
  );
});
