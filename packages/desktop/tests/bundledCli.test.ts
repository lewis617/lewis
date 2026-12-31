import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { app } from "electron";

vi.mock("@lewis617/lewis/host", () => ({
  LewisDaemonClient: class {},
}));

import {
  bundledCliDir,
  cliInstallDir,
  prepareBundledCliFrom,
} from "../src/main/daemon/transport";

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
function makeBundledCli(bundle = BUNDLE_V1): string {
  const dir = tempDir("lewis-bundled-cli-");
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

describe("bundledCliDir", () => {
  afterEach(() => {
    setPackaged(false);
    Reflect.deleteProperty(process, "resourcesPath");
  });

  it("reads <resources>/cli in a packaged app", () => {
    const resourcesRoot = tempDir("lewis-resources-");
    setPackaged(true);
    Object.defineProperty(process, "resourcesPath", {
      value: resourcesRoot,
      configurable: true,
    });

    expect(bundledCliDir()).toBe(path.join(resourcesRoot, "cli"));
  });

  it("reads <app>/resources/cli in dev", () => {
    expect(bundledCliDir()).toBe(
      path.join(app.getAppPath(), "resources", "cli"),
    );
  });
});

describe("cliInstallDir", () => {
  it("is the same per-end dir the remote path pushes to", () => {
    expect(cliInstallDir()).toBe(
      path.join(os.homedir(), ".lewis", "cli", "desktop"),
    );
  });
});

describe("prepareBundledCliFrom", () => {
  beforeEach(() => {
    dirs.length = 0;
  });

  afterEach(() => {
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("copies the bundled CLI into the runtime dir on first launch", () => {
    const bundled = makeBundledCli();
    const install = tempDir("lewis-cli-install-");

    const entry = prepareBundledCliFrom(bundled, install);

    expect(entry).toBe(path.join(install, "bin", "lewis.js"));
    expect(fs.readFileSync(entry, "utf8")).toBe(SHIM);
    expect(fs.readFileSync(path.join(install, "package.json"), "utf8")).toBe(
      fs.readFileSync(path.join(bundled, "package.json"), "utf8"),
    );
    expect(
      fs.readFileSync(
        path.join(install, "dist", "bundle", "lewis.mjs"),
        "utf8",
      ),
    ).toBe(BUNDLE_V1);
  });

  it("skips the copy when the installed bundle bytes already match", () => {
    const bundled = makeBundledCli();
    const install = tempDir("lewis-cli-install-");
    prepareBundledCliFrom(bundled, install);
    // Mark the runtime shim: a skipped copy must leave it untouched.
    const entry = path.join(install, "bin", "lewis.js");
    fs.writeFileSync(entry, "// installed earlier\n");

    expect(prepareBundledCliFrom(bundled, install)).toBe(entry);
    expect(fs.readFileSync(entry, "utf8")).toBe("// installed earlier\n");
  });

  it("refreshes the runtime copy when the bundled bundle bytes drift", () => {
    const install = tempDir("lewis-cli-install-");
    prepareBundledCliFrom(makeBundledCli(BUNDLE_V1), install);

    const refreshed = makeBundledCli(BUNDLE_V2);
    const entry = prepareBundledCliFrom(refreshed, install);

    expect(entry).toBe(path.join(install, "bin", "lewis.js"));
    expect(fs.readFileSync(entry, "utf8")).toBe(SHIM);
    expect(
      fs.readFileSync(
        path.join(install, "dist", "bundle", "lewis.mjs"),
        "utf8",
      ),
    ).toBe(BUNDLE_V2);
  });

  it("never touches the shared runtime deps one level up", () => {
    const bundled = makeBundledCli();
    const cliHome = tempDir("lewis-cli-home-");
    const install = path.join(cliHome, "desktop");
    const sharedModule = path.join(cliHome, "node_modules", "sharp", "x.js");
    fs.mkdirSync(path.dirname(sharedModule), { recursive: true });
    fs.writeFileSync(sharedModule, "downloaded earlier");

    prepareBundledCliFrom(bundled, install);

    expect(fs.readFileSync(sharedModule, "utf8")).toBe("downloaded earlier");
  });

  it("throws an actionable error when the bundled CLI is missing", () => {
    const emptyBundled = tempDir("lewis-bundled-missing-");
    const install = tempDir("lewis-cli-install-");

    expect(() => prepareBundledCliFrom(emptyBundled, install)).toThrow(
      "内置 CLI 缺失",
    );
  });
});
