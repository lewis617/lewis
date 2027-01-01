import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildSandboxBaseConfig,
  buildSandboxRuntimeConfig,
  canonicalizePath,
  filterAllowedDomainsByDenied,
  getSandboxTempDir,
} from "@core/sandbox/runtimeConfig.js";

const WORKDIR = path.resolve("/fake/project");

describe("buildSandboxRuntimeConfig", () => {
  it("shares the sandbox temp dir per uid without a pid suffix", () => {
    const uid =
      typeof process.getuid === "function" ? process.getuid() : "user";
    expect(getSandboxTempDir()).toBe(
      path.join(os.tmpdir(), `lewis-sandbox-${uid}`),
    );
  });

  it("makes the workdir, the sandbox temp dir and the package caches writable", () => {
    const config = buildSandboxRuntimeConfig({
      workdir: WORKDIR,
      sandbox: { enabled: true },
    });

    // 清单里每一条都是规范拼写（见 canonicalizePath）：测试环境的 HOME 被 mock
    // 成 `/tmp`，在 macOS 上它就是 `/private/tmp` 的软链。
    expect(config.filesystem.allowWrite).toContain(canonicalizePath(WORKDIR));
    expect(config.filesystem.allowWrite).toContain(
      canonicalizePath(getSandboxTempDir()),
    );
    expect(config.filesystem.allowWrite).toContain(
      canonicalizePath(path.join(os.homedir(), ".npm")),
    );
    expect(config.filesystem.allowWrite).toContain(
      canonicalizePath(path.join(os.homedir(), ".cache")),
    );
  });

  it("denies writing the settings files so a command cannot widen its own boundary", () => {
    const config = buildSandboxRuntimeConfig({
      workdir: WORKDIR,
      sandbox: { enabled: true },
    });

    expect(config.filesystem.denyWrite).toContain(
      canonicalizePath(path.join(WORKDIR, ".lewis", "settings.json")),
    );
    expect(config.filesystem.denyWrite).toContain(
      canonicalizePath(path.join(WORKDIR, ".lewis", "settings.local.json")),
    );
    expect(config.filesystem.denyWrite).toContain(
      canonicalizePath(path.join(os.homedir(), ".lewis", "settings.json")),
    );
  });

  it("denies all network access when no domain is configured", () => {
    const config = buildSandboxRuntimeConfig({
      workdir: WORKDIR,
      sandbox: { enabled: true },
    });

    expect(config.network.allowedDomains).toEqual([]);
    expect(config.network.deniedDomains).toEqual([]);
  });

  it("carries the configured domains, paths and unix-socket switches through", () => {
    const config = buildSandboxRuntimeConfig({
      workdir: WORKDIR,
      sandbox: {
        enabled: true,
        network: {
          allowedDomains: ["api.github.com"],
          deniedDomains: ["example.com"],
          allowUnixSockets: ["/tmp/docker.sock"],
          allowLocalBinding: true,
        },
        filesystem: {
          denyRead: ["~/.ssh"],
          allowRead: ["~/.ssh/allowed"],
        },
      },
    });

    expect(config.network.allowedDomains).toEqual(["api.github.com"]);
    expect(config.network.deniedDomains).toEqual(["example.com"]);
    expect(config.network.allowUnixSockets).toEqual(["/tmp/docker.sock"]);
    expect(config.network.allowLocalBinding).toBe(true);
    expect(config.filesystem.denyRead).toEqual([
      canonicalizePath(path.join(os.homedir(), ".ssh")),
    ]);
    expect(config.filesystem.allowRead).toEqual([
      canonicalizePath(path.join(os.homedir(), ".ssh", "allowed")),
    ]);
  });

  it("resolves relative entries against the workdir and dedupes the allow list", () => {
    const config = buildSandboxRuntimeConfig({
      workdir: WORKDIR,
      sandbox: {
        enabled: true,
        filesystem: { allowWrite: [".", "tools"] },
      },
    });

    expect(config.filesystem.allowWrite).toContain(WORKDIR);
    expect(config.filesystem.allowWrite).toContain(path.join(WORKDIR, "tools"));
    expect(
      config.filesystem.allowWrite.filter((entry) => entry === WORKDIR),
    ).toHaveLength(1);
  });

  it("adds permission additionalDirectories to the writable set", () => {
    const extra = path.resolve("/fake/extra");
    const config = buildSandboxRuntimeConfig({
      workdir: WORKDIR,
      sandbox: { enabled: true },
      additionalDirectories: [extra],
    });

    expect(config.filesystem.allowWrite).toContain(extra);
  });

  it("passes ignoreViolations and the ripgrep path through", () => {
    const config = buildSandboxRuntimeConfig({
      workdir: WORKDIR,
      sandbox: {
        enabled: true,
        ignoreViolations: { "git status": ["/tmp/index.lock"] },
      },
      rgPath: "/usr/bin/rg",
    });

    expect(config.ignoreViolations).toEqual({
      "git status": ["/tmp/index.lock"],
    });
    expect(config.ripgrep).toEqual({ command: "/usr/bin/rg" });
  });
});

/**
 * macOS 的 `/var` 是 `/private/var` 的软链，Seatbelt 按真实路径匹配规则，而
 * sandbox-runtime 只把「原样拼写」的 denyWrite 塞进 profile —— 不归一的话，
 * `os.tmpdir()` 下的工作目录里改 `.lewis/settings.json` 能成功（改配置即逃逸）。
 * 这里用一个软链目录把「非规范拼写」稳定复现出来，不依赖平台默认的 tmpdir。
 */
describe("path canonicalization", () => {
  const created: string[] = [];

  afterEach(() => {
    for (const dir of created.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeSymlinkedWorkdir(): { workdir: string; real: string } {
    const real = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "lewis-sandbox-real-")),
    );
    const parent = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "lewis-sandbox-link-")),
    );
    created.push(real, parent);
    const workdir = path.join(parent, "project");
    fs.symlinkSync(real, workdir, "dir");
    return { workdir, real };
  }

  it.skipIf(process.platform === "win32")(
    "resolves the existing part of a path and keeps the missing tail",
    () => {
      const { workdir, real } = makeSymlinkedWorkdir();

      expect(canonicalizePath(workdir)).toBe(real);
      expect(
        canonicalizePath(path.join(workdir, ".lewis", "settings.json")),
      ).toBe(path.join(real, ".lewis", "settings.json"));
    },
  );

  it("leaves an unresolvable path alone instead of throwing", () => {
    expect(canonicalizePath(WORKDIR)).toBe(WORKDIR);
  });

  it.skipIf(process.platform === "win32")(
    "spells the whole filesystem config canonically when the workdir is a symlink",
    () => {
      const { workdir, real } = makeSymlinkedWorkdir();

      const config = buildSandboxRuntimeConfig({
        workdir,
        sandbox: { enabled: true },
      });

      expect(config.filesystem.allowWrite).toContain(real);
      expect(config.filesystem.allowWrite).not.toContain(workdir);
      expect(config.filesystem.denyWrite).toContain(
        path.join(real, ".lewis", "settings.json"),
      );
      expect(config.filesystem.denyWrite).toContain(
        path.join(real, ".lewis", "settings.local.json"),
      );
    },
  );
});
describe("per-invocation network allow lists", () => {
  it("keeps every allowed entry when no deny list is configured", () => {
    expect(
      filterAllowedDomainsByDenied(["api.github.com", "*.example.com"], []),
    ).toEqual(["api.github.com", "*.example.com"]);
  });

  it("drops allowed entries that overlap a denied entry", () => {
    expect(
      filterAllowedDomainsByDenied(
        ["api.github.com", "*.example.com", "other.org"],
        ["secret.example.com", "API.github.com"],
      ),
    ).toEqual(["other.org"]);
  });

  it("drops a wildcard when any nested host is denied (fail-closed)", () => {
    expect(
      filterAllowedDomainsByDenied(["*.example.com"], ["secret.example.com"]),
    ).toEqual([]);
    expect(
      filterAllowedDomainsByDenied(["*.api.example.com"], ["*.example.com"]),
    ).toEqual([]);
  });

  it("keeps disjoint wildcard subdomains and distinguishes ports", () => {
    expect(
      filterAllowedDomainsByDenied(
        ["*.a.example.com", "*.b.example.com"],
        ["*.a.example.com"],
      ),
    ).toEqual(["*.b.example.com"]);
    expect(
      filterAllowedDomainsByDenied(["example.com:443"], ["example.com:8443"]),
    ).toEqual(["example.com:443"]);
    expect(
      filterAllowedDomainsByDenied(["example.com:443"], ["example.com"]),
    ).toEqual([]);
  });

  it("drops everything under a deny-all rule", () => {
    expect(filterAllowedDomainsByDenied(["api.github.com"], ["*"])).toEqual([]);
  });
});

describe("buildSandboxBaseConfig", () => {
  it("neutralizes per-session network allow/deny and filesystem lists", () => {
    const session = buildSandboxRuntimeConfig({
      workdir: WORKDIR,
      sandbox: {
        enabled: true,
        network: {
          allowedDomains: ["api.github.com"],
          deniedDomains: ["example.com"],
          allowUnixSockets: ["/tmp/docker.sock"],
          allowAllUnixSockets: true,
          allowLocalBinding: true,
        },
        filesystem: { allowWrite: ["extra"], denyRead: ["~/.ssh"] },
        ignoreViolations: { "git status": ["/tmp/index.lock"] },
      },
      rgPath: "/usr/bin/rg",
    });

    const base = buildSandboxBaseConfig(session);

    expect(base.network.allowedDomains).toEqual([]);
    expect(base.network.deniedDomains).toEqual([]);
    expect(base.filesystem).toEqual({
      denyRead: [],
      allowRead: [],
      allowWrite: [],
      denyWrite: [],
    });
    // Fields srt only reads from the initialized config are first-wins, so the
    // first session's values seed them.
    expect(base.network.allowUnixSockets).toEqual(["/tmp/docker.sock"]);
    expect(base.network.allowAllUnixSockets).toBe(true);
    expect(base.network.allowLocalBinding).toBe(true);
    expect(base.ignoreViolations).toEqual({
      "git status": ["/tmp/index.lock"],
    });
    expect(base.ripgrep).toEqual({ command: "/usr/bin/rg" });
  });
});
