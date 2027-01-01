import { test, expect, vi, beforeEach, afterEach } from "vitest";
import { createInterface } from "readline";
import { PassThrough } from "stream";
import * as net from "net";
import * as fs from "fs";
import { Agent, loadUserConfigEnv } from "@core/index.js";

// Addresses come from daemonTestSocketPath: a file socket on POSIX, a named pipe
// on Windows (a non-pipe path cannot be bound there at all). The daemon supports
// both shapes, so these tests run on either platform.
import { daemonTestSocketPath } from "../helpers/daemonSocket.js";
import { createInProcessWorkers } from "../helpers/inProcessWorkers.js";

// Mock the Agent SDK
vi.mock("@core/index.js");

// Keep the test process alive if a daemon shutdown path ever calls process.exit(0).
const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
  return undefined as never;
});

import { DaemonServer } from "../../src/stdio/daemonServer.js";
import { isWindowsPipeName } from "../../src/daemon/socketPath.js";
import type { Message } from "@core/index.js";

function createMockAgent(overrides: Record<string, unknown> = {}) {
  const messages: Message[] = [];
  const agent = {
    sessionId: "test-session-id",
    currentWorkdir: "/test/workdir",
    latestTotalTokens: 0,
    getContextWindow: vi.fn().mockReturnValue(200000),
    messages,
    displayMessages: messages,
    destroy: vi.fn().mockResolvedValue(undefined),
    restoreSession: vi.fn(),
    sendMessage: vi.fn(),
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
    isLoading: false,
    hasPendingMessages: false,
    hasRunningBackgroundWork: false,
    // The session-state family `getSessionInfo` reads (scenario 26).
    getTasks: vi.fn().mockResolvedValue([]),
    isCompacting: false,
    isCommandRunning: false,
    queuedMessages: [],
    getBackgroundTasks: vi.fn().mockReturnValue([]),
    ...overrides,
  };
  // displayMessages (full UI stream) tracks messages unless overridden.
  if (!("displayMessages" in overrides)) {
    agent.displayMessages = agent.messages;
  }
  return agent as unknown as Agent;
}

/** Connect a JSON-RPC client socket to the daemon; resolves once a response arrives. */
function connectClient(socketPath: string) {
  const socket = net.connect(socketPath);
  const input = new PassThrough();
  socket.pipe(input);
  const rl = createInterface({ input });
  const lines: string[] = [];
  rl.on("line", (line: string) => {
    if (line.trim()) lines.push(line);
  });

  const ready = new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });

  return {
    socket,
    lines,
    async send(obj: unknown): Promise<unknown[]> {
      await ready;
      const before = lines.length;
      socket.write(JSON.stringify(obj) + "\n");
      await vi.waitFor(() => {
        expect(lines.length).toBeGreaterThan(before);
      });
      return lines.slice(before).map((l) => JSON.parse(l));
    },
    close(): void {
      socket.destroy();
    },
  };
}

let server: DaemonServer;
let socketPath: string;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(loadUserConfigEnv).mockReturnValue({});
  vi.mocked(Agent.create).mockResolvedValue(createMockAgent());
  socketPath = daemonTestSocketPath("server");
  server = new DaemonServer({
    socketPath,
    createWorker: createInProcessWorkers().factory,
  });
  await server.start();
});

afterEach(async () => {
  await server.stop();
  // A pipe name disappears with its listener; only a file socket leaves a path.
  if (!isWindowsPipeName(socketPath)) {
    try {
      fs.unlinkSync(socketPath);
    } catch {
      // already gone
    }
  }
});

test("initialize request over the socket returns the session response", async () => {
  const client = connectClient(socketPath);
  const msgs = await client.send({
    id: 1,
    method: "initialize",
    params: { workdir: "/test" },
  });

  expect(msgs[0]).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: {
      sessionId: "test-session-id",
      currentWorkdir: "/test/workdir",
      // Session root travels separately from the (possibly drifted) live cwd.
      sessionCwd: "/test",
      permissionMode: "default",
      latestTotalTokens: 0,
    },
  });
  client.close();
});

test("multiple connections share the same AgentBridge (in-memory sessions)", async () => {
  const a = connectClient(socketPath);
  const b = connectClient(socketPath);

  const initMsgs = await a.send({ id: 1, method: "initialize", params: {} });
  const initResp = initMsgs[0] as { result: { sessionId: string } };
  const sessionId = initResp.result.sessionId;

  // Second connection reaches the same in-memory bridge: getSessionInfo
  // resolves for a session created on the first connection.
  const msgs = await b.send({
    id: 2,
    method: "getSessionInfo",
    params: {},
    sessionId,
  });
  const result = msgs[0] as {
    id: number;
    result: {
      sessionId: string;
      tasks: unknown[];
      isCompacting: boolean;
      isCommandRunning: boolean;
      queuedMessages: unknown[];
    };
  };
  expect(result.id).toBe(2);
  expect(result.result.sessionId).toBe(sessionId);
  // The session-state family a client re-reads when it attaches rides the same
  // reply; a fresh session answers the neutral values through the real bridge —
  // `getTasks` included,
  // reading the session's (empty) task directory.
  expect(result.result.tasks).toEqual([]);
  expect(result.result.isCompacting).toBe(false);
  expect(result.result.isCommandRunning).toBe(false);
  expect(result.result.queuedMessages).toEqual([]);

  a.close();
  b.close();
});

test("daemon survives a client disconnect (detach keeps sessions alive)", async () => {
  const a = connectClient(socketPath);
  const initMsgs = await a.send({ id: 1, method: "initialize", params: {} });
  const initResp = initMsgs[0] as { result: { sessionId: string } };
  const sessionId = initResp.result.sessionId;
  a.close();
  // Give the close event a tick to propagate.
  await new Promise((resolve) => setTimeout(resolve, 20));

  const b = connectClient(socketPath);
  const msgs = await b.send({
    id: 2,
    method: "getSessionInfo",
    params: {},
    sessionId,
  });
  const result = msgs[0] as { id: number; result: { sessionId: string } };
  expect(result.result.sessionId).toBe(sessionId);
  b.close();
});

test("pending permission survives disconnect; new connection lists and resolves it", async () => {
  const a = connectClient(socketPath);
  const initMsgs = await a.send({ id: 1, method: "initialize", params: {} });
  const initResp = initMsgs[0] as { result: { sessionId: string } };
  const sessionId = initResp.result.sessionId;

  // Trigger canUseTool (approval stays pending in the daemon process).
  const options = vi.mocked(Agent.create).mock.calls[0][0];
  const permissionPromise = options.canUseTool!({
    toolName: "Bash",
    permissionMode: "default",
    toolInput: { command: "ls" },
  });
  await vi.waitFor(async () => {
    const listed = (await server.handleRequest(
      "listPendingPermissions",
      {},
    )) as { requests: unknown[] };
    expect(listed.requests).toHaveLength(1);
  });

  // The client quits; daemon and the pending approval survive.
  a.close();
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Re-attached client pulls the snapshot and answers the approval.
  const b = connectClient(socketPath);
  const listMsgs = await b.send({
    id: 2,
    method: "listPendingPermissions",
    params: {},
  });
  const listResp = listMsgs[0] as {
    result: {
      requests: Array<{
        requestId: string;
        sessionId: string;
        context: { toolName: string };
      }>;
    };
  };
  expect(listResp.result.requests).toHaveLength(1);
  const req = listResp.result.requests[0];
  expect(req.sessionId).toBe(sessionId);
  expect(req.context.toolName).toBe("Bash");

  // Notification (no id) — the daemon sends no response, so write it raw
  // instead of going through send() (whose waitFor would time out).
  b.socket.write(
    JSON.stringify({
      method: "permissionResponse",
      params: { requestId: req.requestId, decision: { behavior: "allow" } },
    }) + "\n",
  );
  await expect(permissionPromise).resolves.toEqual({ behavior: "allow" });
  b.close();
});

test("stop() closes the listener; new connections are refused", async () => {
  const localPath = daemonTestSocketPath("stop-local");
  const localServer = new DaemonServer({
    socketPath: localPath,
    createWorker: createInProcessWorkers().factory,
  });
  await localServer.start();
  await localServer.stop();

  const socket = net.connect(localPath);
  await expect(
    new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    }),
  ).rejects.toBeDefined();
  socket.destroy();
});

// A named pipe has no directory entry to go stale, so the stale-file cleanup
// only exists for file sockets.
test.skipIf(process.platform === "win32")(
  "start() unlinks a non-socket stale file at the socket path",
  async () => {
    const stalePath = daemonTestSocketPath("non-socket");
    fs.writeFileSync(stalePath, "not a socket");
    const s = new DaemonServer({
      socketPath: stalePath,
      createWorker: createInProcessWorkers().factory,
    });
    await s.start();
    const client = connectClient(stalePath);
    const msgs = await client.send({ id: 1, method: "initialize", params: {} });
    expect(msgs[0]).toMatchObject({ id: 1 });
    client.close();
    await s.stop();
    try {
      fs.unlinkSync(stalePath);
    } catch {
      // already gone
    }
  },
);

test("start() rejects when a live daemon already holds the socket", async () => {
  const second = new DaemonServer({
    socketPath,
    createWorker: createInProcessWorkers().factory,
  });
  await expect(second.start()).rejects.toThrow(
    `Another lewis daemon is already listening on ${socketPath}`,
  );
});

test("streaming notifications reach the socket directly and in order", async () => {
  const client = connectClient(socketPath);
  const initMsgs = await client.send({ id: 1, method: "initialize", params: {} });
  const initResp = initMsgs[0] as { result: { sessionId: string } };
  const sessionId = initResp.result.sessionId;
  const callbacks = vi.mocked(Agent.create).mock.calls[0][0].callbacks!;

  const before = client.lines.length;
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
  await vi.waitFor(() => expect(client.lines.length).toBe(before + 2));
  expect(JSON.parse(client.lines[before])).toEqual({
    method: "assistantContentUpdated",
    params: { messageId: "m1", chunk: "Hel", stage: "streaming" },
    sessionId,
  });
  expect(JSON.parse(client.lines[before + 1])).toEqual({
    method: "assistantContentUpdated",
    params: { messageId: "m1", chunk: "lo", stage: "streaming" },
    sessionId,
  });

  const beforeEnd = client.lines.length;
  callbacks.onAssistantContentUpdated!({
    messageId: "m1",
    chunk: "",
    stage: "end",
  });
  await vi.waitFor(() => expect(client.lines.length).toBe(beforeEnd + 1));
  expect(JSON.parse(client.lines[beforeEnd])).toEqual({
    method: "assistantContentUpdated",
    params: { messageId: "m1", chunk: "", stage: "end" },
    sessionId,
  });
  client.close();
});

// ── Resident daemon ─────────────

test("daemon with no sessions and no clients stays alive (no idle auto-exit)", async () => {
  const localPath = daemonTestSocketPath("resident-empty");
  const s = new DaemonServer({
    socketPath: localPath,
    createWorker: createInProcessWorkers().factory,
  });
  await s.start();
  // A zero-session daemon used to auto-exit after the 60s grace period; it
  // must now stay up until explicitly stopped or killed.
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(exitSpy).not.toHaveBeenCalled();
  // The socket still accepts clients — the same process keeps serving.
  const client = connectClient(localPath);
  await client.send({ id: 1, method: "initialize", params: {} });
  client.close();
  await s.stop();
});

test("daemon stays resident after clients detach and the session settles", async () => {
  const localPath = daemonTestSocketPath("resident-idle");
  const s = new DaemonServer({
    socketPath: localPath,
    createWorker: createInProcessWorkers().factory,
  });
  await s.start();
  const a = connectClient(localPath);
  const initMsgs = await a.send({ id: 1, method: "initialize", params: {} });
  const initResp = initMsgs[0] as { result: { sessionId: string } };
  const sessionId = initResp.result.sessionId;
  a.close();
  // Fully idle (session settled) with no clients used to arm the 60s idle
  // exit; the daemon must keep running and keep the session in memory.
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(exitSpy).not.toHaveBeenCalled();
  const b = connectClient(localPath);
  const msgs = await b.send({
    id: 2,
    method: "getSessionInfo",
    params: {},
    sessionId,
  });
  const result = msgs[0] as { id: number; result: { sessionId: string } };
  expect(result.result.sessionId).toBe(sessionId);
  b.close();
  await s.stop();
});

// ── Daemon identity ─────

test("getDaemonInfo reports the daemon's version, bundle hash and pid", async () => {
  const localPath = daemonTestSocketPath("info");
  const info = { version: "9.9.9", buildId: "bundle-sha", pid: 4321 };
  const s = new DaemonServer({
    socketPath: localPath,
    daemonInfo: info,
    createWorker: createInProcessWorkers().factory,
  });
  await s.start();
  const client = connectClient(localPath);
  const msgs = await client.send({ id: 1, method: "getDaemonInfo" });
  expect(msgs[0]).toEqual({ jsonrpc: "2.0", id: 1, result: info });
  client.close();
  await s.stop();
});

test("getDaemonInfo defaults to this CLI's version and process id", async () => {
  const client = connectClient(socketPath);
  const msgs = await client.send({ id: 1, method: "getDaemonInfo" });
  const reply = msgs[0] as {
    id: number;
    result: { version?: unknown; buildId?: unknown; pid?: unknown };
  };
  expect(reply.id).toBe(1);
  expect(typeof reply.result.version).toBe("string");
  expect((reply.result.version as string).length).toBeGreaterThan(0);
  expect(reply.result.pid).toBe(process.pid);
  client.close();
});

// ── Graceful shutdown RPC ─────

test("shutdown RPC destroys sessions, removes the socket and exits", async () => {
  const localPath = daemonTestSocketPath("shutdown");
  const agent = createMockAgent();
  vi.mocked(Agent.create).mockResolvedValue(agent);
  const s = new DaemonServer({
    socketPath: localPath,
    createWorker: createInProcessWorkers().factory,
  });
  await s.start();
  const client = connectClient(localPath);
  await client.send({ id: 1, method: "initialize", params: {} });

  // Ask the daemon to shut down gracefully: the JSON-RPC reply must arrive
  // before the socket teardown/process exit.
  client.socket.write(JSON.stringify({ id: 2, method: "shutdown" }) + "\n");
  await vi.waitFor(() => {
    expect(client.lines.map((line) => JSON.parse(line))).toContainEqual({
      jsonrpc: "2.0",
      id: 2,
      result: null,
    });
  });
  await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
  // Every hosted session was destroyed first (transcript flush on destroy).
  expect(agent.destroy).toHaveBeenCalled();
  // The listener is closed and the socket file removed — nothing accepts now.
  // (A pipe name is not a path; closing the listener is the whole teardown.)
  if (!isWindowsPipeName(localPath)) {
    expect(fs.existsSync(localPath)).toBe(false);
  }
  await expect(
    new Promise<void>((resolve, reject) => {
      const socket = net.connect(localPath);
      socket.once("connect", resolve);
      socket.once("error", reject);
    }),
  ).rejects.toBeDefined();
});

test("shutdown drains workers once, rejects new requests while draining, then replies before exiting", async () => {
  const localPath = daemonTestSocketPath("shutdown-drain");
  const agent = createMockAgent();
  let releaseDestroy!: () => void;
  agent.destroy = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        releaseDestroy = resolve;
      }),
  );
  vi.mocked(Agent.create).mockResolvedValue(agent);
  const s = new DaemonServer({
    socketPath: localPath,
    createWorker: createInProcessWorkers().factory,
  });
  await s.start();
  const client = connectClient(localPath);
  await client.send({ id: 1, method: "initialize", params: {} });

  client.socket.write(JSON.stringify({ id: 2, method: "shutdown" }) + "\n");
  await vi.waitFor(() => expect(agent.destroy).toHaveBeenCalledTimes(1));
  await new Promise<void>((resolve) => setImmediate(resolve));
  // No reply while the worker is still draining.
  expect(
    client.lines
      .map((line) => JSON.parse(line) as { id?: number })
      .some((message) => message.id === 2),
  ).toBe(false);

  const rejected = await client.send({ id: 3, method: "getDaemonInfo" });
  expect(rejected[0]).toMatchObject({
    jsonrpc: "2.0",
    id: 3,
    error: { code: -32603, message: "Daemon is shutting down" },
  });

  // A concurrent shutdown request must share the same retirement, not destroy twice.
  client.socket.write(JSON.stringify({ id: 4, method: "shutdown" }) + "\n");
  releaseDestroy();
  await vi.waitFor(() => {
    expect(client.lines.map((line) => JSON.parse(line))).toContainEqual({
      jsonrpc: "2.0",
      id: 2,
      result: null,
    });
  });
  await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
  expect(agent.destroy).toHaveBeenCalledTimes(1);
  client.close();
});
