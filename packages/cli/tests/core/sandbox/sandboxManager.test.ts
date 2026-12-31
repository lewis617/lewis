import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  SandboxManager,
  commandMatchesExcludedPattern,
} from "@core/sandbox/SandboxManager.js";
import {
  canonicalizePath,
  type SandboxRuntimeConfig,
} from "@core/sandbox/runtimeConfig.js";
import type {
  SandboxConfiguration,
  LewisConfiguration,
} from "@core/types/configuration.js";
import { logger } from "@core/utils/globalLogger.js";

vi.mock("@core/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

// 工作目录会流经实现的 `canonicalizePath`（fs.realpath 逐层回溯到根，再按平台
// 拼回），Windows 上 POSIX 字面量会落成 `D:\fake\...`；夹具与期望值都走
// `path.resolve` 才与实现算出来的是同一个字符串。
const WORKDIR = path.resolve("/fake/project");

function createRuntime() {
  return {
    SandboxManager: {
      initialize: vi.fn(async (_config: SandboxRuntimeConfig) => {}),
      wrapWithSandbox: vi.fn(
        async (
          command: string,
          _shellPath?: string,
          _customConfig?: SandboxRuntimeConfig,
          _abortSignal?: AbortSignal,
          _options?: { commandId?: string },
        ) => `sandboxed[${command}]`,
      ),
      annotateStderrWithSandboxFailures: vi.fn(
        (_commandId: string, stderr: string) =>
          `${stderr}\n<sandbox_violations>\ndeny file-write /\n</sandbox_violations>`,
      ),
      registerCommandNetworkLists: vi.fn(),
      unregisterCommandNetworkLists: vi.fn(),
      updateConfig: vi.fn(),
      cleanupAfterCommand: vi.fn(),
      isSupportedPlatform: vi.fn(() => true),
    },
  };
}

function createManager(
  sandbox: SandboxConfiguration | undefined,
  options: {
    platform?: NodeJS.Platform;
    runtime?: ReturnType<typeof createRuntime> | null;
    workdir?: string;
  } = {},
) {
  const runtime =
    options.runtime === undefined ? createRuntime() : options.runtime;
  const configuration: LewisConfiguration = sandbox ? { sandbox } : {};
  const manager = new SandboxManager({
    getConfiguration: () => configuration,
    workdir: options.workdir ?? WORKDIR,
    platform: options.platform ?? "darwin",
    loadRuntime: async () => runtime as never,
  });
  return { manager, runtime };
}

describe("commandMatchesExcludedPattern", () => {
  it("matches an exact command", () => {
    expect(commandMatchesExcludedPattern("npm test", "npm test")).toBe(true);
    expect(commandMatchesExcludedPattern("npm test --watch", "npm test")).toBe(
      false,
    );
  });

  it("matches a prefix pattern with `:*`", () => {
    expect(
      commandMatchesExcludedPattern("npm run test --watch", "npm run test:*"),
    ).toBe(true);
    expect(
      commandMatchesExcludedPattern("npm run test2", "npm run test:*"),
    ).toBe(false);
  });

  it("matches a wildcard pattern", () => {
    expect(commandMatchesExcludedPattern("docker ps -a", "docker *")).toBe(
      true,
    );
  });

  it("checks every subcommand of a compound command", () => {
    expect(
      commandMatchesExcludedPattern("echo hi && docker ps", "docker ps"),
    ).toBe(true);
  });

  it("matches through leading environment variables", () => {
    expect(
      commandMatchesExcludedPattern("FOO=bar docker ps", "docker ps"),
    ).toBe(true);
  });
});

describe("SandboxManager", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("never sandboxes while the switch is off", async () => {
    const { manager, runtime } = createManager(undefined);

    const decision = await manager.decide("ls");

    expect(decision).toEqual({ sandboxed: false, reason: "disabled" });
    expect(runtime?.SandboxManager.initialize).not.toHaveBeenCalled();
  });

  it("reports Windows as unsupported and does not load the runtime", async () => {
    const { manager, runtime } = createManager(
      { enabled: true },
      { platform: "win32" },
    );

    const decision = await manager.decide("ls");

    expect(decision.sandboxed).toBe(false);
    expect(decision.reason).toContain("Windows");
    expect(runtime?.SandboxManager.initialize).not.toHaveBeenCalled();
    expect(manager.getUnavailableReason()).toContain("Windows");
  });

  it("sandboxes a command once the runtime is initialized, initializing only once", async () => {
    const { manager, runtime } = createManager({ enabled: true });

    expect((await manager.decide("ls")).sandboxed).toBe(true);
    expect((await manager.decide("pwd")).sandboxed).toBe(true);
    expect(runtime?.SandboxManager.initialize).toHaveBeenCalledTimes(1);
  });

  it("honours the model's request to run unsandboxed when policy allows it", async () => {
    const { manager } = createManager({ enabled: true });

    const decision = await manager.decide("ls", true);

    expect(decision).toEqual({
      sandboxed: false,
      reason: "requested-by-model",
    });
  });

  it("ignores the model's request when unsandboxed commands are forbidden", async () => {
    const { manager } = createManager({
      enabled: true,
      allowUnsandboxedCommands: false,
    });

    expect((await manager.decide("ls", true)).sandboxed).toBe(true);
  });

  it("keeps excluded commands outside the sandbox", async () => {
    const { manager } = createManager({
      enabled: true,
      excludedCommands: ["npm run test:*"],
    });

    const decision = await manager.decide("npm run test --watch");

    expect(decision.sandboxed).toBe(false);
    expect(decision.reason).toContain("npm run test");
  });

  it("degrades instead of auto-allowing when initialization fails", async () => {
    const runtime = createRuntime();
    runtime.SandboxManager.initialize.mockRejectedValueOnce(
      new Error("bwrap exploded"),
    );
    const { manager } = createManager(
      { enabled: true },
      { runtime: runtime as never },
    );

    const decision = await manager.decide("ls");

    expect(decision).toEqual({
      sandboxed: false,
      reason: "initialization-failed",
    });
  });

  it("wraps, annotates and cleans up with per-call config and a random network key", async () => {
    const { manager, runtime } = createManager({ enabled: true });
    await manager.decide("ls");

    const wrapped = await manager.wrap("ls", "/bin/bash", "tool_1");

    expect(wrapped).toBe("sandboxed[ls]");
    const wrapCall = runtime?.SandboxManager.wrapWithSandbox.mock.calls[0];
    expect(wrapCall?.[0]).toBe("ls");
    expect(wrapCall?.[1]).toBe("/bin/bash");
    const customConfig = wrapCall?.[2];
    expect(customConfig?.filesystem.allowWrite).toContain(
      canonicalizePath(WORKDIR),
    );
    expect(wrapCall?.[3]).toBeUndefined();
    const runtimeKey = wrapCall?.[4]?.commandId;
    expect(runtimeKey).toBeTruthy();
    expect(runtimeKey!.length).toBeGreaterThanOrEqual(22);
    expect(
      runtime?.SandboxManager.registerCommandNetworkLists,
    ).toHaveBeenCalledWith(runtimeKey, { allowedDomains: [] });
    expect(runtime?.SandboxManager.updateConfig).not.toHaveBeenCalled();

    expect(manager.annotate("tool_1", "boom")).toContain(
      "<sandbox_violations>",
    );
    expect(
      runtime?.SandboxManager.annotateStderrWithSandboxFailures,
    ).toHaveBeenCalledWith(runtimeKey, "boom");
    manager.cleanup("tool_1");
    expect(
      runtime?.SandboxManager.unregisterCommandNetworkLists,
    ).toHaveBeenCalledWith(runtimeKey);
    expect(runtime?.SandboxManager.cleanupAfterCommand).toHaveBeenCalled();
  });

  it("cleans up network registrations for commands wrapped without an id", async () => {
    const { manager, runtime } = createManager({ enabled: true });

    await manager.wrap("ls", "/bin/bash");
    const runtimeKey =
      runtime?.SandboxManager.wrapWithSandbox.mock.calls[0]?.[4]?.commandId;
    expect(runtimeKey).toBeTruthy();

    manager.cleanup();
    expect(
      runtime?.SandboxManager.unregisterCommandNetworkLists,
    ).toHaveBeenCalledWith(runtimeKey);
  });

  it("keeps concurrent invocations registered until their own cleanup", async () => {
    const { manager, runtime } = createManager({ enabled: true });

    await manager.wrap("echo a", "/bin/bash", "call_a");
    await manager.wrap("echo b", "/bin/bash", "call_b");
    const keys = runtime?.SandboxManager.wrapWithSandbox.mock.calls.map(
      (call) => call[4]?.commandId,
    );
    expect(keys?.[0]).toBeTruthy();
    expect(keys?.[1]).toBeTruthy();
    expect(keys?.[0]).not.toBe(keys?.[1]);

    runtime?.SandboxManager.unregisterCommandNetworkLists.mockClear();
    manager.cleanup("call_a");
    expect(
      runtime?.SandboxManager.unregisterCommandNetworkLists,
    ).toHaveBeenCalledTimes(1);
    expect(
      runtime?.SandboxManager.unregisterCommandNetworkLists,
    ).toHaveBeenCalledWith(keys?.[0]);

    manager.cleanup("call_b");
    expect(
      runtime?.SandboxManager.unregisterCommandNetworkLists,
    ).toHaveBeenCalledWith(keys?.[1]);
  });

  it("initializes before wrapping, even when decide() was never called", async () => {
    // `wrapWithSandbox` depends on the proxy/CA and process-wide fields set up
    // by `initialize()`; per-call customConfig alone cannot stand in for it.
    // Wrapping without it would leave the runtime uninitialized.
    const { manager, runtime } = createManager({ enabled: true });

    const wrapped = await manager.wrap("ls", "/bin/bash", "tool_1");

    expect(wrapped).toBe("sandboxed[ls]");
    expect(runtime?.SandboxManager.initialize).toHaveBeenCalledTimes(1);
  });

  it("refuses to wrap when initialization fails", async () => {
    const runtime = createRuntime();
    runtime.SandboxManager.initialize.mockRejectedValueOnce(
      new Error("no bwrap"),
    );
    const { manager } = createManager({ enabled: true }, { runtime });

    expect(await manager.wrap("ls")).toBeNull();
  });

  it("only fails commands when failIfUnavailable is set", () => {
    const { manager } = createManager({ enabled: true });
    expect(manager.shouldFailCommand()).toBe(false);

    const { manager: strict } = createManager({
      enabled: true,
      failIfUnavailable: true,
    });
    expect(strict.shouldFailCommand()).toBe(true);
  });

  it("reports missing dependencies on Linux", () => {
    const { manager } = createManager({ enabled: true }, { platform: "linux" });

    // The test machine may or may not have the tools installed; either the
    // sandbox is available or the reason names what is missing. What must not
    // happen is a silent "available" with no dependency check behind it.
    const reason = manager.getUnavailableReason();
    if (reason) {
      expect(reason).toMatch(/bubblewrap|socat|ripgrep/);
    } else {
      expect(manager.isAvailable()).toBe(true);
    }
  });

  it("degrades with a warning when the runtime is not installed", async () => {
    const manager = new SandboxManager({
      getConfiguration: () => ({ sandbox: { enabled: true } }),
      workdir: WORKDIR,
      platform: "darwin",
      loadRuntime: async () => null,
    });

    const decision = await manager.decide("ls");

    // Not "sandboxed": the permission gate auto-allows on this answer, so a
    // missing runtime must never be reported as a sandboxed run.
    expect(decision).toEqual({
      sandboxed: false,
      reason: "initialization-failed",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("sandbox-runtime is not installed"),
    );
  });

  it("tries again once the runtime shows up", async () => {
    // A failed first attempt used to be left in `this.initializing`, so every
    // later call read that resolved `false` instead of looking again — the
    // sandbox stayed off for the rest of the session even after the runtime was
    // installed.
    const runtime = createRuntime();
    let available = false;
    const manager = new SandboxManager({
      getConfiguration: () => ({ sandbox: { enabled: true } }),
      workdir: WORKDIR,
      platform: "darwin",
      loadRuntime: async () => (available ? (runtime as never) : null),
    });

    await expect(manager.ensureInitialized()).resolves.toBe(false);

    available = true;
    await expect(manager.ensureInitialized()).resolves.toBe(true);
    expect(runtime.SandboxManager.initialize).toHaveBeenCalledTimes(1);
  });
});

/**
 * `sandbox-runtime` 的 `initialize()` 是进程级的（第一次建代理/CA，之后幂等），
 * 而每个 Agent 的 `SandboxManager` 带着自己的工作目录和沙箱配置 —— 一进程多
 * 会话（daemon / stdio 桥）时，边界必须按**调用**走：
 * - 文件系统清单作为 `wrapWithSandbox` 的第三参 `customConfig` 传下去；
 * - 网络白名单按 invocation 注册到 `registerCommandNetworkLists`，key 走
 *   `options.commandId`（proxy username），不再用全局 `updateConfig` 换边界。
 */
describe("per-call session boundaries", () => {
  const SESSION_A = path.resolve("/fake/session-a");
  const SESSION_B = path.resolve("/fake/session-b");

  function wrappedCalls(runtime: ReturnType<typeof createRuntime>) {
    return runtime.SandboxManager.wrapWithSandbox.mock.calls.map((call) => ({
      command: call[0],
      config: call[2]!,
      commandId: call[4]!.commandId!,
    }));
  }

  it("passes each session's own config as customConfig and never touches updateConfig", async () => {
    const runtime = createRuntime();
    const first = createManager(
      {
        enabled: true,
        network: { allowedDomains: ["a.example.com"] },
      },
      { runtime, workdir: SESSION_A },
    );
    const second = createManager(
      {
        enabled: true,
        network: { allowedDomains: ["b.example.com"] },
      },
      { runtime, workdir: SESSION_B },
    );

    await first.manager.wrap("echo a", "/bin/bash", "a");
    await second.manager.wrap("echo b", "/bin/bash", "b");

    expect(runtime.SandboxManager.initialize).toHaveBeenCalledTimes(1);
    expect(runtime.SandboxManager.updateConfig).not.toHaveBeenCalled();
    // 进程级基础配置不把任何一个会话的域名清单钉成全局规则。
    const baseConfig = runtime.SandboxManager.initialize.mock.calls[0]?.[0];
    expect(baseConfig?.network.allowedDomains).toEqual([]);
    expect(baseConfig?.network.deniedDomains).toEqual([]);

    const calls = wrappedCalls(runtime);
    const callA = calls.find((call) => call.command === "echo a")!;
    const callB = calls.find((call) => call.command === "echo b")!;

    expect(callA.config.filesystem.allowWrite).toContain(
      canonicalizePath(SESSION_A),
    );
    expect(callA.config.filesystem.allowWrite).not.toContain(
      canonicalizePath(SESSION_B),
    );
    expect(callB.config.filesystem.allowWrite).toContain(
      canonicalizePath(SESSION_B),
    );
    expect(callB.config.filesystem.allowWrite).not.toContain(
      canonicalizePath(SESSION_A),
    );
    expect(callA.config.network.allowedDomains).toEqual(["a.example.com"]);
    expect(callB.config.network.allowedDomains).toEqual(["b.example.com"]);

    expect(
      runtime.SandboxManager.registerCommandNetworkLists,
    ).toHaveBeenCalledWith(callA.commandId, {
      allowedDomains: ["a.example.com"],
    });
    expect(
      runtime.SandboxManager.registerCommandNetworkLists,
    ).toHaveBeenCalledWith(callB.commandId, {
      allowedDomains: ["b.example.com"],
    });
    expect(callA.commandId).not.toBe(callB.commandId);
  });

  it("keeps boundaries separate when two sessions wrap concurrently", async () => {
    const runtime = createRuntime();
    // Make the first initialization resolve on a later turn so both sessions
    // race through ensureInitialized and wrap concurrently.
    runtime.SandboxManager.initialize.mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(resolve, 0)),
    );
    const first = createManager(
      {
        enabled: true,
        network: { allowedDomains: ["a.example.com"] },
      },
      { runtime, workdir: SESSION_A },
    );
    const second = createManager(
      {
        enabled: true,
        network: { allowedDomains: ["b.example.com"] },
      },
      { runtime, workdir: SESSION_B },
    );

    await Promise.all([
      first.manager.wrap("echo a", "/bin/bash", "a"),
      second.manager.wrap("echo b", "/bin/bash", "b"),
    ]);

    expect(runtime.SandboxManager.initialize).toHaveBeenCalledTimes(1);
    expect(runtime.SandboxManager.updateConfig).not.toHaveBeenCalled();
    const calls = wrappedCalls(runtime);
    const callA = calls.find((call) => call.command === "echo a")!;
    const callB = calls.find((call) => call.command === "echo b")!;
    expect(callA.config.filesystem.allowWrite).toContain(
      canonicalizePath(SESSION_A),
    );
    expect(callA.config.filesystem.allowWrite).not.toContain(
      canonicalizePath(SESSION_B),
    );
    expect(callB.config.filesystem.allowWrite).toContain(
      canonicalizePath(SESSION_B),
    );
    expect(callB.config.filesystem.allowWrite).not.toContain(
      canonicalizePath(SESSION_A),
    );
    expect(callA.config.network.allowedDomains).toEqual(["a.example.com"]);
    expect(callB.config.network.allowedDomains).toEqual(["b.example.com"]);
  });

  it("folds a session's deniedDomains into its per-invocation allow list", async () => {
    const runtime = createRuntime();
    const { manager } = createManager(
      {
        enabled: true,
        network: {
          allowedDomains: ["*.example.com", "api.github.com"],
          deniedDomains: ["secret.example.com"],
        },
      },
      { runtime },
    );

    await manager.wrap("echo hi", "/bin/bash", "call");

    const call = wrappedCalls(runtime)[0]!;
    // The wildcard could admit the denied host, so it is dropped conservatively.
    expect(
      runtime.SandboxManager.registerCommandNetworkLists,
    ).toHaveBeenCalledWith(call.commandId, {
      allowedDomains: ["api.github.com"],
    });
    expect(call.config.network.allowedDomains).toEqual(["api.github.com"]);
  });

  it("does not call updateConfig when configuration is refreshed between commands", async () => {
    const runtime = createRuntime();
    const configuration: LewisConfiguration = {
      sandbox: { enabled: true },
    };
    const manager = new SandboxManager({
      getConfiguration: () => configuration,
      workdir: WORKDIR,
      platform: "darwin",
      loadRuntime: async () => runtime as never,
    });

    await manager.wrap("echo a", "/bin/bash", "a");
    configuration.sandbox = {
      enabled: true,
      filesystem: { allowWrite: ["changed"] },
    };
    manager.refresh();
    await manager.wrap("echo b", "/bin/bash", "b");

    expect(runtime.SandboxManager.updateConfig).not.toHaveBeenCalled();
    const calls = wrappedCalls(runtime);
    expect(calls[0]!.config.filesystem.allowWrite).not.toContain(
      canonicalizePath(path.resolve(WORKDIR, "changed")),
    );
    expect(calls[1]!.config.filesystem.allowWrite).toContain(
      canonicalizePath(path.resolve(WORKDIR, "changed")),
    );
  });
});
