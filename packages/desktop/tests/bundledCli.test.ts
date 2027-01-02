import { describe, it, expect, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { app } from "electron";

import { bundledCliDir, resolveLewisBin } from "../src/main/daemon/transport";

const SHIM = "// fake cli\n";
const BUNDLE_V1 = "bundle-v1";
const BUNDLE_V2 = "bundle-v2";

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** The three files a bundled CLI copy is: bin, dist/bundle, package.json. */
function writeCliFiles(dir: string, bundle = BUNDLE_V1): string {
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist", "bundle"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "lewis.js"), SHIM);
  fs.writeFileSync(path.join(dir, "dist", "bundle", "lewis.mjs"), bundle);
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({ name: "@lewis617/lewis", version: "1.7.7" }),
  );
  return dir;
}

/** `app.isPackaged` is read-only on the Electron type; the test mock is a plain object. */
function setPackaged(packaged: boolean): void {
  Object.defineProperty(app, "isPackaged", {
    value: packaged,
    configurable: true,
  });
}

function setResourcesRoot(resourcesRoot: string): void {
  Object.defineProperty(process, "resourcesPath", {
    value: resourcesRoot,
    configurable: true,
  });
}

function cleanupTemp(): void {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("bundledCliDir", () => {
  afterEach(() => {
    setPackaged(false);
    Reflect.deleteProperty(process, "resourcesPath");
  });

  it("reads <resources>/cli in a packaged app", () => {
    const resourcesRoot = tempDir("lewis-resources-");
    setPackaged(true);
    setResourcesRoot(resourcesRoot);

    expect(bundledCliDir()).toBe(path.join(resourcesRoot, "cli"));
  });

  it("reads <app>/resources/cli in dev", () => {
    expect(bundledCliDir()).toBe(
      path.join(app.getAppPath(), "resources", "cli"),
    );
  });
});

describe("resolveLewisBin", () => {
  afterEach(() => {
    setPackaged(false);
    Reflect.deleteProperty(process, "resourcesPath");
    cleanupTemp();
  });

  /** Point bundledCliDir() at a temp resources dir seeded with a bundled CLI. */
  function packagedApp(bundle = BUNDLE_V1): { resourcesRoot: string; bundled: string } {
    const resourcesRoot = tempDir("lewis-resources-");
    const bundled = writeCliFiles(path.join(resourcesRoot, "cli"), bundle);
    setPackaged(true);
    setResourcesRoot(resourcesRoot);
    return { resourcesRoot, bundled };
  }

  it("prefers LEWIS_CLI_PATH without touching the filesystem", () => {
    expect(
      resolveLewisBin({ env: { LEWIS_CLI_PATH: " /custom/lewis.js " } }),
    ).toBe("/custom/lewis.js");
  });

  it("publishes the bundled CLI into the shared copy on first use", () => {
    packagedApp();
    const targetHome = tempDir("lewis-cli-home-");
    const sharedModule = path.join(targetHome, "node_modules", "sharp", "x.js");
    fs.mkdirSync(path.dirname(sharedModule), { recursive: true });
    fs.writeFileSync(sharedModule, "downloaded earlier");

    const entry = resolveLewisBin({ env: {}, targetHomeDir: targetHome });

    expect(entry).toBe(path.join(targetHome, "bin", "lewis.js"));
    expect(fs.readFileSync(entry, "utf8")).toBe(SHIM);
    expect(
      fs.readFileSync(path.join(targetHome, "dist", "bundle", "lewis.mjs"), "utf8"),
    ).toBe(BUNDLE_V1);
    expect(fs.existsSync(path.join(targetHome, "package.json"))).toBe(true);
    expect(fs.readFileSync(sharedModule, "utf8")).toBe("downloaded earlier");
  });

  it("refreshes the shared copy when the bundled bundle bytes drift", () => {
    const { bundled } = packagedApp(BUNDLE_V1);
    const targetHome = tempDir("lewis-cli-home-");
    resolveLewisBin({ env: {}, targetHomeDir: targetHome });

    writeCliFiles(bundled, BUNDLE_V2);
    const entry = resolveLewisBin({ env: {}, targetHomeDir: targetHome });

    expect(entry).toBe(path.join(targetHome, "bin", "lewis.js"));
    expect(
      fs.readFileSync(path.join(targetHome, "dist", "bundle", "lewis.mjs"), "utf8"),
    ).toBe(BUNDLE_V2);
  });

  it("throws an actionable error when the bundled CLI is missing", () => {
    const resourcesRoot = tempDir("lewis-resources-missing-");
    setPackaged(true);
    setResourcesRoot(resourcesRoot);
    const targetHome = tempDir("lewis-cli-home-");

    expect(() =>
      resolveLewisBin({ env: {}, targetHomeDir: targetHome }),
    ).toThrow("内置 CLI 缺失");
  });
});
