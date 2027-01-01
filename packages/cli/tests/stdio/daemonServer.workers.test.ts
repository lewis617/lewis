/**
 * Supervisor + per-session worker behavior, exercised with real
 * SessionWorkerHost/AgentBridge instances over the in-memory worker transport
 * (tests/helpers/inProcessWorkers.ts). Covers routing, multi-client
 * permissions, worker lifecycle/crash isolation, config reload broadcast and
 * branchSession detach hosting.
 */

import { test, expect, vi, beforeEach, afterEach } from "vitest";
import net from "node:net";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  Agent,
  loadUserConfigEnv,
  loadMergedLewisConfig,
  readSessionWorkdir,
  updateUserPreferenceSettings,
  readUserPreferenceView,
  type Message,
  type PermissionDecision,
  type UserPreferenceSettings,
  type UserPreferenceSource,
} from "@core/index.js";

type AgentOptions = Parameters<typeof Agent.create>[0];

const defaultPreferenceSources: Record<
  keyof UserPreferenceSettings,
  UserPreferenceSource
> = {
  language: "user",
  contextLength: "default",
  autoMemoryEnabled: "default",
  autoMemoryFrequency: "default",
  enableReplCoreTools: "default",
  viewMode: "default",
  prefersReducedMotion: "default",
  preferredNotifChannel: "default",
  terminalTitleFromRename: "default",
};

vi.mock("@core/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@core/index.js")>();
  return {
    ...actual,
    Agent: { create: vi.fn() },
    loadUserConfigEnv: vi.fn(() => ({})),
    loadMergedLewisConfig: vi.fn(() => ({})),
    readSessionWorkdir: vi.fn(async () => null),
    updateUserPreferenceSettings: vi.fn(async () => {}),
    readUserPreferenceView: vi.fn(() => ({
      values: { language: "zh-CN" },
      sources: {
        language: "user",
        contextLength: "default",
        autoMemoryEnabled: "default",
        autoMemoryFrequency: "default",
        enableReplCoreTools: "default",
        viewMode: "default",
        prefersReducedMotion: "default",
        preferredNotifChannel: "default",
        terminalTitleFromRename: "default",
      },
    })),
  };
});

import { DaemonServer } from "../../src/stdio/daemonServer.js";
import { isWindowsPipeName } from "../../src/daemon/socketPath.js";
import { daemonTestSocketPath } from "../helpers/daemonSocket.js";
import { createInProcessWorkers } from "../helpers/inProcessWorkers.js";

interface MockAgent {
  sessionId: string;
  currentWorkdir: string;
  workspaceRoot: string;
  latestTotalTokens: number;
  getContextWindow: ReturnType<typeof vi.fn>;
  messages: Message[];
  displayMessages: Message[];
  destroy: ReturnType<typeof vi.fn>;
  restoreSession: ReturnType<typeof vi.fn>;
  sendMessage: ReturnType<typeof vi.fn>;
  bang: ReturnType<typeof vi.fn>;
  abortMessage: ReturnType<typeof vi.fn>;
  clearMessages: ReturnType<typeof vi.fn>;
  truncateHistory: ReturnType<typeof vi.fn>;
  removeQueuedMessage: ReturnType<typeof vi.fn>;
  getPermissionMode: ReturnType<typeof vi.fn>;
  setPermissionMode: ReturnType<typeof vi.fn>;
  getMcpServers: ReturnType<typeof vi.fn>;
  connectMcpServer: ReturnType<typeof vi.fn>;
  disconnectMcpServer: ReturnType<typeof vi.fn>;
  getSlashCommands: ReturnType<typeof vi.fn>;
  getAvailableToolNames: ReturnType<typeof vi.fn>;
  getTasks: ReturnType<typeof vi.fn>;
  getBackgroundTasks: ReturnType<typeof vi.fn>;
  getThreadSummary: ReturnType<typeof vi.fn>;
  reloadConfiguration: ReturnType<typeof vi.fn>;
  reloadPlugins: ReturnType<typeof vi.fn>;
  addSystemReminder: ReturnType<typeof vi.fn>;
  applyHostMcpServers: ReturnType<typeof vi.fn>;
  branchSession: ReturnType<typeof vi.fn>;
  isLoading: boolean;
  hasPendingMessages: boolean;
  hasRunningBackgroundWork: boolean;
  isCompacting: boolean;
  isCommandRunning: boolean;
  queuedMessages: unknown[];
  customTitle?: string;
  sessionFilePath: string;
}

function createMockAgent(
  sessionId: string,
  overrides: Record<string, unknown> = {},
): MockAgent {
  const messages: Message[] = [];
  const base = path.resolve("/test");
  const agent: MockAgent = {
    sessionId,
    currentWorkdir: path.join(base, sessionId),
    workspaceRoot: path.join(base, sessionId),
    latestTotalTokens: 0,
    getContextWindow: vi.fn().mockReturnValue(200000),
    messages,
    displayMessages: messages,
    destroy: vi.fn().mockResolvedValue(undefined),
    restoreSession: vi.fn(),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    bang: vi.fn(),
    abortMessage: vi.fn(),
    clearMessages: vi.fn(),
    truncateHistory: vi.fn(),
    removeQueuedMessage: vi.fn(),
    getPermissionMode: vi.fn().mockReturnValue("default"),
    setPermissionMode: vi.fn(),
    getMcpServers: vi.fn().mockReturnValue([]),
    connectMcpServer: vi.fn().mockResolvedValue(true),
    disconnectMcpServer: vi.fn().mockResolvedValue(true),
    getSlashCommands: vi.fn().mockReturnValue([]),
    getAvailableToolNames: vi.fn().mockReturnValue(["Bash"]),
    getTasks: vi.fn().mockResolvedValue([]),
    getBackgroundTasks: vi.fn().mockReturnValue([]),
    getThreadSummary: vi.fn().mockReturnValue({
      messageCount: 0,
      firstUserText: undefined,
      lastActiveAt: undefined,
    }),
    reloadConfiguration: vi.fn().mockResolvedValue(undefined),
    reloadPlugins: vi
      .fn()
      .mockResolvedValue({ plugins: [], failures: [] }),
    addSystemReminder: vi.fn(),
    applyHostMcpServers: vi.fn().mockResolvedValue(undefined),
    branchSession: vi
      .fn()
      .mockResolvedValue({ sessionId: "forked-1", title: "Fork" }),
    isLoading: false,
    hasPendingMessages: false,
    hasRunningBackgroundWork: false,
    isCompacting: false,
    isCommandRunning: false,
    queuedMessages: [],
    sessionFilePath: path.join(base, `${sessionId}.jsonl`),
    ...overrides,
  };
  return agent;
}

interface AgentFactory {
  agents: Map<string, MockAgent>;
  options: Map<string, AgentOptions>;
  enqueue(...agents: MockAgent[]): void;
}

function installAgentFactory(): AgentFactory {
  const queue: MockAgent[] = [];
  const agents = new Map<string, MockAgent>();
  const optionsBySession = new Map<string, AgentOptions>();
  vi.mocked(Agent.create).mockImplementation(async (options) => {
    const agent =
      queue.shift() ??
      createMockAgent(
        options.restoreSessionId ?? `auto-${agents.size + 1}`,
      );
    agents.set(agent.sessionId, agent);
    optionsBySession.set(agent.sessionId, options);
    return agent as unknown as Agent;
  });
  return {
    agents,
    options: optionsBySession,
    enqueue(...next) {
      queue.push(...next);
    },
  };
}

interface TestClient {
  ready: Promise<void>;
  messages: Record<string, unknown>[];
  request(
    method: string,
    params?: unknown,
    sessionId?: string,
  ): Promise<Record<string, unknown>>;
  notify(method: string, params: unknown): void;
  waitForMessage(
    predicate: (message: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown>>;
  close(): void;
}

function connectClient(socketPath: string): TestClient {
  const socket = net.connect(socketPath);
  const messages: Record<string, unknown>[] = [];
  let buffer = "";
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index === -1) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    }
  });
  const ready = new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("error", reject);
  });
  let nextId = 1;
  const client: TestClient = {
    ready,
    messages,
    async request(method, params, sessionId) {
      await ready;
      const id = nextId++;
      socket.write(
        JSON.stringify({
          id,
          method,
          ...(params !== undefined ? { params } : {}),
          ...(sessionId ? { sessionId } : {}),
        }) + "\n",
      );
      return client.waitForMessage(
        (message) =>
          message.id === id &&
          ("result" in message || "error" in message),
      );
    },
    notify(method, params) {
      socket.write(JSON.stringify({ method, params }) + "\n");
    },
    async waitForMessage(predicate) {
      let found: Record<string, unknown> | undefined;
      await vi.waitFor(() => {
        found = messages.find(predicate);
        expect(found).toBeDefined();
      });
      return found as Record<string, unknown>;
    },
    close() {
      socket.destroy();
    },
  };
  return client;
}

let server: DaemonServer;
let socketPath: string;
let workers: ReturnType<typeof createInProcessWorkers>;
let factory: AgentFactory;
const clients: TestClient[] = [];

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(loadUserConfigEnv).mockReturnValue({});
  vi.mocked(loadMergedLewisConfig).mockReturnValue({});
  vi.mocked(readSessionWorkdir).mockResolvedValue(undefined);
  vi.mocked(updateUserPreferenceSettings).mockResolvedValue({
    language: "zh-CN",
  });
  vi.mocked(readUserPreferenceView).mockReturnValue({
    values: { language: "zh-CN" },
    sources: defaultPreferenceSources,
  });
  factory = installAgentFactory();
  workers = createInProcessWorkers();
  socketPath = daemonTestSocketPath("workers");
  server = new DaemonServer({
    socketPath,
    createWorker: workers.factory,
    workerShutdownTimeoutMs: 500,
  });
  await server.start();
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await server.stop();
  if (!isWindowsPipeName(socketPath)) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // already gone
    }
  }
});

function track(client: TestClient): TestClient {
  clients.push(client);
  return client;
}

test("spawns workers lazily, one per active session, and routes session requests", async () => {
  factory.enqueue(createMockAgent("s1"), createMockAgent("s2"));

  expect(workers.workers).toHaveLength(0);
  const init1 = (await server.handleRequest("initialize", {
    workdir: path.resolve("/fake/s1"),
  })) as { sessionId: string };
  expect(init1.sessionId).toBe("s1");
  expect(workers.workers).toHaveLength(1);

  const init2 = (await server.handleRequest("initialize", {
    workdir: path.resolve("/fake/s2"),
  })) as { sessionId: string };
  expect(init2.sessionId).toBe("s2");
  expect(workers.workers).toHaveLength(2);
  expect(workers.workers[0].pid).not.toBe(workers.workers[1].pid);

  const agent1 = factory.agents.get("s1")!;
  const agent2 = factory.agents.get("s2")!;
  await server.handleRequest("sendMessage", { text: "hello s1" }, "s1");
  expect(agent1.sendMessage).toHaveBeenCalledTimes(1);
  expect(agent1.sendMessage.mock.calls[0]?.[0]).toBe("hello s1");
  expect(agent2.sendMessage).not.toHaveBeenCalled();

  // Re-attaching an already live session routes to its existing worker
  // (one worker per active session, no second agent on the same transcript).
  const reattach = (await server.handleRequest("initialize", {
    restoreSessionId: "s2",
    mcpServers: { helper: { command: "helper" } },
  })) as { sessionId: string };
  expect(reattach.sessionId).toBe("s2");
  expect(workers.workers).toHaveLength(2);
  expect(agent2.applyHostMcpServers).toHaveBeenCalledWith({
    helper: { command: "helper" },
  });
});

test("destroy retires only the session's worker after destroying its agent", async () => {
  factory.enqueue(createMockAgent("s1"), createMockAgent("s2"));
  await server.handleRequest("initialize", { workdir: path.resolve("/fake/s1") });
  await server.handleRequest("initialize", { workdir: path.resolve("/fake/s2") });

  const result = await server.handleRequest(
    "destroy",
    { removeWorktree: false },
    "s1",
  );
  expect(result).toEqual({
    worktreeRemoved: false,
    worktreeRemoval: "none",
  });
  expect(factory.agents.get("s1")!.destroy).toHaveBeenCalledTimes(1);
  expect(factory.agents.get("s2")!.destroy).not.toHaveBeenCalled();

  await vi.waitFor(() => {
    expect(workers.workers[0].exited).toBe(true);
  });
  expect(workers.workers[0].exitCode).toBe(0);
  expect(
    workers.workers[0].sentToWorker.some(
      (message) =>
        message.kind === "request" &&
        message.method === "internal:shutdown" &&
        (message.params as { waitForBackgroundWork?: boolean })
          ?.waitForBackgroundWork === true,
    ),
  ).toBe(true);
  // The other session's worker stayed alive and keeps serving.
  expect(workers.workers[1].exited).toBe(false);
  const listed = (await server.handleRequest(
    "listDaemonSessions",
    {},
  )) as { sessions: Array<{ sessionId: string }> };
  expect(listed.sessions.map((s) => s.sessionId)).toEqual(["s2"]);
  await expect(
    server.handleRequest("getSessionInfo", {}, "s1"),
  ).rejects.toThrow("Session not found: s1");
  await server.handleRequest("sendMessage", { text: "still here" }, "s2");
  expect(factory.agents.get("s2")!.sendMessage).toHaveBeenCalledTimes(1);

  await server.stop();
  expect(workers.workers[1].exited).toBe(true);
  expect(workers.workers[1].exitCode).toBe(0);
});

test("multi-client attach: permission ids are unique across workers and responses route by id", async () => {
  factory.enqueue(createMockAgent("s1"), createMockAgent("s2"));
  await server.handleRequest("initialize", { workdir: path.resolve("/fake/s1") });
  await server.handleRequest("initialize", { workdir: path.resolve("/fake/s2") });

  const clientA = track(connectClient(socketPath));
  const clientB = track(connectClient(socketPath));
  // Round-trip on each connection so both are registered with the server
  // before permission notifications fan out.
  await Promise.all([
    clientA.request("listDaemonSessions", {}),
    clientB.request("listDaemonSessions", {}),
  ]);

  const options1 = factory.options.get("s1")!;
  const options2 = factory.options.get("s2")!;
  let resolved1 = false;
  let resolved2 = false;
  const permission1 = options1.canUseTool!({
    toolName: "Bash",
    permissionMode: "default",
    toolInput: { command: "ls" },
  }) as Promise<PermissionDecision>;
  const permission2 = options2.canUseTool!({
    toolName: "AskUserQuestion",
    permissionMode: "default",
    toolInput: { question: "?" },
  }) as Promise<PermissionDecision>;
  permission1.then(() => {
    resolved1 = true;
  });
  permission2.then(() => {
    resolved2 = true;
  });

  // Both attached clients receive both requests (fan-out preserved), with
  // supervisor-global ids starting at perm_1.
  for (const client of [clientA, clientB]) {
    await vi.waitFor(() => {
      expect(
        client.messages.filter((m) => m.method === "permissionRequest"),
      ).toHaveLength(2);
    });
  }
  const requestsFor = (client: TestClient) =>
    client.messages.filter((m) => m.method === "permissionRequest");
  const s1Request = requestsFor(clientA).find(
    (m) => m.sessionId === "s1",
  ) as { params: { requestId: string } };
  const s2Request = requestsFor(clientA).find(
    (m) => m.sessionId === "s2",
  ) as { params: { requestId: string } };
  expect(s1Request.params.requestId).toBe("perm_1");
  expect(s2Request.params.requestId).toBe("perm_2");

  const pending = (await server.handleRequest(
    "listPendingPermissions",
    {},
  )) as {
    requests: Array<{ requestId: string; sessionId?: string }>;
  };
  expect(
    pending.requests.map((r) => [r.requestId, r.sessionId]).sort(),
  ).toEqual([
    ["perm_1", "s1"],
    ["perm_2", "s2"],
  ]);

  // Client B answers s2's request; both clients see permissionResolved, only
  // s2's promise resolves, and s1 stays pending.
  clientB.notify("permissionResponse", {
    requestId: "perm_2",
    decision: { behavior: "allow" },
  });
  await expect(permission2).resolves.toEqual({ behavior: "allow" });
  for (const client of [clientA, clientB]) {
    await client.waitForMessage(
      (m) =>
        m.method === "permissionResolved" &&
        (m.params as { requestId?: string }).requestId === "perm_2",
    );
  }
  await Promise.resolve();
  expect(resolved1).toBe(false);
  expect(resolved2).toBe(true);

  const stillPending = (await server.handleRequest(
    "listPendingPermissions",
    {},
  )) as { requests: Array<{ requestId: string; sessionId?: string }> };
  expect(stillPending.requests.map((r) => r.requestId)).toEqual(["perm_1"]);

  // The other client answers s1's request.
  clientA.notify("permissionResponse", {
    requestId: "perm_1",
    decision: { behavior: "deny", message: "no" },
  });
  await expect(permission1).resolves.toEqual({
    behavior: "deny",
    message: "no",
  });
  await clientB.waitForMessage(
    (m) =>
      m.method === "permissionResolved" &&
      (m.params as { requestId?: string }).requestId === "perm_1",
  );
  // Only one permissionResolved per request (worker echo is de-duplicated by
  // the supervisor's global mapping).
  expect(
    clientA.messages.filter(
      (m) =>
        m.method === "permissionResolved" &&
        (m.params as { requestId?: string }).requestId === "perm_2",
    ),
  ).toHaveLength(1);
  const noneLeft = (await server.handleRequest(
    "listPendingPermissions",
    {},
  )) as { requests: unknown[] };
  expect(noneLeft.requests).toEqual([]);
});

test("worker crash rejects in-flight requests, clears pending permissions, and isolates other sessions", async () => {
  factory.enqueue(createMockAgent("s1"), createMockAgent("s2"));
  await server.handleRequest("initialize", { workdir: path.resolve("/fake/s1") });
  await server.handleRequest("initialize", { workdir: path.resolve("/fake/s2") });
  const client = track(connectClient(socketPath));
  await client.request("listDaemonSessions", {});

  // Leave a pending permission and an in-flight request on s1.
  const options1 = factory.options.get("s1")!;
  const agent1 = factory.agents.get("s1")!;
  const agent2 = factory.agents.get("s2")!;
  void options1.canUseTool!({
    toolName: "Bash",
    permissionMode: "default",
    toolInput: { command: "ls" },
  });
  await client.waitForMessage(
    (m) => m.method === "permissionRequest" && m.sessionId === "s1",
  );
  let releaseHangingSend: (() => void) | undefined;
  agent1.sendMessage.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        releaseHangingSend = resolve;
      }),
  );
  const inFlight = client.request("sendMessage", { text: "hang" }, "s1");
  await vi.waitFor(() => {
    expect(agent1.sendMessage).toHaveBeenCalledTimes(1);
  });

  workers.crashSession("s1");

  const errorResponse = await inFlight;
  expect(errorResponse.error).toMatchObject({ code: -32603 });
  const crashMessage = (errorResponse.error as { message: string }).message;
  expect(crashMessage).toContain(
    "Session s1 is no longer available: session worker worker-1 exited unexpectedly",
  );
  expect(crashMessage).toContain("(code=1)");
  await client.waitForMessage(
    (m) =>
      m.method === "permissionResolved" &&
      (m.params as { requestId?: string }).requestId === "perm_1",
  );
  expect(workers.workers[0].exited).toBe(true);
  // No automatic restart: only the crashed worker is gone, the supervisor and
  // the other session's worker remain untouched.
  await Promise.resolve();
  expect(workers.workers).toHaveLength(2);
  expect(workers.workers[1].exited).toBe(false);

  const listed = (await server.handleRequest(
    "listDaemonSessions",
    {},
  )) as { sessions: Array<{ sessionId: string }> };
  expect(listed.sessions.map((s) => s.sessionId)).toEqual(["s2"]);
  const pending = (await server.handleRequest(
    "listPendingPermissions",
    {},
  )) as { requests: unknown[] };
  expect(pending.requests).toEqual([]);

  await server.handleRequest("sendMessage", { text: "still works" }, "s2");
  expect(agent2.sendMessage).toHaveBeenCalledTimes(1);
  await expect(
    server.handleRequest("getSessionInfo", {}, "s1"),
  ).rejects.toThrow("Session not found: s1");

  // A fresh session can still be created afterwards in a new worker.
  factory.enqueue(createMockAgent("s3"));
  const init3 = (await server.handleRequest("initialize", {
    workdir: path.resolve("/fake/s3"),
  })) as { sessionId: string };
  expect(init3.sessionId).toBe("s3");
  expect(workers.workers).toHaveLength(3);
  await server.handleRequest("sendMessage", { text: "fresh" }, "s3");
  releaseHangingSend?.();
});

test("config reload broadcasts to every active worker once", async () => {
  factory.enqueue(createMockAgent("s1"), createMockAgent("s2"));
  await server.handleRequest("initialize", { workdir: path.resolve("/fake/s1") });
  await server.handleRequest("initialize", { workdir: path.resolve("/fake/s2") });
  const agent1 = factory.agents.get("s1")!;
  const agent2 = factory.agents.get("s2")!;

  const saved = await server.handleRequest("updateUserSettings", {
    language: "zh-CN",
  });
  expect(saved).toEqual({
    language: "zh-CN",
    preferenceSources: defaultPreferenceSources,
  });
  expect(updateUserPreferenceSettings).toHaveBeenCalledWith({
    language: "zh-CN",
  });
  expect(agent1.reloadConfiguration).toHaveBeenCalledTimes(1);
  expect(agent2.reloadConfiguration).toHaveBeenCalledTimes(1);

  await server.handleRequest("updateUserSettings", {});
  await server.handleRequest("updateUserSettings", {
    language: undefined,
  });
  expect(agent1.reloadConfiguration).toHaveBeenCalledTimes(1);
  expect(agent2.reloadConfiguration).toHaveBeenCalledTimes(1);

  agent1.reloadPlugins.mockResolvedValue({
    plugins: [{ id: "p1" }],
    failures: [],
  });
  const reloaded = await server.handleRequest("reloadPlugins", {});
  expect(reloaded).toEqual({ plugins: [{ id: "p1" }], failures: [] });
  expect(agent1.reloadPlugins).toHaveBeenCalledTimes(1);
  expect(agent2.reloadPlugins).toHaveBeenCalledTimes(1);

  // The supervisor's runtime-dependency install settling re-resolves caches in
  // every live worker process (their memos never see the supervisor's).
  server.resetRuntimeDepsCaches();
  for (const worker of workers.workers) {
    await vi.waitFor(() => {
      const resetRequest = worker.sentToWorker.find(
        (message) =>
          message.kind === "request" &&
          message.method === "internal:resetRuntimeDeps",
      );
      expect(resetRequest).toBeDefined();
      expect(worker.sentToSupervisor).toContainEqual({
        kind: "response",
        id: resetRequest?.kind === "request" ? resetRequest.id : -1,
        result: null,
      });
    });
  }
});

test("branchSession detach hands the forked session to a new worker", async () => {
  factory.enqueue(
    createMockAgent("s1"),
    createMockAgent("forked-1"),
  );
  await server.handleRequest("initialize", { workdir: path.resolve("/fake/s1") });
  const parent = factory.agents.get("s1")!;
  parent.branchSession.mockResolvedValue({
    sessionId: "forked-1",
    title: "Fork",
  });

  const forked = await server.handleRequest(
    "branchSession",
    {
      upToMessageId: undefined,
      mode: "detach",
      workdir: path.resolve("/fake/fork"),
    },
    "s1",
  );
  expect(forked).toEqual({ sessionId: "forked-1", title: "Fork" });

  expect(workers.workers).toHaveLength(2);
  expect(workers.workers[1].spawnOptions.restoreSessionId).toBe("forked-1");
  const forkedAgent = factory.agents.get("forked-1")!;
  expect(forkedAgent.sessionId).toBe("forked-1");

  const listed = (await server.handleRequest(
    "listDaemonSessions",
    {},
  )) as { sessions: Array<{ sessionId: string }> };
  expect(listed.sessions.map((s) => s.sessionId).sort()).toEqual([
    "forked-1",
    "s1",
  ]);
});
