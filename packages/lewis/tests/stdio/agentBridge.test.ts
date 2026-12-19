import { test, expect, vi, beforeEach } from "vitest";
import {
  Agent,
  PromptHistoryManager,
  listAllSessions,
  setSessionCustomTitle,
  readSessionWorkdir,
  generateRandomName,
  getDefaultRemoteBranch,
  validateWorktreeRemovalPath,
  normalizeEntrypoint,
  loadUserConfigEnv,
  type AgentCallbacks,
  type Message,
} from "@core/index.js";
import path from "node:path";
import {
  createWorktree,
  deriveWorktreeInfo,
  removeWorktree,
} from "../../src/utils/worktree.js";

// Mock the Agent SDK
vi.mock("@core/index.js");

// `worktreeCreationBranch` stays real: it is pure, and it is the fallback the
// bridge names a branch with when no snapshot exists.
vi.mock("../../src/utils/worktree.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/utils/worktree.js")>();
  return {
    ...actual,
    createWorktree: vi.fn(),
    deriveWorktreeInfo: vi.fn(),
    removeWorktree: vi.fn(),
  };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, tmpdir: vi.fn(() => "/tmp") };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: vi.fn(() => false), writeFileSync: vi.fn() };
});

// `isDirectory` (the recorded-workdir existence check) stats the session's
// creation dir, which is a path from a transcript fixture rather than anything
// on this machine — so every stat answers "yes, a directory".
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: vi.fn(async () => ({ isDirectory: () => true })),
  };
});

import { AgentBridge, RpcError } from "../../src/stdio/agentBridge.js";
import { INVALID_PARAMS, METHOD_NOT_FOUND } from "../../src/stdio/protocol.js";
import { existsSync, writeFileSync } from "node:fs";

// ── Helpers ──────────────────────────────────────────────────────

const REPO_ROOT = path.resolve("/fake/repo");

function createMockAgent(overrides: Record<string, unknown> = {}) {
  const messages: Message[] = [];
  const agent = {
    sessionId: "test-session-id",
    currentWorkdir: "/test/workdir",
    latestTotalTokens: 100,
    getContextWindow: vi.fn().mockReturnValue(200000),
    messages,
    sessionFilePath: "/sessions/test-session-id.jsonl",
    workspaceRoot: "/test/workdir",
    isLoading: false,
    hasPendingMessages: false,
    hasRunningBackgroundWork: false,
    customTitle: undefined as string | undefined,
    destroy: vi.fn().mockResolvedValue(undefined),
    restoreSession: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    abortMessage: vi.fn(),
    renameSession: vi.fn().mockResolvedValue(undefined),
    // 分页在 SDK 里对着内存列表切片：这一层只被要求「窗口传下去、回包原样答回来」。
    getMessagePage: vi.fn(async () => ({ messages: [], hasMore: false })),
    getThreadSummary: vi.fn(() => ({
      messageCount: 0,
      firstUserText: undefined,
      lastActiveAt: undefined,
    })),
    getPermissionMode: vi.fn().mockReturnValue("default"),
    getAvailableToolNames: vi.fn().mockReturnValue(["Bash", "Read"]),
    getTasks: vi.fn().mockResolvedValue([]),
    isCompacting: false,
    isCommandRunning: false,
    queuedMessages: [],
    getBackgroundTasks: vi.fn().mockReturnValue([]),
    ...overrides,
  };
  return agent as unknown as Agent;
}

function createBridge(extra: { onShutdownRequest?: () => void } = {}) {
  const notifications: Array<{
    method: string;
    params: unknown;
    sessionId?: string;
  }> = [];
  const bridge = new AgentBridge({
    emit: (method, params, sessionId) =>
      notifications.push({ method, params, sessionId }),
    ...(extra.onShutdownRequest
      ? { onShutdownRequest: extra.onShutdownRequest }
      : {}),
  });
  return { bridge, notifications };
}

const lastCallbacks = (): AgentCallbacks =>
  vi.mocked(Agent.create).mock.calls.at(-1)![0].callbacks as AgentCallbacks;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadUserConfigEnv).mockReturnValue({});
  vi.mocked(readSessionWorkdir).mockResolvedValue(undefined);
  vi.mocked(normalizeEntrypoint).mockReturnValue(undefined);
  vi.mocked(existsSync).mockReturnValue(false);
});

// ── initialize / restore ─────────────────────────────────────────

test("initialize creates the agent and answers with the session facts", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  const result = await bridge.handleRequest("initialize", {
    workdir: "/test/workdir",
    model: "gpt-4",
    permissionMode: "acceptEdits",
  });

  expect(result).toMatchObject({
    sessionId: "test-session-id",
    sessionCwd: "/test/workdir",
    currentWorkdir: "/test/workdir",
    permissionMode: "default",
    latestTotalTokens: 100,
  });
  expect(Agent.create).toHaveBeenCalledTimes(1);
  const options = vi.mocked(Agent.create).mock.calls[0][0];
  expect(options.workdir).toBe("/test/workdir");
  expect(options.model).toBe("gpt-4");
  expect(options.permissionMode).toBe("acceptEdits");
  expect(options.canUseTool).toBeDefined();
});

test("initialize re-attaches a live session instead of creating a second agent", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());

  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });
  const again = (await bridge.handleRequest("initialize", {
    workdir: "/somewhere/else",
    restoreSessionId: "test-session-id",
  })) as { sessionId: string; sessionCwd: string };

  expect(Agent.create).toHaveBeenCalledTimes(1);
  expect(again.sessionId).toBe("test-session-id");
  // The creation directory, not the caller's cwd.
  expect(again.sessionCwd).toBe("/test/workdir");
});

test("initialize from disk anchors on the transcript's recorded workdir", async () => {
  const { bridge } = createBridge();
  const recorded = path.join(REPO_ROOT, ".lewis", "worktrees", "feat");
  vi.mocked(readSessionWorkdir).mockResolvedValue(recorded);
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ sessionId: "restored-1", currentWorkdir: recorded }),
  );

  await bridge.handleRequest("initialize", {
    workdir: "/caller/cwd",
    restoreSessionId: "restored-1",
  });

  expect(vi.mocked(Agent.create).mock.calls[0][0].workdir).toBe(recorded);
});

test("restoreSession re-attaches the live session and replays its loading state", async () => {
  const { bridge, notifications } = createBridge();
  const agent = createMockAgent({ isLoading: true, latestTotalTokens: 42 });
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  await bridge.handleRequest(
    "restoreSession",
    { sessionId: "test-session-id" },
    "test-session-id",
  );

  expect(agent.restoreSession).not.toHaveBeenCalled();
  expect(notifications).toEqual([
    {
      method: "loadingChange",
      params: { loading: true, latestTotalTokens: 42 },
      sessionId: "test-session-id",
    },
  ]);
});

test("restoreSession loads another transcript into the bound agent", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  await bridge.handleRequest(
    "restoreSession",
    { sessionId: "older-session" },
    "test-session-id",
  );

  expect(agent.restoreSession).toHaveBeenCalledWith("older-session");
});

test("a session-scoped request without a live session is refused", async () => {
  const { bridge } = createBridge();
  await expect(
    bridge.handleRequest("getMessages", undefined, "nowhere"),
  ).rejects.toThrow("Session not found: nowhere");
  await expect(bridge.handleRequest("getMessages", undefined)).rejects.toThrow(
    "sessionId is required for this request",
  );
});

// ── Daemon registry ──────────────────────────────────────────────

test("listDaemonSessions exposes the live registry with creation workdirs", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent({
    customTitle: "My session",
    latestTotalTokens: 7,
    getThreadSummary: vi.fn(() => ({
      messageCount: 12,
      firstUserText: "hello",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    })),
  });
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  const result = (await bridge.handleRequest("listDaemonSessions", {})) as {
    sessions: Array<Record<string, unknown>>;
  };

  expect(result.sessions).toEqual([
    {
      sessionId: "test-session-id",
      sessionCwd: "/test/workdir",
      isLoading: false,
      hasRunningBackgroundWork: false,
      hasPendingMessages: false,
      messageCount: 12,
      customTitle: "My session",
      firstMessage: "hello",
      lastActiveAt: "2026-01-01T00:00:00.000Z",
    },
  ]);
});

test("listAllSessions reads every project on this host", async () => {
  const { bridge } = createBridge();
  const sessions = [{ sessionId: "s1" }];
  vi.mocked(listAllSessions).mockResolvedValue(sessions as never);

  await expect(bridge.handleRequest("listAllSessions", {})).resolves.toEqual({
    sessions,
  });
});

test("renameSession routes through the live agent, else through the transcript", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  await bridge.handleRequest("renameSession", {
    sessionId: "test-session-id",
    workdir: "/test/workdir",
    title: "Live title",
  });
  expect(agent.renameSession).toHaveBeenCalledWith("Live title");

  await bridge.handleRequest("renameSession", {
    sessionId: "cold-session",
    workdir: "/test/workdir",
    title: "Cold title",
  });
  expect(setSessionCustomTitle).toHaveBeenCalledWith(
    "cold-session",
    "/test/workdir",
    "Cold title",
  );
});

// ── Messages ─────────────────────────────────────────────────────

test("sendMessage saves the prompt and hands the text to the agent", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  await bridge.handleRequest(
    "sendMessage",
    { text: "hello" },
    "test-session-id",
  );

  expect(PromptHistoryManager.addEntry).toHaveBeenCalledWith(
    "hello",
    "test-session-id",
    {},
    "/test/workdir",
  );
  expect(agent.sendMessage).toHaveBeenCalledWith("hello", undefined);
});

test("sendMessage with force interrupts the running turn first", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  await bridge.handleRequest(
    "sendMessage",
    { text: "now", force: true },
    "test-session-id",
  );

  expect(agent.abortMessage).toHaveBeenCalledWith({ resumeQueue: false });
  expect(agent.sendMessage).toHaveBeenCalledWith("now", undefined);
});

test("sendMessage writes pasted data URLs to a temp file and keeps the data URL", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  await bridge.handleRequest(
    "sendMessage",
    {
      text: "look",
      images: [{ path: "data:image/png;base64,aGVsbG8=" }],
    },
    "test-session-id",
  );

  const call = vi.mocked(writeFileSync).mock.calls[0];
  expect(String(call[0])).toMatch(/lewis-image-.*\.png$/);
  expect(vi.mocked(agent.sendMessage).mock.calls[0][1]).toEqual([
    {
      path: "data:image/png;base64,aGVsbG8=",
      mimeType: "image/png",
      filePath: call[0],
    },
  ]);
});

test("getMessages answers the whole list, trimmed for the wire", async () => {
  const { bridge } = createBridge();
  const messages: Message[] = [
    {
      id: "m1",
      role: "assistant",
      timestamp: "2026-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "tool",
          id: "t1",
          name: "Read",
          stage: "end",
          success: true,
          images: [{ data: "aGVsbG8=", mediaType: "image/png" }],
        },
      ],
    },
  ];
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ messages }));
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  const reply = (await bridge.handleRequest(
    "getMessages",
    undefined,
    "test-session-id",
  )) as { messages: Message[]; contextUsagePercent?: number };

  expect(reply.messages).toHaveLength(1);
  const block = reply.messages[0].blocks[0];
  if (block.type !== "tool") throw new Error("expected a tool block");
  expect("images" in block).toBe(false);
  // The agent's own copy still carries the bytes.
  expect(messages[0].blocks[0]).toMatchObject({
    images: [{ data: "aGVsbG8=", mediaType: "image/png" }],
  });
  // 100 tokens over a 200k window.
  expect(reply.contextUsagePercent).toBe(0);
});

test("getMessages passes the window down and refuses a malformed one", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent({
    getMessagePage: vi.fn(async () => ({
      messages: [],
      hasMore: true,
      totalCount: 10,
    })),
  });
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  await bridge.handleRequest(
    "getMessages",
    { before: "m5", limit: 3 },
    "test-session-id",
  );
  expect(agent.getMessagePage).toHaveBeenCalledWith({ before: "m5", limit: 3 });

  await expect(
    bridge.handleRequest(
      "getMessages",
      { since: "m1", before: "m9" },
      "test-session-id",
    ),
  ).rejects.toMatchObject({ code: INVALID_PARAMS });
});

test("abortMessage aborts the turn and releases its pending approvals", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });
  const canUseTool = vi.mocked(Agent.create).mock.calls[0][0].canUseTool!;
  const pending = canUseTool({
    toolName: "Bash",
    permissionMode: "default",
    toolInput: {},
  } as never);

  await bridge.handleRequest("abortMessage", {}, "test-session-id");

  await expect(pending).resolves.toMatchObject({
    behavior: "deny",
    message: "Operation cancelled by user",
  });
  expect(agent.abortMessage).toHaveBeenCalled();
  const listed = (await bridge.handleRequest("listPendingPermissions", {})) as {
    requests: unknown[];
  };
  expect(listed.requests).toEqual([]);
});

// ── Permissions ──────────────────────────────────────────────────

test("a pending approval is listed and resolved by a later permissionResponse", async () => {
  const { bridge } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });
  const canUseTool = vi.mocked(Agent.create).mock.calls[0][0].canUseTool!;
  const pending = canUseTool({
    toolName: "Bash",
    permissionMode: "default",
    toolInput: { command: "ls" },
  } as never);

  const listed = (await bridge.handleRequest("listPendingPermissions", {})) as {
    requests: Array<{
      requestId: string;
      sessionId: string;
      context: { toolName: string };
    }>;
  };
  expect(listed.requests).toHaveLength(1);
  expect(listed.requests[0].sessionId).toBe("test-session-id");
  expect(listed.requests[0].context.toolName).toBe("Bash");

  bridge.handleNotification("permissionResponse", {
    requestId: listed.requests[0].requestId,
    decision: { behavior: "allow" },
  });

  await expect(pending).resolves.toEqual({ behavior: "allow" });
});

test("a denial without feedback aborts the session's turn", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });
  const canUseTool = vi.mocked(Agent.create).mock.calls[0][0].canUseTool!;
  const pending = canUseTool({
    toolName: "Bash",
    permissionMode: "default",
    toolInput: {},
  } as never);
  const listed = (await bridge.handleRequest("listPendingPermissions", {})) as {
    requests: Array<{ requestId: string }>;
  };

  bridge.handleNotification("permissionResponse", {
    requestId: listed.requests[0].requestId,
    decision: { behavior: "deny" },
  });
  await pending;

  expect(agent.abortMessage).toHaveBeenCalled();
});

// ── getSessionInfo ───────────────────────────────────────────────

test("getSessionInfo answers the creation workdir and the session-state family", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent({
    getTasks: vi.fn().mockResolvedValue([{ id: "t1", status: "pending" }]),
    queuedMessages: [{ id: "q1", content: "later" }],
    getBackgroundTasks: vi.fn().mockReturnValue([
      {
        id: "b1",
        type: "bash",
        status: "running",
        startTime: 1,
        command: "sleep 1",
        process: {},
        onStop: () => {},
      },
    ]),
  });
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  const info = (await bridge.handleRequest(
    "getSessionInfo",
    {},
    "test-session-id",
  )) as Record<string, unknown>;

  expect(info).toMatchObject({
    sessionId: "test-session-id",
    sessionCwd: "/test/workdir",
    latestTotalTokens: 100,
    permissionMode: "default",
    availableTools: ["Bash", "Read"],
    isCompacting: false,
    isCommandRunning: false,
  });
  expect(info.tasks).toEqual([{ id: "t1", status: "pending" }]);
  expect(info.queuedMessages).toEqual([{ id: "q1", content: "later" }]);
  // 背景任务是可过线的摘要，不是带 process / onStop 的活对象。
  expect(info.backgroundTasks).toEqual([
    {
      id: "b1",
      type: "bash",
      status: "running",
      startTime: 1,
      command: "sleep 1",
      description: undefined,
      endTime: undefined,
      exitCode: undefined,
      runtime: undefined,
      outputPath: undefined,
    },
  ]);
});

// ── destroy / shutdown ───────────────────────────────────────────

test("destroy removes the session and destroys its agent", async () => {
  const { bridge } = createBridge();
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  const reply = await bridge.handleRequest(
    "destroy",
    undefined,
    "test-session-id",
  );

  expect(reply).toEqual({ worktreeRemoved: false, worktreeRemoval: "none" });
  expect(agent.destroy).toHaveBeenCalled();
  const listed = (await bridge.handleRequest("listDaemonSessions", {})) as {
    sessions: unknown[];
  };
  expect(listed.sessions).toEqual([]);
  // Idempotent for an id nobody hosts.
  await expect(
    bridge.handleRequest("destroy", undefined, "test-session-id"),
  ).resolves.toMatchObject({ worktreeRemoval: "none" });
});

test("destroy { removeWorktree } removes the worktree the session was created in", async () => {
  const { bridge } = createBridge();
  const worktreePath = path.join(REPO_ROOT, ".lewis", "worktrees", "feat");
  vi.mocked(deriveWorktreeInfo).mockReturnValue({
    path: worktreePath,
    // Whatever HEAD the worktree is on now — the branch recorded at creation
    // comes from the path, not from this.
    branch: "some-other-branch",
    repoRoot: REPO_ROOT,
    hookBased: false,
  });
  vi.mocked(removeWorktree).mockResolvedValue(true);
  vi.mocked(Agent.create).mockResolvedValue(
    createMockAgent({ currentWorkdir: worktreePath }),
  );
  await bridge.handleRequest("initialize", { workdir: worktreePath });

  const reply = await bridge.handleRequest(
    "destroy",
    { removeWorktree: true },
    "test-session-id",
  );

  expect(reply).toEqual({ worktreeRemoved: false, worktreeRemoval: "pending" });
  await vi.waitFor(() => expect(removeWorktree).toHaveBeenCalled());
  expect(vi.mocked(removeWorktree).mock.calls[0][0]).toMatchObject({
    path: worktreePath,
    // 创建时记下的那个分支（由 worktree 路径推导），不是工作树此刻的 HEAD。
    branch: "worktree-feat",
    repoRoot: REPO_ROOT,
  });
});

test("shutdown is not offered when the transport has no shutdown hook", async () => {
  const { bridge } = createBridge();
  await expect(bridge.handleRequest("shutdown", {})).rejects.toMatchObject({
    code: METHOD_NOT_FOUND,
  });
});

test("shutdown destroys every session, then hands the exit to the transport", async () => {
  const onShutdownRequest = vi.fn();
  const { bridge } = createBridge({ onShutdownRequest });
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  await expect(bridge.handleRequest("shutdown", {})).resolves.toBeNull();
  expect(agent.destroy).toHaveBeenCalled();
  expect(onShutdownRequest).toHaveBeenCalled();
});

test("an unknown method answers with a JSON-RPC Method-not-found error", async () => {
  const { bridge } = createBridge();
  await expect(
    bridge.handleRequest("compact" as never, {}),
  ).rejects.toMatchObject({ code: METHOD_NOT_FOUND });
});

// ── Notifications ────────────────────────────────────────────────

test("onSessionIdChange moves the registry key and emits under the old id", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  lastCallbacks().onSessionIdChange!("renamed-session-id");

  expect(notifications).toEqual([
    {
      method: "sessionIdChange",
      params: { sessionId: "renamed-session-id" },
      sessionId: "test-session-id",
    },
  ]);
  // 会话仍在注册表里，只是换了键。
  await expect(
    bridge.handleRequest("getMessages", undefined, "renamed-session-id"),
  ).resolves.toMatchObject({ messages: [] });
  await expect(
    bridge.handleRequest("getMessages", undefined, "test-session-id"),
  ).rejects.toThrow("Session not found");
});

test("user and assistant messages are pushed as notifications", async () => {
  const { bridge, notifications } = createBridge();
  const messages: Message[] = [
    {
      id: "m1",
      role: "user",
      timestamp: "2026-01-01T00:00:00.000Z",
      blocks: [{ type: "text", content: "hi" }],
    },
    {
      id: "m2",
      role: "assistant",
      timestamp: "2026-01-01T00:00:01.000Z",
      blocks: [{ type: "text", content: "hello" }],
    },
  ];
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent({ messages }));
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  const callbacks = lastCallbacks();
  callbacks.onUserMessageAdded!({} as never);
  callbacks.onAssistantMessageAdded!("m2");

  expect(notifications).toEqual([
    {
      method: "userMessageAdded",
      params: { message: messages[0] },
      sessionId: "test-session-id",
    },
    {
      method: "assistantMessageAdded",
      params: { message: messages[1] },
      sessionId: "test-session-id",
    },
  ]);
});

test("loading and background-task changes are pushed with their payloads", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });

  const callbacks = lastCallbacks();
  callbacks.onLoadingChange!(true);
  callbacks.onBackgroundTasksChange!([
    {
      id: "b1",
      type: "bash",
      status: "running",
      startTime: 1,
      command: "sleep 1",
      process: {},
      onStop: () => {},
    } as never,
  ]);

  expect(notifications).toMatchObject([
    {
      method: "loadingChange",
      params: { loading: true, latestTotalTokens: 100 },
      sessionId: "test-session-id",
    },
    {
      method: "backgroundTasksChange",
      params: { tasks: [{ id: "b1", status: "running", command: "sleep 1" }] },
      sessionId: "test-session-id",
    },
  ]);
});

test("streaming content chunks are coalesced per message and end flushes immediately", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });
  const callbacks = lastCallbacks();
  vi.useFakeTimers();
  try {
    callbacks.onAssistantContentUpdated!({
      messageId: "m1",
      chunk: "Hel",
      stage: "streaming",
    });
    callbacks.onAssistantContentUpdated!({
      messageId: "m1",
      chunk: "lo",
      stage: "streaming",
    });
    expect(notifications).toEqual([]);
    vi.advanceTimersByTime(99);
    expect(notifications).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(notifications).toEqual([
      {
        method: "assistantContentUpdated",
        params: { messageId: "m1", chunk: "Hello", stage: "streaming" },
        sessionId: "test-session-id",
      },
    ]);

    // Boundaries flush pending deltas in arrival order, then emit immediately.
    notifications.length = 0;
    callbacks.onAssistantContentUpdated!({
      messageId: "m1",
      chunk: "A",
      stage: "streaming",
    });
    callbacks.onAssistantContentUpdated!({
      messageId: "m2",
      chunk: "B",
      stage: "streaming",
    });
    callbacks.onAssistantContentUpdated!({
      messageId: "m2",
      chunk: "",
      stage: "end",
    });
    expect(notifications).toEqual([
      {
        method: "assistantContentUpdated",
        params: { messageId: "m1", chunk: "A", stage: "streaming" },
        sessionId: "test-session-id",
      },
      {
        method: "assistantContentUpdated",
        params: { messageId: "m2", chunk: "B", stage: "streaming" },
        sessionId: "test-session-id",
      },
      {
        method: "assistantContentUpdated",
        params: { messageId: "m2", chunk: "", stage: "end" },
        sessionId: "test-session-id",
      },
    ]);
    vi.advanceTimersByTime(200);
    expect(notifications).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

test("tool streaming updates are coalesced and stripped, snapshots emit immediately", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });
  const callbacks = lastCallbacks();
  const image = { data: "aGVsbG8=", mediaType: "image/png" };
  vi.useFakeTimers();
  try {
    callbacks.onToolBlockUpdated!({
      id: "t1",
      messageId: "m1",
      name: "Bash",
      stage: "start",
      parameters: "",
      images: [image],
    });
    expect(notifications).toEqual([
      {
        method: "toolBlockUpdated",
        params: {
          id: "t1",
          messageId: "m1",
          name: "Bash",
          stage: "start",
          parameters: "",
        },
        sessionId: "test-session-id",
      },
    ]);

    notifications.length = 0;
    callbacks.onToolBlockUpdated!({
      id: "t1",
      messageId: "m1",
      name: "Bash",
      stage: "streaming",
      parametersChunk: '{"a',
      parameters: "should-be-stripped",
      images: [image],
    });
    callbacks.onToolBlockUpdated!({
      id: "t1",
      messageId: "m1",
      name: "Bash",
      stage: "streaming",
      parametersChunk: '":1}',
      images: [image],
    });
    expect(notifications).toEqual([]);
    vi.advanceTimersByTime(100);
    expect(notifications).toEqual([
      {
        method: "toolBlockUpdated",
        params: {
          id: "t1",
          messageId: "m1",
          name: "Bash",
          stage: "streaming",
          parametersChunk: '{"a":1}',
        },
        sessionId: "test-session-id",
      },
    ]);
    expect("parameters" in (notifications[0].params as object)).toBe(false);
    expect("images" in (notifications[0].params as object)).toBe(false);

    // A boundary snapshot flushes pending streaming deltas before itself.
    notifications.length = 0;
    callbacks.onToolBlockUpdated!({
      id: "t1",
      messageId: "m1",
      name: "Bash",
      stage: "streaming",
      parametersChunk: '{"b',
    });
    callbacks.onToolBlockUpdated!({
      id: "t1",
      messageId: "m1",
      name: "Bash",
      stage: "running",
      parameters: '{"b":2}',
      images: [image],
    });
    expect(notifications).toEqual([
      {
        method: "toolBlockUpdated",
        params: {
          id: "t1",
          messageId: "m1",
          name: "Bash",
          stage: "streaming",
          parametersChunk: '{"b',
        },
        sessionId: "test-session-id",
      },
      {
        method: "toolBlockUpdated",
        params: {
          id: "t1",
          messageId: "m1",
          name: "Bash",
          stage: "running",
          parameters: '{"b":2}',
        },
        sessionId: "test-session-id",
      },
    ]);
    expect("images" in (notifications[1].params as object)).toBe(false);

    notifications.length = 0;
    callbacks.onToolBlockUpdated!({
      id: "t1",
      messageId: "m1",
      name: "Bash",
      stage: "end",
      parameters: '{"b":2}',
      success: true,
      result: "ok",
    });
    expect(notifications[0]).toMatchObject({
      method: "toolBlockUpdated",
      params: {
        id: "t1",
        messageId: "m1",
        stage: "end",
        parameters: '{"b":2}',
        success: true,
        result: "ok",
      },
    });
    vi.advanceTimersByTime(200);
    expect(notifications).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test("notices emit immediately and discarding a message drops its pending deltas", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });
  const callbacks = lastCallbacks();
  vi.useFakeTimers();
  try {
    callbacks.onAssistantContentUpdated!({
      messageId: "m1",
      chunk: "half",
      stage: "streaming",
    });
    callbacks.onAssistantMessageDiscarded!("m1");
    expect(notifications).toEqual([
      {
        method: "assistantMessageDiscarded",
        params: { messageId: "m1" },
        sessionId: "test-session-id",
      },
    ]);
    vi.advanceTimersByTime(200);
    expect(notifications).toHaveLength(1);

    notifications.length = 0;
    callbacks.onNoticeAdded!({
      level: "error",
      content: "boom",
      scope: "turn",
    });
    callbacks.onNoticeAdded!({ level: "info", content: "hello" });
    expect(notifications).toEqual([
      {
        method: "noticeAdded",
        params: { level: "error", content: "boom", scope: "turn" },
        sessionId: "test-session-id",
      },
      {
        method: "noticeAdded",
        params: { level: "info", content: "hello" },
        sessionId: "test-session-id",
      },
    ]);
    expect("scope" in (notifications[1].params as object)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("streaming frames flush before boundaries and follow sessionIdChange", async () => {
  const { bridge, notifications } = createBridge();
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });
  const callbacks = lastCallbacks();
  vi.useFakeTimers();
  try {
    callbacks.onAssistantContentUpdated!({
      messageId: "m1",
      chunk: "a",
      stage: "streaming",
    });
    callbacks.onLoadingChange!(false);
    expect(notifications).toEqual([
      {
        method: "assistantContentUpdated",
        params: { messageId: "m1", chunk: "a", stage: "streaming" },
        sessionId: "test-session-id",
      },
      {
        method: "loadingChange",
        params: { loading: false, latestTotalTokens: 100 },
        sessionId: "test-session-id",
      },
    ]);

    notifications.length = 0;
    callbacks.onSessionIdChange!("renamed-session-id");
    expect(notifications).toEqual([
      {
        method: "sessionIdChange",
        params: { sessionId: "renamed-session-id" },
        sessionId: "test-session-id",
      },
    ]);
    notifications.length = 0;
    callbacks.onAssistantContentUpdated!({
      messageId: "m2",
      chunk: "b",
      stage: "streaming",
    });
    vi.advanceTimersByTime(100);
    expect(notifications).toEqual([
      {
        method: "assistantContentUpdated",
        params: { messageId: "m2", chunk: "b", stage: "streaming" },
        sessionId: "renamed-session-id",
      },
    ]);

    // Pending deltas flush under the old envelope before a session rename.
    notifications.length = 0;
    callbacks.onAssistantContentUpdated!({
      messageId: "m3",
      chunk: "c",
      stage: "streaming",
    });
    callbacks.onSessionIdChange!("newer-session-id");
    expect(notifications).toEqual([
      {
        method: "assistantContentUpdated",
        params: { messageId: "m3", chunk: "c", stage: "streaming" },
        sessionId: "renamed-session-id",
      },
      {
        method: "sessionIdChange",
        params: { sessionId: "newer-session-id" },
        sessionId: "renamed-session-id",
      },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

test("destroying a session disposes its coalescer so pending deltas never flush", async () => {
  const { bridge, notifications } = createBridge();
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  await bridge.handleRequest("initialize", { workdir: "/test/workdir" });
  const callbacks = lastCallbacks();
  vi.useFakeTimers();
  try {
    callbacks.onAssistantContentUpdated!({
      messageId: "m1",
      chunk: "pending",
      stage: "streaming",
    });
    await bridge.handleRequest("destroy", undefined, "test-session-id");
    vi.advanceTimersByTime(200);
    expect(notifications).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

// ── Worktrees ────────────────────────────────────────────────────

test("createWorktree creates one under the given repo and reports the base branch", async () => {
  const { bridge } = createBridge();
  vi.mocked(generateRandomName).mockReturnValue("calm-river");
  vi.mocked(getDefaultRemoteBranch).mockReturnValue("main");
  vi.mocked(createWorktree).mockResolvedValue({
    name: "calm-river",
    path: path.join(REPO_ROOT, ".lewis", "worktrees", "calm-river"),
    branch: "lewis-worktree-calm-river",
    repoRoot: REPO_ROOT,
    isNew: true,
    hookBased: false,
  } as never);

  const result = (await bridge.handleRequest("createWorktree", {
    workdir: REPO_ROOT,
  })) as Record<string, unknown>;

  expect(result).toMatchObject({
    name: "calm-river",
    branch: "lewis-worktree-calm-river",
    repoRoot: REPO_ROOT,
    baseBranch: "main",
    isNew: true,
    hookBased: false,
  });
});

test("removeWorktree validates the path inside the repo, then removes it", async () => {
  const { bridge } = createBridge();
  vi.mocked(removeWorktree).mockResolvedValue(true);
  const target = path.join(REPO_ROOT, ".lewis", "worktrees", "feat");

  const result = await bridge.handleRequest("removeWorktree", {
    path: target,
    branch: "lewis-worktree-feat",
    repoRoot: REPO_ROOT,
  });

  expect(validateWorktreeRemovalPath).toHaveBeenCalledWith(target, REPO_ROOT);
  expect(result).toEqual({ ok: true, removed: true });
});

test("removeWorktree surfaces a path refusal as a protocol error", async () => {
  const { bridge } = createBridge();
  vi.mocked(validateWorktreeRemovalPath).mockImplementation(() => {
    throw new Error("path resolves outside the repo root");
  });

  await expect(
    bridge.handleRequest("removeWorktree", {
      path: "/elsewhere",
      branch: "b",
      repoRoot: REPO_ROOT,
    }),
  ).rejects.toBeInstanceOf(RpcError);
});
