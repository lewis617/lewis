import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultDaemonLogPath,
  findCliPackageLayout,
  ownCliPackageLayout,
  publishCliCopy,
  resolveCliEntry,
  sharedCliEntry,
} from "@core/utils/authoritativeCli.js";

let tmp: string;
let source: string;
let home: string;

function sha256(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function writeCliPackage(
  dir: string,
  content: { version?: string; bundle?: string } = {},
): void {
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist", "bundle"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: "@lewis617/lewis",
      version: content.version ?? "1.0.0",
    }),
  );
  fs.writeFileSync(path.join(dir, "bin", "lewis.js"), "#!/usr/bin/env node\n");
  fs.writeFileSync(
    path.join(dir, "dist", "bundle", "lewis.mjs"),
    content.bundle ?? "bundle-v1",
  );
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-authoritative-cli-"));
  source = path.join(tmp, "packages", "cli");
  home = path.join(tmp, "home", ".lewis", "cli");
  writeCliPackage(source);
  // Things a repo CLI package carries that must never be published.
  fs.mkdirSync(path.join(source, "src"), { recursive: true });
  fs.writeFileSync(path.join(source, "src", "index.ts"), "// source");
  fs.mkdirSync(path.join(source, "tests"), { recursive: true });
  fs.writeFileSync(path.join(source, "tests", "x.test.ts"), "// test");
  fs.mkdirSync(path.join(source, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(
    path.join(source, "node_modules", "dep", "index.js"),
    "// dep",
  );
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("publishCliCopy", () => {
  it("copies only bin, package.json and dist into the shared copy", () => {
    const entry = publishCliCopy(source, home);
    expect(entry).toBe(path.join(home, "bin", "lewis.js"));
    expect(fs.existsSync(entry)).toBe(true);
    expect(fs.readFileSync(path.join(home, "package.json"), "utf8")).toBe(
      fs.readFileSync(path.join(source, "package.json"), "utf8"),
    );
    expect(sha256(path.join(home, "dist", "bundle", "lewis.mjs"))).toBe(
      sha256(path.join(source, "dist", "bundle", "lewis.mjs")),
    );
    expect(fs.existsSync(path.join(home, "src"))).toBe(false);
    expect(fs.existsSync(path.join(home, "tests"))).toBe(false);
    expect(fs.existsSync(path.join(home, "node_modules"))).toBe(false);
  });

  it("leaves the shared node_modules directory untouched", () => {
    fs.mkdirSync(path.join(home, "node_modules", "dep"), { recursive: true });
    fs.writeFileSync(path.join(home, "node_modules", "dep", "keep.txt"), "keep");
    publishCliCopy(source, home);
    expect(
      fs.readFileSync(path.join(home, "node_modules", "dep", "keep.txt"), "utf8"),
    ).toBe("keep");
  });

  it("skips the copy when bundle and package.json bytes match", () => {
    publishCliCopy(source, home);
    // A marker inside dist survives only if the copy was not redone.
    const marker = path.join(home, "dist", "marker.txt");
    fs.writeFileSync(marker, "marker");
    const entry = publishCliCopy(source, home);
    expect(entry).toBe(path.join(home, "bin", "lewis.js"));
    expect(fs.existsSync(marker)).toBe(true);
  });

  it("refreshes when the bundle drifts and drops stale dist files", () => {
    publishCliCopy(source, home);
    const stale = path.join(home, "dist", "stale.txt");
    fs.writeFileSync(stale, "stale");
    writeCliPackage(source, { bundle: "bundle-v2" });
    publishCliCopy(source, home);
    expect(fs.existsSync(stale)).toBe(false);
    expect(
      fs.readFileSync(path.join(home, "dist", "bundle", "lewis.mjs"), "utf8"),
    ).toBe("bundle-v2");
  });

  it("refreshes when only the package.json version changes", () => {
    publishCliCopy(source, home);
    writeCliPackage(source, { version: "1.1.0", bundle: "bundle-v1" });
    publishCliCopy(source, home);
    const pkg = JSON.parse(
      fs.readFileSync(path.join(home, "package.json"), "utf8"),
    ) as { version: string };
    expect(pkg.version).toBe("1.1.0");
    expect(
      fs.readFileSync(path.join(home, "dist", "bundle", "lewis.mjs"), "utf8"),
    ).toBe("bundle-v1");
  });

  it("is a no-op when source and target are the same directory", () => {
    const entry = publishCliCopy(source, source);
    expect(entry).toBe(path.join(source, "bin", "lewis.js"));
    expect(fs.existsSync(path.join(source, "dist", "bundle", "lewis.mjs"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(source, "src", "index.ts"))).toBe(true);
    expect(
      fs.existsSync(path.join(source, "node_modules", "dep", "index.js")),
    ).toBe(true);
  });

  it("throws the caller message when the source is not a CLI package", () => {
    const missing = path.join(tmp, "nope");
    expect(() =>
      publishCliCopy(missing, home, {
        missingSourceError: (e) => "missing:" + e,
      }),
    ).toThrow("missing:" + path.join(missing, "bin", "lewis.js"));
  });
});

describe("resolveCliEntry", () => {
  it("returns an env override verbatim without touching the fs", () => {
    const entry = resolveCliEntry({
      bundledDir: source,
      targetHomeDir: home,
      envOverrides: ["LEWIS_BIN"],
      env: { LEWIS_BIN: "  /custom/lewis.js  " },
    });
    expect(entry).toBe("/custom/lewis.js");
    expect(fs.existsSync(path.join(home, "bin", "lewis.js"))).toBe(false);
  });

  it("publishes a bundledDir package into the shared copy", () => {
    const entry = resolveCliEntry({ bundledDir: source, targetHomeDir: home });
    expect(entry).toBe(sharedCliEntry(home));
    expect(fs.existsSync(entry as string)).toBe(true);
  });

  it("throws a caller error when the bundledDir is not a CLI package", () => {
    const empty = path.join(tmp, "empty");
    fs.mkdirSync(empty, { recursive: true });
    expect(() =>
      resolveCliEntry({
        bundledDir: empty,
        targetHomeDir: home,
        missingSourceError: (e) => "missing CLI (" + e + ")",
      }),
    ).toThrow("missing CLI (" + path.join(empty, "bin", "lewis.js") + ")");
  });

  it("falls back to an existing shared copy when there is nothing to publish", () => {
    // A vitest run is a source run: the module is not the CLI bundle itself.
    expect(ownCliPackageLayout()).toBeUndefined();
    expect(resolveCliEntry({ targetHomeDir: home })).toBeUndefined();
    publishCliCopy(source, home);
    expect(resolveCliEntry({ targetHomeDir: home })).toBe(sharedCliEntry(home));
  });
});

describe("layout helpers", () => {
  it("sharedCliEntry and defaultDaemonLogPath anchor under the user home", () => {
    expect(sharedCliEntry("/some/home")).toBe(
      path.join("/some/home", "bin", "lewis.js"),
    );
    expect(sharedCliEntry()).toBe(
      path.join(os.homedir(), ".lewis", "cli", "bin", "lewis.js"),
    );
    expect(defaultDaemonLogPath()).toBe(
      path.join(os.homedir(), ".lewis", "logs", "daemon.log"),
    );
  });

  it("findCliPackageLayout walks up to the package root within maxDepth", () => {
    const nested = path.join(source, "src", "core");
    expect(findCliPackageLayout(nested)?.root).toBe(path.resolve(source));
    expect(findCliPackageLayout(nested, 1)).toBeUndefined();
    expect(findCliPackageLayout(path.join(tmp, "home"))).toBeUndefined();
  });
});
