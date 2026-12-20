import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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
  return { FakeLewisDaemonClient };
});

vi.mock("@lewis617/lewis/host", () => ({
  LewisDaemonClient: hoisted.FakeLewisDaemonClient,
  errorReplacer: (_key: string, value: unknown) => value,
}));

import {
  DaemonTransport,
  defaultDaemonLogPath,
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
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("resolves the CLI entry from LEWIS_CLI_PATH env override", () => {
    process.env.LEWIS_CLI_PATH = " /custom/lewis.js ";
    expect(resolveLewisBin()).toBe("/custom/lewis.js");
  });

  it("defaults the daemon log to ~/.lewis/logs/daemon.log", () => {
    expect(defaultDaemonLogPath()).toBe(
      path.join(os.homedir(), ".lewis", "logs", "daemon.log"),
    );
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
