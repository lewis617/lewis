import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const hoisted = vi.hoisted(() => {
  class FakeLewisDaemonClient {
    static instances: FakeLewisDaemonClient[] = [];
    options: Record<string, unknown>;
    ensureConnectedCalls = 0;
    requestCalls: unknown[][] = [];
    notifyCalls: unknown[][] = [];
    notificationCalls: Array<{ method: string; handler: unknown }> = [];
    closeHandlers: Array<() => void> = [];
    disposed = false;
    requestResult: unknown = { ok: true };
    requestError: unknown = null;
    getDaemonInfoCalls = 0;
    daemonInfo: unknown = undefined;
    restartCalls: unknown[][] = [];
    restartResult: unknown = undefined;
    restartError: unknown = null;
    constructor(options: Record<string, unknown>) {
      this.options = options;
      FakeLewisDaemonClient.instances.push(this);
    }
    async ensureConnected(): Promise<void> {
      this.ensureConnectedCalls += 1;
    }
    async request(...args: unknown[]): Promise<unknown> {
      this.requestCalls.push(args);
      if (this.requestError) throw this.requestError;
      return this.requestResult;
    }
    notify(...args: unknown[]): void {
      this.notifyCalls.push(args);
    }
    async getDaemonInfo(): Promise<unknown> {
      this.getDaemonInfoCalls += 1;
      return this.daemonInfo;
    }
    async restartDaemon(...args: unknown[]): Promise<unknown> {
      this.restartCalls.push(args);
      if (this.restartError) throw this.restartError;
      return this.restartResult;
    }
    onNotification(method: string, handler: unknown): void {
      this.notificationCalls.push({ method, handler });
    }
    onClosed(handler: () => void): void {
      this.closeHandlers.push(handler);
    }
    dispose(): void {
      this.disposed = true;
    }
    emitClosed(): void {
      for (const handler of [...this.closeHandlers]) handler();
    }
  }
  return {
    FakeLewisDaemonClient,
    resolvedEntry: "/definitely/missing/lewis.js",
    resolveCalls: [] as Array<Record<string, unknown>>,
  };
});

vi.mock("@lewis617/lewis/host", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@lewis617/lewis/host")>();
  return {
    ...actual,
    LewisDaemonClient: hoisted.FakeLewisDaemonClient,
    // Mirrors the real precedence (env override first) without publishing
    // anything into the real ~/.lewis/cli.
    resolveCliEntry: (options: {
      envOverrides?: readonly string[];
      env?: NodeJS.ProcessEnv;
    }): string | undefined => {
      hoisted.resolveCalls.push(options as Record<string, unknown>);
      for (const name of options.envOverrides ?? []) {
        const value = options.env?.[name]?.trim();
        if (value) return value;
      }
      return hoisted.resolvedEntry;
    },
  };
});

import {
  DaemonTransport,
  bundledCliDir,
  resolveLewisBin,
  type RpcClient,
} from "../src/main/daemon/transport";
import { NotificationRouter } from "../src/main/daemon/notificationRouter";
import { StdioAgent } from "../src/main/daemon/stdioAgent";

const FakeClient = hoisted.FakeLewisDaemonClient;

describe("DaemonTransport adapter (lewis daemon client)", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    FakeClient.instances.length = 0;
    hoisted.resolvedEntry = "/definitely/missing/lewis.js";
    hoisted.resolveCalls = [];
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("resolves the CLI entry from LEWIS_CLI_PATH env override", () => {
    process.env.LEWIS_CLI_PATH = " /custom/lewis.js ";
    expect(resolveLewisBin()).toBe("/custom/lewis.js");
  });

  it("constructs LewisDaemonClient with auto-start, pending-approval replay and lewisBin", () => {
    new DaemonTransport({
      lewisBin: "/repo/packages/cli/bin/lewis.js",
      socketPath: "/tmp/lewis-test.sock",
      connectTimeoutMs: 1234,
    });
    const client = FakeClient.instances[0];
    expect(client.options).toMatchObject({
      lewisBin: "/repo/packages/cli/bin/lewis.js",
      socketPath: "/tmp/lewis-test.sock",
      autoStart: true,
      replayPendingApprovals: true,
      connectTimeoutMs: 1234,
      daemonLogPath: path.join(os.homedir(), ".lewis", "logs", "daemon.log"),
    });
  });

  it("connects, forwards requests with explicit session envelopes, and forwards notifications", async () => {
    const transport = new DaemonTransport({ lewisBin: "/cli/lewis.js" });
    const client = FakeClient.instances[0];

    await transport.connect();
    expect(client.ensureConnectedCalls).toBe(1);

    await transport.request("getUserSettings");
    await transport.request("sendMessage", { text: "hi" }, "session-1");
    await transport.notify("permissionResponse", {
      requestId: "req-1",
      decision: { behavior: "allow" },
    });
    await transport.notify(
      "permissionResponse",
      { requestId: "req-2", decision: { behavior: "deny" } },
      "session-2",
    );

    expect(client.requestCalls).toEqual([
      ["getUserSettings", undefined, ""],
      ["sendMessage", { text: "hi" }, "session-1"],
    ]);
    expect(client.notifyCalls).toEqual([
      [
        "permissionResponse",
        { requestId: "req-1", decision: { behavior: "allow" } },
        "",
      ],
      [
        "permissionResponse",
        { requestId: "req-2", decision: { behavior: "deny" } },
        "session-2",
      ],
    ]);

    const handler = vi.fn();
    transport.onNotification("startupStage", handler);
    expect(client.notificationCalls).toEqual([
      { method: "startupStage", handler },
    ]);
  });

  function makeFakeCli(
    version = "2.0.0",
    bundle = "bundle-v2",
  ): { bin: string; dir: string; version: string; buildId: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-desktop-cli-"));
    fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "bin", "lewis.js"), "// fake cli\n");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "@lewis617/lewis", version }),
    );
    fs.mkdirSync(path.join(dir, "dist", "bundle"), { recursive: true });
    fs.writeFileSync(path.join(dir, "dist", "bundle", "lewis.mjs"), bundle);
    const bin = path.join(dir, "bin", "lewis.js");
    // connect() re-resolves the shared CLI copy; point it at this package.
    hoisted.resolvedEntry = bin;
    return {
      bin,
      dir,
      version,
      buildId: createHash("sha256").update(bundle).digest("hex"),
    };
  }

  it("re-publishes the bundled CLI and verifies the daemon on every connect", async () => {
    const cli = makeFakeCli();
    try {
      const transport = new DaemonTransport({ lewisBin: cli.bin });
      const client = FakeClient.instances[0];
      client.daemonInfo = {
        version: cli.version,
        buildId: cli.buildId,
        pid: 42,
      };
      await transport.connect();
      await transport.connect();

      expect(hoisted.resolveCalls).toHaveLength(2);
      expect(hoisted.resolveCalls[0]).toMatchObject({
        bundledDir: bundledCliDir(),
        envOverrides: ["LEWIS_CLI_PATH"],
      });
      expect(client.getDaemonInfoCalls).toBe(2);
      expect(client.restartCalls).toHaveLength(0);
    } finally {
      fs.rmSync(cli.dir, { recursive: true, force: true });
    }
  });

  it("skips identity checks when no launchable CLI can be resolved", async () => {
    const transport = new DaemonTransport({
      lewisBin: "/definitely/missing/lewis.js",
    });
    const client = FakeClient.instances[0];
    await transport.connect();
    expect(client.getDaemonInfoCalls).toBe(0);
    expect(client.restartCalls).toHaveLength(0);
  });

  it("never identity-checks remote transports (autoStart:false)", async () => {
    const cli = makeFakeCli();
    try {
      const transport = new DaemonTransport({
        lewisBin: cli.bin,
        autoStart: false,
      });
      const client = FakeClient.instances[0];
      client.daemonInfo = {
        version: "1.0.0",
        buildId: "old",
        pid: 1,
      };
      await transport.connect();
      expect(client.getDaemonInfoCalls).toBe(0);
      expect(client.restartCalls).toHaveLength(0);
    } finally {
      fs.rmSync(cli.dir, { recursive: true, force: true });
    }
  });

  it("does not restart when version and bundle hash match", async () => {
    const cli = makeFakeCli();
    try {
      const logs: string[] = [];
      const transport = new DaemonTransport({
        lewisBin: cli.bin,
        log: (...args) => logs.push(args.join(" ")),
      });
      const client = FakeClient.instances[0];
      client.daemonInfo = {
        version: cli.version,
        buildId: cli.buildId,
        pid: 42,
      };
      await transport.connect();
      expect(client.getDaemonInfoCalls).toBe(1);
      expect(client.restartCalls).toHaveLength(0);
      expect(logs).toEqual([]);
    } finally {
      fs.rmSync(cli.dir, { recursive: true, force: true });
    }
  });

  it("restarts once when the daemon runs a different version, noting session interruption", async () => {
    const cli = makeFakeCli();
    try {
      const logs: string[] = [];
      const transport = new DaemonTransport({
        lewisBin: cli.bin,
        log: (...args) => logs.push(args.join(" ")),
      });
      const client = FakeClient.instances[0];
      client.daemonInfo = {
        version: "1.0.0",
        buildId: cli.buildId,
        pid: 42,
      };
      client.restartResult = {
        version: cli.version,
        buildId: cli.buildId,
        pid: 43,
      };
      await transport.connect();
      expect(client.restartCalls).toHaveLength(1);
      expect(client.restartCalls[0][0]).toMatchObject({
        knownInfo: { version: "1.0.0", buildId: cli.buildId, pid: 42 },
      });
      const text = logs.join("\n");
      expect(text).toContain("identity mismatch");
      expect(text).toContain("active local sessions");
      expect(text).toContain("restarted");
    } finally {
      fs.rmSync(cli.dir, { recursive: true, force: true });
    }
  });

  it("restarts once when the daemon has the same version but a different bundle", async () => {
    const cli = makeFakeCli();
    try {
      const transport = new DaemonTransport({ lewisBin: cli.bin });
      const client = FakeClient.instances[0];
      client.daemonInfo = {
        version: cli.version,
        buildId: "stale-bundle-hash",
        pid: 42,
      };
      client.restartResult = {
        version: cli.version,
        buildId: cli.buildId,
        pid: 43,
      };
      await transport.connect();
      expect(client.restartCalls).toHaveLength(1);
    } finally {
      fs.rmSync(cli.dir, { recursive: true, force: true });
    }
  });

  it("restarts once when an old daemon has no identity fields", async () => {
    const cli = makeFakeCli();
    try {
      const transport = new DaemonTransport({ lewisBin: cli.bin });
      const client = FakeClient.instances[0];
      client.daemonInfo = undefined;
      client.restartResult = {
        version: cli.version,
        buildId: cli.buildId,
        pid: 43,
      };
      await transport.connect();
      expect(client.restartCalls).toHaveLength(1);
    } finally {
      fs.rmSync(cli.dir, { recursive: true, force: true });
    }
  });

  it("gives up without looping when the restarted daemon still mismatches", async () => {
    const cli = makeFakeCli();
    try {
      const logs: string[] = [];
      const transport = new DaemonTransport({
        lewisBin: cli.bin,
        log: (...args) => logs.push(args.join(" ")),
      });
      const client = FakeClient.instances[0];
      client.daemonInfo = {
        version: "1.0.0",
        buildId: "old",
        pid: 42,
      };
      client.restartResult = {
        version: "1.0.0",
        buildId: "old",
        pid: 43,
      };
      await transport.connect();
      expect(client.restartCalls).toHaveLength(1);
      expect(logs.join("\n")).toContain("still mismatched after restart");
    } finally {
      fs.rmSync(cli.dir, { recursive: true, force: true });
    }
  });

  it("fails after one restart attempt instead of retrying in a loop", async () => {
    const cli = makeFakeCli();
    try {
      const logs: string[] = [];
      const transport = new DaemonTransport({
        lewisBin: cli.bin,
        log: (...args) => logs.push(args.join(" ")),
      });
      const client = FakeClient.instances[0];
      client.daemonInfo = {
        version: "1.0.0",
        buildId: "old",
        pid: 42,
      };
      client.restartError = new Error("spawn failed");
      await expect(transport.connect()).rejects.toThrow("spawn failed");
      expect(client.restartCalls).toHaveLength(1);
      expect(logs.join("\n")).toContain("automatic local lewis daemon restart failed");
    } finally {
      fs.rmSync(cli.dir, { recursive: true, force: true });
    }
  });

  it("delegates manual restartDaemon to the client", async () => {
    const cli = makeFakeCli();
    try {
      const transport = new DaemonTransport({ lewisBin: cli.bin });
      const client = FakeClient.instances[0];
      client.restartResult = {
        version: cli.version,
        buildId: cli.buildId,
        pid: 99,
      };
      const info = await transport.restartDaemon();
      expect(client.restartCalls).toHaveLength(1);
      expect(info).toMatchObject({ version: cli.version, buildId: cli.buildId });
    } finally {
      fs.rmSync(cli.dir, { recursive: true, force: true });
    }
  });

  it("surfaces daemon close and dispose exactly once, and rejects afterwards", async () => {
    const transport = new DaemonTransport({ lewisBin: "/cli/lewis.js" });
    const client = FakeClient.instances[0];
    const onClosed = vi.fn();
    transport.onClosed(onClosed);

    client.emitClosed();
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(onClosed.mock.calls[0][0]).toContain("连接已断开");
    await expect(transport.request("getUserSettings")).rejects.toThrow(
      "连接已断开",
    );

    const transport2 = new DaemonTransport({ lewisBin: "/cli/lewis.js" });
    const client2 = FakeClient.instances[1];
    const closed2 = vi.fn();
    transport2.onClosed(closed2);
    transport2.dispose();
    transport2.dispose();
    expect(client2.disposed).toBe(true);
    expect(closed2).toHaveBeenCalledTimes(1);
    client2.emitClosed();
    expect(closed2).toHaveBeenCalledTimes(1);
    expect(() =>
      transport2.notify("permissionResponse", { requestId: "r" }),
    ).not.toThrow();
  });
});

function fakeRpc(): {
  client: RpcClient;
  handlers: Map<string, (params: unknown, sessionId?: string) => void>;
  request: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
} {
  const handlers = new Map<
    string,
    (params: unknown, sessionId?: string) => void
  >();
  const request = vi.fn(async () => ({}));
  const notify = vi.fn();
  const client = {
    request,
    notify,
    onNotification: vi.fn(
      (method: string, handler: (p: unknown, s?: string) => void) => {
        handlers.set(method, handler);
      },
    ),
  } as unknown as RpcClient;
  return { client, handlers, request, notify };
}

describe("NotificationRouter (daemon sessionId demultiplexing)", () => {
  it("attaches the lewis host/session notification set once", () => {
    const { client, handlers } = fakeRpc();
    const router = new NotificationRouter(client);
    router.attach();
    router.attach();
    expect(handlers.size).toBeGreaterThanOrEqual(28);
    expect(handlers.has("permissionRequest")).toBe(true);
    expect(handlers.has("startupStage")).toBe(true);
    expect(handlers.has("hostNotice")).toBe(true);
    expect(handlers.has("sessionIdChange")).toBe(true);
  });

  it("routes session-scoped notifications to the matching agent and ignores unknown sessions", () => {
    const { client, handlers } = fakeRpc();
    const router = new NotificationRouter(client);
    router.attach();
    const agent = { handleNotification: vi.fn() };
    router.register("session-1", agent as never);

    const params = { requestId: "r1", context: { toolName: "Bash" } };
    handlers.get("permissionRequest")!(params, "session-1");
    expect(agent.handleNotification).toHaveBeenCalledWith(
      "permissionRequest",
      params,
    );

    agent.handleNotification.mockClear();
    handlers.get("permissionRequest")!(params, "unknown-session");
    expect(agent.handleNotification).not.toHaveBeenCalled();

    handlers.get("sessionIdChange")!({ sessionId: "session-2" }, "session-1");
    expect(agent.handleNotification).toHaveBeenCalledWith("sessionIdChange", {
      sessionId: "session-2",
    });

    agent.handleNotification.mockClear();
    handlers.get("noticeAdded")!(
      { level: "info", content: "hello" },
      "session-2",
    );
    expect(agent.handleNotification).toHaveBeenCalledWith("noticeAdded", {
      level: "info",
      content: "hello",
    });
    agent.handleNotification.mockClear();
    handlers.get("noticeAdded")!({ level: "info", content: "old" }, "session-1");
    expect(agent.handleNotification).not.toHaveBeenCalled();
  });

  it("routes session-less notifications to registered global handlers", () => {
    const { client, handlers } = fakeRpc();
    const router = new NotificationRouter(client);
    router.attach();
    const startup = vi.fn();
    const hostNotice = vi.fn();
    router.registerGlobal("startupStage", startup);
    router.registerGlobal("hostNotice", hostNotice);

    handlers.get("startupStage")!({ stage: "runtimeSetup" });
    handlers.get("hostNotice")!({ message: "notice" });
    expect(startup).toHaveBeenCalledWith({ stage: "runtimeSetup" });
    expect(hostNotice).toHaveBeenCalledWith({ message: "notice" });

    startup.mockClear();
    handlers.get("startupStage")!({ stage: "runtimeSetup" }, "session-1");
    expect(startup).not.toHaveBeenCalled();
  });
});

describe("StdioAgent session mapping onto daemon sessions", () => {
  it("initializes a daemon session and registers it with the router", async () => {
    const { client, request } = fakeRpc();
    const router = { register: vi.fn(), unregister: vi.fn() };
    const agent = new StdioAgent(client, router as never, {});
    request.mockResolvedValueOnce({
      sessionId: "session-1",
      currentWorkdir: "/repo",
      sessionCwd: "/repo",
      workspaceRoot: "/repo",
      permissionMode: "default",
      latestTotalTokens: 12,
    });

    const result = await agent.initialize({
      workdir: "/repo",
      entrypoint: "desktop",
    } as never);

    expect(request).toHaveBeenCalledWith("initialize", {
      workdir: "/repo",
      entrypoint: "desktop",
    });
    expect(result.sessionId).toBe("session-1");
    expect(agent.sessionId).toBe("session-1");
    expect(agent.currentWorkdir).toBe("/repo");
    expect(agent.workspaceRoot).toBe("/repo");
    expect(agent.permissionMode).toBe("default");
    expect(agent.latestTotalTokens).toBe(12);
    expect(router.register).toHaveBeenCalledWith("session-1", agent);
  });

  it("carries this.sessionId on every session RPC and permission response", async () => {
    const { client, request, notify } = fakeRpc();
    const router = { register: vi.fn(), unregister: vi.fn() };
    const agent = new StdioAgent(client, router as never, {});
    agent.sessionId = "session-42";

    await agent.sendMessage(
      "hello",
      [{ path: "/tmp/a.png", mimeType: "image/png" }],
      true,
    );
    await agent.bang("ls");
    await agent.abortMessage({ clearQueue: true, resumeQueue: false });
    await agent.setPermissionMode("plan");
    await agent.setModel("test-model");
    await agent.compact("keep it short");
    await agent.askBtw("why?", { history: [] } as never);
    request.mockResolvedValueOnce({ messages: [], hasMore: false });
    await agent.getMessages({ limit: 20 } as never);

    expect(request).toHaveBeenNthCalledWith(
      1,
      "sendMessage",
      {
        text: "hello",
        images: [{ path: "/tmp/a.png", mimeType: "image/png" }],
        force: true,
      },
      "session-42",
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      "bang",
      { command: "ls" },
      "session-42",
    );
    expect(request).toHaveBeenNthCalledWith(
      3,
      "abortMessage",
      { clearQueue: true, resumeQueue: false },
      "session-42",
    );
    expect(request).toHaveBeenNthCalledWith(
      4,
      "setPermissionMode",
      { mode: "plan" },
      "session-42",
    );
    expect(request).toHaveBeenNthCalledWith(
      5,
      "setModel",
      { model: "test-model" },
      "session-42",
    );
    expect(request).toHaveBeenNthCalledWith(
      6,
      "compact",
      { customInstructions: "keep it short" },
      "session-42",
    );
    expect(request).toHaveBeenNthCalledWith(
      7,
      "askBtw",
      expect.objectContaining({ question: "why?" }),
      "session-42",
    );
    expect(request).toHaveBeenNthCalledWith(
      8,
      "getMessages",
      { limit: 20 },
      "session-42",
    );

    agent.sendPermissionResponse("req-1", { behavior: "allow" } as never);
    expect(notify).toHaveBeenCalledWith(
      "permissionResponse",
      { requestId: "req-1", decision: { behavior: "allow" } },
      "session-42",
    );
  });

  it("updates cached session state from routed notifications and follows sessionIdChange", async () => {
    const { client, request } = fakeRpc();
    const router = { register: vi.fn(), unregister: vi.fn() };
    const callbacks = {
      onLoadingChange: vi.fn(),
      onPermissionRequest: vi.fn(),
      onPermissionResolved: vi.fn(),
      onSessionIdChange: vi.fn(),
      onWorkdirChange: vi.fn(),
      onPermissionModeChange: vi.fn(),
    };
    const agent = new StdioAgent(
      client,
      router as never,
      callbacks,
    );
    agent.sessionId = "session-a";

    agent.handleNotification("loadingChange", {
      loading: true,
      latestTotalTokens: 9,
    });
    expect(agent.isStreaming).toBe(true);
    expect(agent.latestTotalTokens).toBe(9);
    expect(callbacks.onLoadingChange).toHaveBeenCalledWith(true);

    const context = { toolName: "Bash", toolInput: { command: "ls" } };
    agent.handleNotification("permissionRequest", {
      requestId: "req-1",
      context,
    });
    expect(callbacks.onPermissionRequest).toHaveBeenCalledWith("req-1", context);
    agent.handleNotification("permissionResolved", { requestId: "req-1" });
    expect(callbacks.onPermissionResolved).toHaveBeenCalledWith("req-1");

    agent.handleNotification("sessionIdChange", { sessionId: "session-b" });
    expect(agent.sessionId).toBe("session-b");
    expect(callbacks.onSessionIdChange).toHaveBeenCalledWith("session-b");

    agent.handleNotification("workdirChange", { workdir: "/tmp/sub" });
    expect(agent.currentWorkdir).toBe("/tmp/sub");
    expect(callbacks.onWorkdirChange).toHaveBeenCalledWith("/tmp/sub");
    agent.handleNotification("permissionModeChange", { mode: "plan" });
    expect(agent.permissionMode).toBe("plan");
    expect(callbacks.onPermissionModeChange).toHaveBeenCalledWith("plan");

    request.mockResolvedValueOnce({});
    await agent.sendMessage("after rename");
    expect(request).toHaveBeenLastCalledWith(
      "sendMessage",
      expect.objectContaining({ text: "after rename" }),
      "session-b",
    );
  });

  it("destroys the daemon session and unregisters the router entry", async () => {
    const { client, request } = fakeRpc();
    const router = { register: vi.fn(), unregister: vi.fn() };
    const agent = new StdioAgent(client, router as never, {});
    agent.sessionId = "session-x";
    request.mockResolvedValueOnce(undefined);
    await agent.destroy();
    expect(router.unregister).toHaveBeenCalledWith("session-x");
    expect(request).toHaveBeenCalledWith("destroy", undefined, "session-x");
  });
});
