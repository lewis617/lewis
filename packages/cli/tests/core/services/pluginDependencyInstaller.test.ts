import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync } from "node:fs";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  installPluginDependencies,
  buildPackageManagerInvocation,
} from "@core/services/pluginDependencyInstaller.js";
import { MarketplaceService } from "@core/services/MarketplaceService.js";
import { PluginManager } from "@core/managers/pluginManager.js";
import { Container } from "@core/utils/container.js";
import type { ConfigurationService } from "@core/services/configurationService.js";

const hoisted = vi.hoisted(() => ({
  execFileAsyncHidden: vi.fn(),
  pluginsDir: "",
}));

vi.mock("@core/utils/execFileHidden.js", () => ({
  execFileAsyncHidden: hoisted.execFileAsyncHidden,
  execFileHidden: vi.fn(),
  execFileSyncHidden: vi.fn(),
  execAsyncHidden: vi.fn(),
  spawnHidden: vi.fn(),
  spawnSyncHidden: vi.fn(),
}));

vi.mock("@core/utils/configPaths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@core/utils/configPaths.js")>();
  return {
    ...actual,
    getPluginsDir: () => hoisted.pluginsDir,
  };
});

interface MockExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  windowsVerbatimArguments?: boolean;
}

interface ExecCall {
  file: string;
  args: string[];
  options: MockExecOptions;
}

let tempRoot: string;
let calls: ExecCall[] = [];
let tempListings = new Map<string, string[]>();
let tempContents = new Map<string, Record<string, string>>();
let configRegistryOutput = "https://registry.npmjs.org/\n";
let execFailure: unknown;
let createNodeModules = true;

function isConfigLookupCall(args: readonly string[]): boolean {
  const joined = args.join(" ");
  return joined.includes("config") && joined.includes("registry");
}

function installExecStub(): void {
  hoisted.execFileAsyncHidden.mockImplementation(
    async (
      file: string,
      args: string[],
      options?: MockExecOptions,
    ): Promise<{ stdout: string; stderr: string }> => {
      const call: ExecCall = {
        file,
        args: [...args],
        options: options ?? {},
      };
      calls.push(call);
      if (isConfigLookupCall(args)) {
        return { stdout: configRegistryOutput, stderr: "" };
      }
      const cwd = options?.cwd;
      if (cwd) {
        const names = (await fs.readdir(cwd)).sort();
        tempListings.set(cwd, names);
        const contents: Record<string, string> = {};
        for (const name of names) {
          contents[name] = await fs.readFile(path.join(cwd, name), "utf8");
        }
        tempContents.set(cwd, contents);
      }
      if (execFailure) throw execFailure;
      if (cwd && createNodeModules) {
        await fs.mkdir(path.join(cwd, "node_modules"), { recursive: true });
        await fs.writeFile(
          path.join(cwd, "node_modules", "installed.txt"),
          "installed",
        );
      }
      return { stdout: "", stderr: "" };
    },
  );
}

function installCalls(): ExecCall[] {
  return calls.filter((call) => !isConfigLookupCall(call.args));
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(value, null, 2));
}

async function writePluginManifest(
  root: string,
  name: string,
  version = "1.0.0",
): Promise<void> {
  await writeJson(path.join(root, ".lewis-plugin", "plugin.json"), {
    name,
    version,
    description: "test plugin",
  });
}

interface NpmLockOptions {
  dependencies: Record<string, string>;
  lockDependencies?: Record<string, string>;
  lockfileVersion?: number;
  extraPackages?: Record<string, unknown>;
}

function makeNpmLock(options: NpmLockOptions): unknown {
  const lockDependencies = options.lockDependencies ?? options.dependencies;
  const packages: Record<string, unknown> = {
    "": {
      name: "plugin-package",
      version: "0.0.0",
      ...(Object.keys(lockDependencies).length > 0
        ? { dependencies: lockDependencies }
        : {}),
    },
  };
  for (const name of Object.keys(lockDependencies)) {
    const base = name.includes("/") ? name.split("/").at(-1) : name;
    packages[`node_modules/${name}`] = {
      version: "1.0.0",
      resolved: `https://registry.npmjs.org/${name}/-/${base}-1.0.0.tgz`,
      integrity: "sha512-AAAA==",
    };
  }
  Object.assign(packages, options.extraPackages ?? {});
  return {
    name: "plugin-package",
    version: "0.0.0",
    lockfileVersion: options.lockfileVersion ?? 3,
    requires: true,
    packages,
  };
}

interface NpmPluginOptions {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  lockDependencies?: Record<string, string>;
  lockfileVersion?: number;
  lockfile?: "package-lock.json" | "npm-shrinkwrap.json";
  extraPackageJson?: Record<string, unknown>;
  extraLockPackages?: Record<string, unknown>;
  extraFiles?: Record<string, string>;
  lockfileContent?: unknown;
}

async function writeNpmPluginAt(
  root: string,
  options: NpmPluginOptions = {},
): Promise<void> {
  const name = options.name ?? "dep-plugin";
  await writePluginManifest(root, name, options.version ?? "1.0.0");
  const dependencies = options.dependencies ?? { foo: "^1.0.0" };
  await writeJson(path.join(root, "package.json"), {
    name: "plugin-package",
    version: "0.0.0",
    dependencies,
    ...(options.extraPackageJson ?? {}),
  });
  await writeJson(
    path.join(root, options.lockfile ?? "package-lock.json"),
    options.lockfileContent ??
      makeNpmLock({
        dependencies,
        lockDependencies: options.lockDependencies,
        lockfileVersion: options.lockfileVersion,
        extraPackages: options.extraLockPackages,
      }),
  );
  for (const [rel, content] of Object.entries(options.extraFiles ?? {})) {
    const filePath = path.join(root, rel);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
  }
}

async function createNpmPlugin(
  name: string,
  options: NpmPluginOptions = {},
): Promise<string> {
  const root = path.join(tempRoot, name);
  await writeNpmPluginAt(root, { ...options, name });
  return root;
}

interface BunPluginOptions {
  name?: string;
  dependencies?: Record<string, string>;
  lockVersion?: number;
  patchedDependencies?: Record<string, unknown>;
  extraLockPackages?: Record<string, unknown>;
  extraPackageJson?: Record<string, unknown>;
}

async function createBunPlugin(
  name: string,
  options: BunPluginOptions = {},
): Promise<string> {
  const root = path.join(tempRoot, name);
  await writePluginManifest(root, name);
  const dependencies = options.dependencies ?? { foo: "^1.0.0" };
  await writeJson(path.join(root, "package.json"), {
    name: "plugin-package",
    version: "0.0.0",
    dependencies,
    ...(options.extraPackageJson ?? {}),
  });
  const packages: Record<string, unknown> = {};
  for (const dep of Object.keys(dependencies)) {
    packages[dep] = [`${dep}@1.0.0`, "", {}, "sha512-AAAA=="];
  }
  Object.assign(packages, options.extraLockPackages ?? {});
  await writeJson(path.join(root, "bun.lock"), {
    lockfileVersion: options.lockVersion ?? 1,
    workspaces: {
      "": { name: "plugin-package", dependencies },
    },
    packages,
    ...(options.patchedDependencies
      ? { patchedDependencies: options.patchedDependencies }
      : {}),
  });
  return root;
}

async function createRawPlugin(
  name: string,
  files: Record<string, unknown>,
): Promise<string> {
  const root = path.join(tempRoot, name);
  await writePluginManifest(root, name);
  for (const [rel, content] of Object.entries(files)) {
    const filePath = path.join(root, rel);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    if (typeof content === "string") {
      await fs.writeFile(filePath, content);
    } else {
      await writeJson(filePath, content);
    }
  }
  return root;
}

function configStub(
  marketplaces: Record<
    string,
    { source: { source: "directory"; path: string } }
  >,
  enabledPlugins: Record<string, boolean> = {},
): ConfigurationService {
  return {
    getMergedMarketplaces: () => marketplaces,
    getScopedMarketplaces: () => ({}),
    addMarketplaceToScope: vi.fn(async () => {}),
    removeMarketplaceFromScope: vi.fn(async () => {}),
    getMergedEnabledPlugins: () => enabledPlugins,
    removeEnabledPlugin: vi.fn(async () => {}),
  } as unknown as ConfigurationService;
}

async function createMarketplace(
  marketplaceName: string,
  pluginName: string,
  writePlugin: (pluginRoot: string) => Promise<void>,
): Promise<{ marketDir: string; pluginRoot: string }> {
  const marketDir = path.join(tempRoot, `${marketplaceName}-source`);
  await writeJson(
    path.join(marketDir, ".lewis-plugin", "marketplace.json"),
    {
      name: marketplaceName,
      owner: { name: "tester" },
      plugins: [{ name: pluginName, source: `./plugins/${pluginName}` }],
    },
  );
  const pluginRoot = path.join(marketDir, "plugins", pluginName);
  await writePlugin(pluginRoot);
  return { marketDir, pluginRoot };
}

async function readRegistry(): Promise<{
  plugins: Array<{
    name: string;
    version: string;
    cachePath: string;
    dependencyStatus?: { status: string; reason?: string };
  }>;
}> {
  return JSON.parse(
    await fs.readFile(
      path.join(hoisted.pluginsDir, "installed_plugins.json"),
      "utf8",
    ),
  );
}

beforeEach(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "lewis-plugin-deps-"));
  hoisted.pluginsDir = path.join(tempRoot, "home-plugins");
  calls = [];
  tempListings = new Map();
  tempContents = new Map();
  configRegistryOutput = "https://registry.npmjs.org/\n";
  execFailure = undefined;
  createNodeModules = true;
  hoisted.execFileAsyncHidden.mockReset();
  installExecStub();
});

afterEach(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

describe("lockfile selection and versions", () => {
  it("prefers bun.lock over npm lockfiles and runs bun", async () => {
    const root = await createBunPlugin("bun-preferred");
    await writeJson(
      path.join(root, "package-lock.json"),
      makeNpmLock({ dependencies: { foo: "^1.0.0" } }),
    );
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("installed");
    expect(result.packageManager).toBe("bun");
    expect(result.lockfile).toBe("bun.lock");
    expect(result.packageCount).toBe(1);
    const run = installCalls();
    expect(run).toHaveLength(1);
    const expectedInvocation = buildPackageManagerInvocation("bun", [
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
    ]);
    expect(run[0].file).toBe(expectedInvocation.file);
    expect(run[0].args).toEqual(expectedInvocation.args);
    expect(existsSync(path.join(root, "node_modules", "installed.txt"))).toBe(
      true,
    );
  });

  it("prefers npm-shrinkwrap.json over package-lock.json", async () => {
    const root = await createNpmPlugin("shrinkwrap-preferred", {
      lockfile: "npm-shrinkwrap.json",
    });
    await writeJson(
      path.join(root, "package-lock.json"),
      makeNpmLock({ dependencies: { foo: "^1.0.0" } }),
    );
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("installed");
    expect(result.packageManager).toBe("npm");
    expect(result.lockfile).toBe("npm-shrinkwrap.json");
    const cwd = installCalls()[0].options.cwd as string;
    expect(tempListings.get(cwd)).toEqual([
      "package-lock.json",
      "package.json",
    ]);
  });

  it("accepts package-lock.json lockfileVersion 2 and 3", async () => {
    const v2 = await createNpmPlugin("lock-v2", { lockfileVersion: 2 });
    const result = await installPluginDependencies(v2);
    expect(result.status).toBe("installed");
    expect(result.lockfile).toBe("package-lock.json");
  });

  it("skips unsupported package-lock.json lockfileVersion", async () => {
    const root = await createNpmPlugin("lock-v1", { lockfileVersion: 1 });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("unsupported lockfileVersion");
    expect(installCalls()).toHaveLength(0);
    expect(existsSync(path.join(root, "node_modules"))).toBe(false);
  });

  it("skips unsupported bun.lock versions", async () => {
    const root = await createBunPlugin("bun-v3", { lockVersion: 3 });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("format this version of Lewis does not read");
    expect(installCalls()).toHaveLength(0);
  });

  it("skips yarn.lock and pnpm-lock.yaml", async () => {
    for (const lockName of ["yarn.lock", "pnpm-lock.yaml"]) {
      const root = await createRawPlugin(`skip-${lockName}`, {
        "package.json": {
          name: "plugin-package",
          version: "0.0.0",
          dependencies: { foo: "^1.0.0" },
        },
        [lockName]: "lockfileVersion: 1\n",
      });
      const result = await installPluginDependencies(root);
      expect(result.status).toBe("skipped");
      expect(result.reason).toContain("yarn or pnpm lockfile");
    }
    expect(installCalls()).toHaveLength(0);
  });

  it("skips binary bun.lockb", async () => {
    const root = await createRawPlugin("skip-bun-lockb", {
      "package.json": {
        name: "plugin-package",
        version: "0.0.0",
        dependencies: { foo: "^1.0.0" },
      },
      "bun.lockb": "binary",
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("bun.lockb");
    expect(installCalls()).toHaveLength(0);
  });

  it("skips plugins with dependencies but no supported lockfile", async () => {
    const root = await createRawPlugin("no-lock", {
      "package.json": {
        name: "plugin-package",
        version: "0.0.0",
        dependencies: { foo: "^1.0.0" },
      },
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("no supported lockfile");
    expect(installCalls()).toHaveLength(0);
  });

  it("returns none when a plugin has no dependencies", async () => {
    const root = await createRawPlugin("no-deps", {
      "package.json": { name: "plugin-package", version: "0.0.0" },
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("none");
    expect(installCalls()).toHaveLength(0);
  });

  it("keeps an existing node_modules without reinstalling", async () => {
    const root = await createNpmPlugin("already-installed");
    await fs.mkdir(path.join(root, "node_modules"), { recursive: true });
    await fs.writeFile(
      path.join(root, "node_modules", "keep.txt"),
      "keep",
    );
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("installed");
    expect(installCalls()).toHaveLength(0);
    expect(
      await fs.readFile(path.join(root, "node_modules", "keep.txt"), "utf8"),
    ).toBe("keep");
  });
});

describe("manifest and lockfile validation", () => {
  it("skips when package.json and lockfile list different dependencies", async () => {
    const root = await createNpmPlugin("dep-mismatch", {
      dependencies: { foo: "^1.0.0" },
      lockDependencies: { foo: "^1.0.0", bar: "^1.0.0" },
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("list different dependencies");
    expect(installCalls()).toHaveLength(0);
  });

  it.each([
    ["git shorthand", "github:user/repo"],
    ["git url", "git+https://github.com/user/repo.git"],
    ["folder", "file:../local-dep"],
    ["workspace", "workspace:*"],
    ["link", "link:../other"],
    ["tarball url", "https://example.com/pkg.tgz"],
  ])("rejects %s dependency specs", async (_label, spec) => {
    const root = await createRawPlugin("bad-spec", {
      "package.json": {
        name: "plugin-package",
        version: "0.0.0",
        dependencies: { foo: spec },
      },
      "package-lock.json": makeNpmLock({ dependencies: { foo: spec } }),
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("not a registry package");
    expect(installCalls()).toHaveLength(0);
  });

  it("rejects non-registry specs in package.json when the lockfile root is valid", async () => {
    const root = await createNpmPlugin("pkg-bad-spec", {
      extraPackageJson: { dependencies: { foo: "github:user/repo" } },
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("package.json has a dependency");
    expect(result.reason).toContain("not a registry package");
    expect(installCalls()).toHaveLength(0);
  });

  it("rejects Git-hosted download links in the lockfile", async () => {
    const root = await createNpmPlugin("github-resolved", {
      extraLockPackages: {
        "node_modules/foo": {
          version: "1.0.0",
          resolved: "https://github.com/user/repo/archive/foo-1.0.0.tgz",
          integrity: "sha512-AAAA==",
        },
      },
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("GitHub");
    expect(installCalls()).toHaveLength(0);
  });

  it("rejects unencrypted http links on non-registry hosts", async () => {
    const root = await createNpmPlugin("http-resolved", {
      extraLockPackages: {
        "node_modules/foo": {
          version: "1.0.0",
          resolved: "http://evil.example/foo-1.0.0.tgz",
          integrity: "sha512-AAAA==",
        },
      },
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("unencrypted http");
    expect(installCalls()).toHaveLength(0);
  });

  it("allows http links matching the installer's default npm registry", async () => {
    configRegistryOutput = "http://registry.internal:4873/\n";
    const root = await createNpmPlugin("http-default-registry", {
      extraLockPackages: {
        "node_modules/foo": {
          version: "1.0.0",
          resolved: "http://registry.internal:4873/foo/-/foo-1.0.0.tgz",
          integrity: "sha512-AAAA==",
        },
      },
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("installed");
    expect(installCalls()).toHaveLength(1);
  });

  it("rejects npm overrides", async () => {
    const root = await createNpmPlugin("npm-overrides", {
      extraPackageJson: { overrides: { foo: "1.0.0" } },
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("overrides");
    expect(installCalls()).toHaveLength(0);
  });

  it("rejects bun patchedDependencies", async () => {
    const root = await createBunPlugin("bun-patched", {
      patchedDependencies: { foo: "patches/foo.patch" },
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("patchedDependencies");
    expect(installCalls()).toHaveLength(0);
  });
});

describe("isolated temp directory and package manager invocation", () => {
  it("isolates install in a sanitized sibling dir and passes npm flags", async () => {
    const root = await createNpmPlugin("npm-isolated", {
      extraPackageJson: {
        scripts: { postinstall: "echo should-not-run" },
      },
      extraFiles: {
        ".npmrc": "registry=http://evil.example/\n",
        ".env": "LEWIS_API_KEY=plugin-secret\n",
      },
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("installed");
    expect(result.packageCount).toBe(1);

    const run = installCalls();
    expect(run).toHaveLength(1);
    const call = run[0];
    const tempDir = call.options.cwd as string;
    expect(tempDir).not.toBe(root);
    expect(path.dirname(tempDir)).toBe(path.dirname(root));
    expect(path.basename(tempDir)).toContain(".tmp~");
    expect(tempListings.get(tempDir)).toEqual([
      "package-lock.json",
      "package.json",
    ]);
    expect(existsSync(tempDir)).toBe(false);

    const contents = tempContents.get(tempDir);
    expect(contents).toBeDefined();
    const sanitizedPkg = JSON.parse(contents?.["package-lock.json"] ?? "{}");
    const sanitizedPackageJson = JSON.parse(contents?.["package.json"] ?? "{}");
    expect(sanitizedPackageJson.name).toBe("plugin-dependencies");
    expect(sanitizedPackageJson.version).toBe("0.0.0");
    expect(sanitizedPackageJson.dependencies).toEqual({ foo: "1.0.0" });
    expect(sanitizedPackageJson.scripts).toBeUndefined();
    expect(sanitizedPackageJson.overrides).toBeUndefined();
    expect(sanitizedPackageJson.devDependencies).toBeUndefined();
    expect(sanitizedPkg.lockfileVersion).toBe(3);
    expect(sanitizedPkg.packages[""].dependencies).toEqual({ foo: "1.0.0" });
    expect(sanitizedPkg.packages["node_modules/foo"].version).toBe("1.0.0");

    const expectedArgs = [
      "ci",
      "--ignore-scripts",
      "--workspaces=false",
      "--no-audit",
      "--no-fund",
      "--fetch-retry-mintimeout=1000",
      "--fetch-retry-maxtimeout=5000",
      "--omit=dev",
      "--install-strategy=hoisted",
      `--cache=${path.join(tempDir, "npm-cache")}`,
    ];
    const expectedInvocation = buildPackageManagerInvocation(
      "npm",
      expectedArgs,
    );
    expect(call.file).toBe(expectedInvocation.file);
    expect(call.args).toEqual(expectedInvocation.args);
    expect(call.args.join(" ")).toContain("--ignore-scripts");
    expect(call.options.timeout).toBe(60_000);
    expect(call.options.maxBuffer).toBe(8 * 1024 * 1024);
    expect(call.options.env?.npm_config_ignore_scripts).toBe("true");
    expect(call.options.env?.npm_config_cache).toBe(
      path.join(tempDir, "npm-cache"),
    );
    expect(call.options.env?.BUN_INSTALL_CACHE_DIR).toBeUndefined();
    expect(call.options.env?.INIT_CWD).toBeUndefined();

    expect(
      existsSync(path.join(root, "node_modules", "installed.txt")),
    ).toBe(true);
    expect(existsSync(path.join(root, ".npmrc"))).toBe(true);
  });

  it("passes bun frozen-lockfile and ignore-scripts flags with isolated cache", async () => {
    const root = await createBunPlugin("bun-isolated");
    await fs.writeFile(path.join(root, "bunfig.toml"), "[install]\n");
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("installed");
    const call = installCalls()[0];
    const tempDir = call.options.cwd as string;
    const expectedInvocation = buildPackageManagerInvocation("bun", [
      "install",
      "--frozen-lockfile",
      "--ignore-scripts",
    ]);
    expect(call.file).toBe(expectedInvocation.file);
    expect(call.args).toEqual(expectedInvocation.args);
    expect(call.args.join(" ")).toContain("--ignore-scripts");
    expect(call.options.env?.npm_config_ignore_scripts).toBe("true");
    expect(call.options.env?.BUN_INSTALL_CACHE_DIR).toBe(
      path.join(tempDir, "bun-cache"),
    );
    expect(call.options.env?.npm_config_cache).toBeUndefined();
    expect(tempListings.get(tempDir)).toEqual(["bun.lock", "package.json"]);
    expect(existsSync(path.join(root, "node_modules", "installed.txt"))).toBe(
      true,
    );
  });

  it("builds Windows cmd.exe invocations for npm and bun shims", () => {
    const npmInvocation = buildPackageManagerInvocation(
      "npm",
      ["ci", "--ignore-scripts", "--cache=C:\\Temp\\npm cache"],
      { platform: "win32", comspec: "C:\\Windows\\System32\\cmd.exe" },
    );
    expect(npmInvocation).toEqual({
      file: "C:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        `"npm ci --ignore-scripts "--cache=C:\\Temp\\npm cache""`,
      ],
      // Without this libuv quotes the outer "…" again (\"), which cmd.exe
      // parses as a literal backslash instead of the command name.
      windowsVerbatimArguments: true,
    });
    expect(npmInvocation.args[3]).toContain("--ignore-scripts");

    const bunInvocation = buildPackageManagerInvocation(
      "bun",
      ["install", "--frozen-lockfile", "--ignore-scripts"],
      { platform: "win32", comspec: "C:\\Windows\\System32\\cmd.exe" },
    );
    expect(bunInvocation.file).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(bunInvocation.args[3]).toBe(
      `"bun install --frozen-lockfile --ignore-scripts"`,
    );
    expect(bunInvocation.windowsVerbatimArguments).toBe(true);
  });

  it("keeps direct execFile invocations on POSIX platforms", () => {
    for (const platform of ["linux", "darwin"] as const) {
      expect(
        buildPackageManagerInvocation(
          "npm",
          ["ci", "--ignore-scripts", "--cache=/tmp/npm cache"],
          { platform },
        ),
      ).toEqual({
        file: "npm",
        args: ["ci", "--ignore-scripts", "--cache=/tmp/npm cache"],
        windowsVerbatimArguments: false,
      });
      expect(
        buildPackageManagerInvocation(
          "bun",
          ["install", "--frozen-lockfile", "--ignore-scripts"],
          { platform },
        ),
      ).toEqual({
        file: "bun",
        args: ["install", "--frozen-lockfile", "--ignore-scripts"],
        windowsVerbatimArguments: false,
      });
    }
  });

  it("passes windowsVerbatimArguments to both cmd.exe call sites on win32", async () => {
    configRegistryOutput = "http://registry.internal:4873/\n";
    const root = await createNpmPlugin("win32-call-sites", {
      extraLockPackages: {
        "node_modules/foo": {
          version: "1.0.0",
          resolved: "http://registry.internal:4873/foo/-/foo-1.0.0.tgz",
          integrity: "sha512-AAAA==",
        },
      },
    });
    const platformDescriptor = Object.getOwnPropertyDescriptor(
      process,
      "platform",
    );
    const previousComSpec = process.env.ComSpec;
    Object.defineProperty(process, "platform", {
      value: "win32",
      configurable: true,
    });
    process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
    try {
      const result = await installPluginDependencies(root);
      expect(result.status).toBe("installed");
    } finally {
      if (platformDescriptor) {
        Object.defineProperty(process, "platform", platformDescriptor);
      }
      if (previousComSpec === undefined) {
        delete process.env.ComSpec;
      } else {
        process.env.ComSpec = previousComSpec;
      }
    }

    const lookup = calls.find((call) => isConfigLookupCall(call.args));
    expect(lookup).toBeDefined();
    expect(lookup?.file).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(lookup?.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(lookup?.options.windowsVerbatimArguments).toBe(true);

    const install = installCalls();
    expect(install).toHaveLength(1);
    expect(install[0].file).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(install[0].args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(install[0].args[3]).toMatch(/^"npm ci /);
    expect(install[0].options.windowsVerbatimArguments).toBe(true);
  });
});

describe("failures and timeout", () => {
  it("reports timeout failures without leaving node_modules", async () => {
    const root = await createNpmPlugin("timeout-plugin");
    execFailure = Object.assign(new Error("Command failed"), {
      killed: true,
      signal: "SIGTERM",
      stderr: "",
      stdout: "",
    });
    const result = await installPluginDependencies(root, { timeoutMs: 250 });
    expect(result.status).toBe("failed");
    expect(result.reason).toContain("timed out after 250ms");
    expect(installCalls()[0].options.timeout).toBe(250);
    expect(existsSync(path.join(root, "node_modules"))).toBe(false);
    expect(
      (await fs.readdir(path.dirname(root))).filter((entry) =>
        entry.includes(".tmp~"),
      ),
    ).toEqual([]);
  });

  it("records sanitized execution errors and does not leak secrets", async () => {
    const root = await createNpmPlugin("failed-plugin");
    execFailure = Object.assign(new Error("Command failed"), {
      code: 1,
      stderr:
        "npm ERR! token=supersecret123 Authorization: Bearer abc.def.ghi https://user:pass@registry.example/foo",
      stdout: "",
    });
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("failed");
    expect(result.reason).toContain("Plugin dependency install failed (npm)");
    expect(result.reason).not.toContain("supersecret123");
    expect(result.reason).not.toContain("abc.def.ghi");
    expect(result.reason).not.toContain("user:pass");
    expect(existsSync(path.join(root, "node_modules"))).toBe(false);
  });

  it("fails when the package manager exits without producing node_modules", async () => {
    const root = await createNpmPlugin("empty-result-plugin");
    createNodeModules = false;
    const result = await installPluginDependencies(root);
    expect(result.status).toBe("failed");
    expect(result.reason).toContain("wrote no node_modules");
  });
});

describe("marketplace install and update integration", () => {
  it("installs node_modules into the cache copy and leaves the local marketplace source untouched", async () => {
    const { marketDir, pluginRoot } = await createMarketplace(
      "test-market",
      "dep-plugin",
      (root) => writeNpmPluginAt(root, { name: "dep-plugin" }),
    );
    const sourceBefore = (await fs.readdir(pluginRoot)).sort();
    const service = new MarketplaceService(
      tempRoot,
      configStub({
        "test-market": {
          source: { source: "directory", path: marketDir },
        },
      }),
    );

    const installed = await service.installPlugin("dep-plugin@test-market");
    expect(installed.version).toBe("1.0.0");
    expect(installed.dependencyStatus).toEqual({
      status: "installed",
      packageManager: "npm",
      lockfile: "package-lock.json",
    });
    expect(
      existsSync(path.join(installed.cachePath, "node_modules", "installed.txt")),
    ).toBe(true);
    expect(existsSync(path.join(pluginRoot, "node_modules"))).toBe(false);
    expect((await fs.readdir(pluginRoot)).sort()).toEqual(sourceBefore);
    expect(
      (await fs.readdir(path.dirname(pluginRoot))).filter((entry) =>
        entry.includes(".tmp~"),
      ),
    ).toEqual([]);
    expect(
      (await fs.readdir(path.dirname(installed.cachePath))).filter((entry) =>
        entry.includes(".tmp~"),
      ),
    ).toEqual([]);
  });

  it("records failed dependency installs and still completes plugin installation", async () => {
    const { marketDir, pluginRoot } = await createMarketplace(
      "test-market",
      "dep-plugin",
      (root) => writeNpmPluginAt(root, { name: "dep-plugin" }),
    );
    execFailure = Object.assign(new Error("Command failed"), {
      code: 1,
      stderr: "npm ERR! network failure token=secret-token-value",
      stdout: "",
    });
    const service = new MarketplaceService(
      tempRoot,
      configStub({
        "test-market": {
          source: { source: "directory", path: marketDir },
        },
      }),
    );

    const installed = await service.installPlugin("dep-plugin@test-market");
    expect(installed.dependencyStatus?.status).toBe("failed");
    expect(installed.dependencyStatus?.reason).toContain(
      "Plugin dependency install failed (npm)",
    );
    expect(installed.dependencyStatus?.reason).not.toContain("secret-token-value");
    expect(
      existsSync(path.join(installed.cachePath, ".lewis-plugin", "plugin.json")),
    ).toBe(true);
    expect(existsSync(path.join(installed.cachePath, "node_modules"))).toBe(
      false,
    );
    expect(existsSync(path.join(pluginRoot, "node_modules"))).toBe(false);

    const registry = await readRegistry();
    expect(registry.plugins[0].dependencyStatus?.status).toBe("failed");
    expect(registry.plugins[0].dependencyStatus?.reason).toContain(
      "Plugin dependency install failed",
    );
  });

  it("installs dependencies again when updating to a new plugin version", async () => {
    const { marketDir, pluginRoot } = await createMarketplace(
      "test-market",
      "dep-plugin",
      (root) => writeNpmPluginAt(root, { name: "dep-plugin", version: "1.0.0" }),
    );
    const service = new MarketplaceService(
      tempRoot,
      configStub({
        "test-market": {
          source: { source: "directory", path: marketDir },
        },
      }),
    );

    const first = await service.installPlugin("dep-plugin@test-market");
    expect(first.dependencyStatus?.status).toBe("installed");
    calls = [];

    await writeNpmPluginAt(pluginRoot, {
      name: "dep-plugin",
      version: "2.0.0",
      dependencies: { foo: "^1.0.0", bar: "^1.0.0" },
    });
    const updated = await service.updatePlugin("dep-plugin@test-market");
    expect(updated.version).toBe("2.0.0");
    expect(updated.cachePath).toContain(path.join("2.0.0"));
    expect(updated.dependencyStatus?.status).toBe("installed");
    expect(
      existsSync(path.join(updated.cachePath, "node_modules", "installed.txt")),
    ).toBe(true);
    expect(installCalls()).toHaveLength(1);
    expect(existsSync(path.join(pluginRoot, "node_modules"))).toBe(false);
  });
});

describe("plugin manager startup and explicit local plugins", () => {
  it("does not install dependencies for an explicit local plugin path", async () => {
    const localRoot = await createNpmPlugin("local-plugin");
    const container = new Container();
    container.register(
      "ConfigurationService",
      configStub({}, {}),
    );
    const manager = new PluginManager(container, {
      workdir: tempRoot,
      enabledPlugins: {},
    });

    const failures = await manager.loadPlugins([
      { type: "local", path: localRoot },
    ]);
    expect(failures).toEqual([]);
    expect(manager.getPlugin("local-plugin")).toBeDefined();
    expect(installCalls()).toHaveLength(0);
    expect(existsSync(path.join(localRoot, "node_modules"))).toBe(false);
  });

  it("loads the plugin without waiting for background dependency installation", async () => {
    const cachePath = path.join(
      hoisted.pluginsDir,
      "cache",
      "test-market",
      "cached-plugin",
      "1.0.0",
    );
    await writeNpmPluginAt(cachePath, { name: "cached-plugin" });
    await writeJson(path.join(hoisted.pluginsDir, "installed_plugins.json"), {
      plugins: [
        {
          name: "cached-plugin",
          marketplace: "test-market",
          version: "1.0.0",
          cachePath,
          scope: "user",
        },
      ],
    });
    // Hold the package-manager invocation open so a startup that awaited the
    // install could never finish.
    let releaseInstall!: () => void;
    const installGate = new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });
    hoisted.execFileAsyncHidden.mockImplementation(
      async (file: string, args: string[], options?: MockExecOptions) => {
        if (isConfigLookupCall(args)) {
          return { stdout: configRegistryOutput, stderr: "" };
        }
        calls.push({ file, args: [...args], options: options ?? {} });
        await installGate;
        const cwd = options?.cwd;
        if (cwd) {
          await fs.mkdir(path.join(cwd, "node_modules"), { recursive: true });
          await fs.writeFile(
            path.join(cwd, "node_modules", "installed.txt"),
            "installed",
          );
        }
        return { stdout: "", stderr: "" };
      },
    );
    const container = new Container();
    container.register(
      "ConfigurationService",
      configStub({}, { "cached-plugin@test-market": true }),
    );
    const manager = new PluginManager(container, {
      workdir: tempRoot,
      enabledPlugins: { "cached-plugin@test-market": true },
    });

    let loadSettled = false;
    const loadPromise = manager.loadPlugins([]).then((failures) => {
      loadSettled = true;
      return failures;
    });
    await vi.waitFor(() => expect(loadSettled).toBe(true), { timeout: 2000 });
    const failures = await loadPromise;
    expect(failures).toEqual([]);
    expect(manager.getPlugin("cached-plugin")).toBeDefined();
    // The install has started in the background but is still blocked by the gate.
    await vi.waitFor(() => expect(installCalls()).toHaveLength(1));
    expect(existsSync(path.join(cachePath, "node_modules"))).toBe(false);

    releaseInstall();
    await vi.waitFor(async () => {
      const registry = await readRegistry();
      expect(registry.plugins[0].dependencyStatus?.status).toBe("installed");
    });
    expect(
      existsSync(path.join(cachePath, "node_modules", "installed.txt")),
    ).toBe(true);
  });

  it("still loads the plugin when background dependency installation fails", async () => {
    const cachePath = path.join(
      hoisted.pluginsDir,
      "cache",
      "test-market",
      "broken-deps-plugin",
      "1.0.0",
    );
    await writeNpmPluginAt(cachePath, { name: "broken-deps-plugin" });
    await writeJson(path.join(hoisted.pluginsDir, "installed_plugins.json"), {
      plugins: [
        {
          name: "broken-deps-plugin",
          marketplace: "test-market",
          version: "1.0.0",
          cachePath,
          scope: "user",
        },
      ],
    });
    execFailure = Object.assign(new Error("Command failed"), {
      code: 1,
      stderr: "npm ERR! install failed",
      stdout: "",
    });
    const container = new Container();
    container.register(
      "ConfigurationService",
      configStub({}, { "broken-deps-plugin@test-market": true }),
    );
    const manager = new PluginManager(container, {
      workdir: tempRoot,
      enabledPlugins: { "broken-deps-plugin@test-market": true },
    });

    const failures = await manager.loadPlugins([]);
    expect(failures).toEqual([]);
    expect(manager.getPlugin("broken-deps-plugin")).toBeDefined();
    await vi.waitFor(async () => {
      const registry = await readRegistry();
      expect(registry.plugins[0].dependencyStatus?.status).toBe("failed");
      expect(registry.plugins[0].dependencyStatus?.reason).toContain(
        "Plugin dependency install failed (npm)",
      );
    });
    expect(existsSync(path.join(cachePath, "node_modules"))).toBe(false);
  });
});
