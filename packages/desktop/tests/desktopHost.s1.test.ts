import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
} from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DesktopHost } from "../src/main/desktopHost";
import { ConfigStore } from "../src/main/configStore";
import { LOCAL_HOST } from "../src/main/sshHosts";

function fakeAgent(sessionId = "session-1"): {
  sessionId: string;
  currentWorkdir: string;
  sessionCwd: string;
  workspaceRoot: string;
  isStreaming: boolean;
  isCommandRunning: boolean;
  latestTotalTokens: number;
  tasks: unknown[];
  backgroundTasks: unknown[];
  queuedMessages: unknown[];
  sendMessage: ReturnType<typeof vi.fn>;
  bang: ReturnType<typeof vi.fn>;
  abortMessage: ReturnType<typeof vi.fn>;
  setPermissionMode: ReturnType<typeof vi.fn>;
  sendPermissionResponse: ReturnType<typeof vi.fn>;
  getMessages: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
} {
  return {
    sessionId,
    currentWorkdir: "/repo",
    sessionCwd: "/repo",
    workspaceRoot: "/repo",
    isStreaming: false,
    isCommandRunning: false,
    latestTotalTokens: 0,
    tasks: [],
    backgroundTasks: [],
    queuedMessages: [],
    sendMessage: vi.fn(async () => undefined),
    bang: vi.fn(async () => undefined),
    abortMessage: vi.fn(async () => undefined),
    setPermissionMode: vi.fn(async () => undefined),
    sendPermissionResponse: vi.fn(),
    getMessages: vi.fn(async () => ({ messages: [], hasMore: false })),
    destroy: vi.fn(async () => undefined),
  };
}

describe("DesktopHost S1 core message dispatch", () => {
  let tempDir: string;
  let hosts: DesktopHost[] = [];
  let post: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-desktop-host-test-"));
    hosts = [];
  });

  afterEach(async () => {
    for (const host of hosts) {
      await host.dispose();
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function makeHost(): DesktopHost {
    const store = new ConfigStore(path.join(tempDir, "lewis-desktop.json"));
    const host = new DesktopHost(store);
    post = vi.fn();
    (host as unknown as { postMessage: (m: unknown) => void }).postMessage =
      post as unknown as (m: unknown) => void;
    hosts.push(host);
    return host;
  }

  function lastMessage(command: string): Record<string, unknown> | undefined {
    for (let i = post.mock.calls.length - 1; i >= 0; i -= 1) {
      const message = post.mock.calls[i][0] as Record<string, unknown>;
      if (message.command === command) return message;
    }
    return undefined;
  }

  function messagesFor(command: string): Array<Record<string, unknown>> {
    return post.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((message) => message.command === command);
  }

  it("sendMessage pushes the no-workdir hint when no agent is bound", async () => {
    const host = makeHost();
    await host.handleWebviewMessage({ command: "sendMessage", text: "hi" });
    const append = lastMessage("appendMessage");
    expect(append).toBeDefined();
    expect(append?.paneId).toBe("pane-1");
    const message = append?.message as {
      blocks?: Array<{ content?: string }>;
    };
    expect(message.blocks?.[0]?.content).toContain("请先选择工作目录");
  });

  it("sendMessage forwards text and images to the bound agent, and routes bang", async () => {
    const host = makeHost();
    const agent = fakeAgent();
    host.panes[0].agent = agent as never;
    host.agentHosts.set(agent as never, LOCAL_HOST);

    // A stale webview may still carry `force`; the host drops it — every
    // message is queued, so the agent gets text and images only.
    await host.handleWebviewMessage({
      command: "sendMessage",
      text: "hello",
      images: [{ data: "/tmp/shot.png", mediaType: "image/png" }],
      force: true,
    });
    expect(agent.sendMessage).toHaveBeenCalledWith("hello", [
      { path: "/tmp/shot.png", mimeType: "image/png" },
    ]);

    await host.handleWebviewMessage({
      command: "sendMessage",
      text: "!pwd",
    });
    expect(agent.bang).toHaveBeenCalledWith("pwd");

    agent.sendMessage.mockRejectedValueOnce(new Error("boom"));
    await host.handleWebviewMessage({ command: "sendMessage", text: "fail" });
    const append = lastMessage("appendMessage");
    const message = append?.message as {
      blocks?: Array<{ content?: string }>;
    };
    expect(message.blocks?.[0]?.content).toContain("发送消息失败");
    expect(message.blocks?.[0]?.content).toContain("~/.lewis/logs");
  });

  it("abortMessage drops pending confirmations before aborting the agent", async () => {
    const host = makeHost();
    const agent = fakeAgent();
    host.panes[0].agent = agent as never;
    host.agentHosts.set(agent as never, LOCAL_HOST);
    const resolve = vi.fn();
    host.pendingConfirmations.set("confirmation-1", {
      resolve,
      requestId: "req-1",
      agent: agent as never,
      toolName: "Bash",
      confirmationType: "命令执行待确认",
      toolInput: { command: "sleep 100" },
    });

    await host.handleWebviewMessage({ command: "abortMessage" });

    expect(agent.abortMessage).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(undefined);
    expect(host.pendingConfirmations.size).toBe(0);
    expect(host.userAbortedAgents.has(agent as never)).toBe(true);
    expect(lastMessage("hideConfirmation")).toMatchObject({
      paneId: "pane-1",
      confirmationId: "confirmation-1",
    });
  });

  it("permission request routes showConfirmation and resolves the approval decision", async () => {
    const host = makeHost();
    const agent = fakeAgent();
    host.panes[0].agent = agent as never;
    host.agentHosts.set(agent as never, LOCAL_HOST);

    const pending = host.handleToolPermissionRequest(
      agent as never,
      {
        toolName: "Bash",
        toolInput: { command: "ls" },
      } as never,
      "req-bash",
    );
    const shown = lastMessage("showConfirmation");
    expect(shown).toMatchObject({
      paneId: "pane-1",
      toolName: "Bash",
      confirmationType: "命令执行待确认",
      toolInput: { command: "ls" },
    });
    const confirmationId = shown?.confirmationId as string;

    const decision = {
      behavior: "allow",
      updatedInput: { command: "ls -la" },
    };
    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId,
      approved: true,
      decision,
    });
    await expect(pending).resolves.toEqual(decision);
    expect(host.pendingConfirmations.size).toBe(0);
    expect(lastMessage("focusInput")).toBeDefined();
    expect(lastMessage("scrollToBottom")).toBeDefined();
  });

  it("AskUserQuestion uses the question confirmation type and forwards its custom decision", async () => {
    const host = makeHost();
    const agent = fakeAgent();
    host.panes[0].agent = agent as never;
    host.agentHosts.set(agent as never, LOCAL_HOST);

    const pending = host.handleToolPermissionRequest(
      agent as never,
      {
        toolName: "AskUserQuestion",
        toolInput: { questions: [{ question: "Which branch?" }] },
      } as never,
      "req-question",
    );
    const shown = lastMessage("showConfirmation");
    expect(shown).toMatchObject({
      toolName: "AskUserQuestion",
      confirmationType: "问题待回答",
      toolInput: { questions: [{ question: "Which branch?" }] },
    });
    const decision = {
      behavior: "allow",
      updatedInput: { answers: { "Which branch?": "main" } },
    };
    await host.handleWebviewMessage({
      command: "confirmationResponse",
      confirmationId: shown?.confirmationId,
      approved: true,
      decision,
    });
    await expect(pending).resolves.toEqual(decision);
  });

  it("denying a confirmation aborts the turn and resolves a deny decision", async () => {
    const host = makeHost();
    const agent = fakeAgent();
    host.panes[0].agent = agent as never;
    host.agentHosts.set(agent as never, LOCAL_HOST);

    const pending = host.handleToolPermissionRequest(
      agent as never,
      { toolName: "Write", toolInput: { file_path: "/repo/a.ts" } } as never,
      "req-write",
    );
    const shown = lastMessage("showConfirmation");
    host.handleConfirmationResponse(shown?.confirmationId as string, false);

    await expect(pending).resolves.toMatchObject({
      behavior: "deny",
      message: "用户拒绝了操作",
    });
    expect(agent.abortMessage).toHaveBeenCalledTimes(1);
    expect(host.userAbortedAgents.has(agent as never)).toBe(true);
  });

  it("permissionResolved withdraws the card and resolves undefined", async () => {
    const host = makeHost();
    const agent = fakeAgent();
    host.panes[0].agent = agent as never;
    host.agentHosts.set(agent as never, LOCAL_HOST);

    const pending = host.handleToolPermissionRequest(
      agent as never,
      { toolName: "Bash", toolInput: { command: "pwd" } } as never,
      "req-resolved",
    );
    const shown = lastMessage("showConfirmation");
    host.handlePermissionResolved("req-resolved");
    await expect(pending).resolves.toBeUndefined();
    expect(lastMessage("hideConfirmation")).toMatchObject({
      paneId: "pane-1",
      confirmationId: shown?.confirmationId,
    });
  });

  it("settings RPC reads and writes the narrowed user-preference patch", async () => {
    const host = makeHost();
    const request = vi.fn(async (method: string, params?: unknown) => {
      if (method === "getUserSettings") {
        return {
          language: "zh",
          contextLength: 128000,
          preferenceSources: { language: "user" },
        };
      }
      if (method === "updateUserSettings") {
        return {
          ...(params as Record<string, unknown>),
          preferenceSources: { language: "org" },
        };
      }
      return {};
    });
    host.client = { request, dispose: vi.fn() } as never;
    host.router = {} as never;

    await host.handleWebviewMessage({ command: "getConfiguration" });
    expect(request).toHaveBeenCalledWith("getUserSettings");
    const readReply = lastMessage("configurationResponse");
    expect(readReply?.configurationData).toMatchObject({
      language: "zh",
      contextLength: 128000,
      preferenceSources: { language: "user" },
    });

    await host.handleWebviewMessage({
      command: "updateConfiguration",
      configurationData: {
        language: "zh",
        contextLength: 128000,
        autoMemoryEnabled: false,
        autoMemoryFrequency: 3,
        prefersReducedMotion: true,
        enableReplCoreTools: false,
        viewMode: "verbose",
      },
    });

    const patch = {
      language: "zh",
      contextLength: 128000,
      autoMemoryEnabled: false,
      autoMemoryFrequency: 3,
      prefersReducedMotion: true,
      enableReplCoreTools: false,
      viewMode: "verbose",
    };
    expect(request).toHaveBeenLastCalledWith("updateUserSettings", patch);
    expect(lastMessage("configurationUpdated")).toBeDefined();
    expect(lastMessage("configurationResponse")?.configurationData).toMatchObject(
      patch,
    );
    expect(lastMessage("focusInput")).toBeDefined();
    expect(lastMessage("scrollToBottom")).toBeDefined();
  });

  it("settings RPC failure shows the failing raw key and configurationError", async () => {
    const host = makeHost();
    const request = vi.fn(async (method: string) => {
      if (method === "updateUserSettings") throw new Error("disk full");
      return {};
    });
    host.client = { request, dispose: vi.fn() } as never;
    host.router = {} as never;

    await host.handleWebviewMessage({
      command: "updateConfiguration",
      configurationData: { language: "fr" },
    });

    const toast = lastMessage("showToast");
    expect(toast?.toast).toMatchObject({
      type: "error",
      message: expect.stringContaining("设置未写入「language」"),
    });
    expect(((toast?.toast ?? {}) as { message?: string }).message).toContain(
      "disk full",
    );
    expect(lastMessage("configurationError")).toBeDefined();
    expect(messagesFor("configurationUpdated")).toHaveLength(0);
  });

  it("surfaces the workdir state envelope and keeps remote clients per host", () => {
    const host = makeHost();
    expect(() => host.clientFor("ssh-host")).toThrow(
      "lewis daemon client not initialized for host ssh-host",
    );
    // Local is always the first option; any WSL distros (win32 only) and SSH
    // connections follow in host-owned order.
    expect(host.hostOptions()[0]).toMatchObject({
      id: LOCAL_HOST,
      label: "本地",
      kind: "local",
    });

    host.pushWorkdirState(LOCAL_HOST, ["/repo/a"]);
    const pushed = lastMessage("desktopWorkdirState");
    expect(pushed).toMatchObject({
      host: LOCAL_HOST,
      recentWorkdirs: ["/repo/a"],
    });
    if (!pushed) throw new Error("desktopWorkdirState was not pushed");
    expect(Array.isArray(pushed.hosts)).toBe(true);
    expect(Array.isArray(pushed.sshConnections)).toBe(true);
    const hostOptions = pushed.hostOptions as Array<Record<string, unknown>>;
    expect(hostOptions[0]).toMatchObject({
      id: LOCAL_HOST,
      label: "本地",
      kind: "local",
    });
  });

  it("desktopRestartDaemon restarts the local daemon, interrupts running sessions and toasts success", async () => {
    const host = makeHost();
    const restartDaemon = vi.fn(async () => ({
      version: "1.7.7",
      buildId: "bundle-hash",
      pid: 99,
    }));
    host.client = { restartDaemon, dispose: vi.fn() } as never;
    host.router = {} as never;
    host.initPromise = Promise.resolve();
    const agent = fakeAgent();
    agent.isStreaming = true;
    host.agents.set(`${LOCAL_HOST}:${agent.sessionId}`, agent as never);
    host.agentHosts.set(agent as never, LOCAL_HOST);
    host.panes[0].agent = agent as never;

    await host.handleWebviewMessage({ command: "desktopRestartDaemon" });

    expect(restartDaemon).toHaveBeenCalledTimes(1);
    expect(host.agents.size).toBe(0);
    const toasts = messagesFor("showToast").map(
      (m) => m.toast as { type?: string; message?: string; id?: string },
    );
    expect(toasts).toContainEqual(
      expect.objectContaining({
        type: "info",
        id: "daemon-restart",
        message: expect.stringContaining("1 个正在运行的本地会话"),
      }),
    );
    expect(toasts).toContainEqual(
      expect.objectContaining({
        type: "success",
        id: "daemon-restart",
        message: "本地 lewis daemon 已重启",
      }),
    );
  });

  it("desktopRestartDaemon reports restart failures instead of staying silent", async () => {
    const host = makeHost();
    const restartDaemon = vi.fn(async () => {
      throw new Error("spawn failed");
    });
    host.client = { restartDaemon, dispose: vi.fn() } as never;
    host.router = {} as never;
    host.initPromise = Promise.resolve();

    await host.handleWebviewMessage({ command: "desktopRestartDaemon" });

    expect(restartDaemon).toHaveBeenCalledTimes(1);
    const toasts = messagesFor("showToast").map(
      (m) => m.toast as { type?: string; message?: string; id?: string },
    );
    expect(toasts).toContainEqual(
      expect.objectContaining({
        type: "error",
        id: "daemon-restart",
        message: expect.stringContaining("重启本地 lewis daemon 失败：spawn failed"),
      }),
    );
  });

  it("onLocalClientClosed drops agents, clears the client and tells the user", () => {
    const host = makeHost();
    const agent = fakeAgent();
    host.client = {} as never;
    host.router = {} as never;
    host.initPromise = Promise.resolve();
    host.agents.set(`${LOCAL_HOST}:${agent.sessionId}`, agent as never);
    host.agentHosts.set(agent as never, LOCAL_HOST);

    host.onLocalClientClosed("daemon exited");

    expect(host.client).toBeNull();
    expect(host.router).toBeNull();
    expect(host.initPromise).toBeNull();
    expect(host.agents.size).toBe(0);
    expect(host.agentHosts.size).toBe(0);
    const toast = lastMessage("showToast");
    expect(toast?.toast).toMatchObject({
      type: "error",
      message: expect.stringContaining("lewis daemon 连接已断开"),
    });
  });
});
