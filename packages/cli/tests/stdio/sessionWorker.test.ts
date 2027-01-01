/**
 * SessionWorkerHost unit tests: dispatch of supervisor requests/notifications,
 * internal worker methods, shutdown reply ordering, disconnect cleanup and the
 * bounded forced-exit timer. Uses a stub bridge and an in-memory channel so
 * the tests stay deterministic and process-free.
 */

import { test, expect, vi, afterEach } from "vitest";
import type { AgentBridge } from "../../src/stdio/agentBridge.js";
import {
  SessionWorkerHost,
  type WorkerChannel,
} from "../../src/stdio/sessionWorker.js";
import type {
  SupervisorToWorkerMessage,
  WorkerToSupervisorMessage,
} from "../../src/stdio/sessionWorkerProtocol.js";

interface FakeBridge {
  handleRequest: ReturnType<typeof vi.fn>;
  handleNotification: ReturnType<typeof vi.fn>;
  addSystemReminderToSession: ReturnType<typeof vi.fn>;
  reloadConfigurationForSessions: ReturnType<typeof vi.fn>;
  reloadPluginsForSessions: ReturnType<typeof vi.fn>;
  destroyAll: ReturnType<typeof vi.fn>;
  waitForPendingBackgroundWork: ReturnType<typeof vi.fn>;
}

function createFakeBridge(overrides: Partial<FakeBridge> = {}): FakeBridge {
  return {
    handleRequest: vi.fn(async (method: string, params: unknown, sessionId?: string) => ({
      method,
      params,
      sessionId,
    })),
    handleNotification: vi.fn(),
    addSystemReminderToSession: vi.fn(),
    reloadConfigurationForSessions: vi.fn(async () => {}),
    reloadPluginsForSessions: vi.fn(async () => ({
      plugins: [{ id: "p1" }],
      failures: [],
    })),
    destroyAll: vi.fn(async () => {}),
    waitForPendingBackgroundWork: vi.fn(async () => {}),
    ...overrides,
  };
}

interface TestChannel {
  channel: WorkerChannel;
  sent: WorkerToSupervisorMessage[];
  deliver(message: SupervisorToWorkerMessage): void;
  disconnect(): void;
  setSendResult(value: boolean): void;
}

function createTestChannel(): TestChannel {
  const sent: WorkerToSupervisorMessage[] = [];
  let messageListener:
    | ((message: SupervisorToWorkerMessage) => void)
    | undefined;
  let disconnectListener: (() => void) | undefined;
  let sendResult = true;
  const channel: WorkerChannel = {
    send(message, onSent) {
      if (!sendResult) return false;
      sent.push(message);
      onSent?.();
      return true;
    },
    onMessage(listener) {
      messageListener = listener;
    },
    onDisconnect(listener) {
      disconnectListener = listener;
    },
  };
  return {
    channel,
    sent,
    deliver(message) {
      messageListener?.(message);
    },
    disconnect() {
      disconnectListener?.();
    },
    setSendResult(value) {
      sendResult = value;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

test("dispatches requests, notifications, and internal methods", async () => {
  const bridge = createFakeBridge();
  const channel = createTestChannel();
  const exit = vi.fn();
  new SessionWorkerHost({
    channel: channel.channel,
    bridge: bridge as unknown as AgentBridge,
    exit,
  });

  channel.deliver({
    kind: "request",
    id: 1,
    method: "sendMessage",
    params: { text: "hi" },
    sessionId: "s1",
  });
  await vi.waitFor(() => {
    expect(channel.sent).toContainEqual({
      kind: "response",
      id: 1,
      result: { method: "sendMessage", params: { text: "hi" }, sessionId: "s1" },
    });
  });
  expect(bridge.handleRequest).toHaveBeenCalledWith(
    "sendMessage",
    { text: "hi" },
    "s1",
  );

  channel.deliver({
    kind: "notification",
    method: "permissionResponse",
    params: { requestId: "perm_1", decision: { behavior: "allow" } },
  });
  expect(bridge.handleNotification).toHaveBeenCalledWith(
    "permissionResponse",
    { requestId: "perm_1", decision: { behavior: "allow" } },
  );

  channel.deliver({
    kind: "request",
    id: 2,
    method: "internal:addSystemReminder",
    params: { sessionId: "s1", reminder: "remember" },
  });
  await vi.waitFor(() => {
    expect(channel.sent).toContainEqual({
      kind: "response",
      id: 2,
      result: null,
    });
  });
  expect(bridge.addSystemReminderToSession).toHaveBeenCalledWith(
    "s1",
    "remember",
  );

  channel.deliver({
    kind: "request",
    id: 3,
    method: "internal:reloadConfiguration",
  });
  await vi.waitFor(() => {
    expect(channel.sent).toContainEqual({
      kind: "response",
      id: 3,
      result: null,
    });
  });
  expect(bridge.reloadConfigurationForSessions).toHaveBeenCalledTimes(1);

  channel.deliver({
    kind: "request",
    id: 4,
    method: "internal:reloadPlugins",
  });
  await vi.waitFor(() => {
    expect(channel.sent).toContainEqual({
      kind: "response",
      id: 4,
      result: { plugins: [{ id: "p1" }], failures: [] },
    });
  });
  expect(bridge.reloadPluginsForSessions).toHaveBeenCalledTimes(1);

  channel.deliver({
    kind: "request",
    id: 5,
    method: "internal:resetRuntimeDeps",
  });
  await vi.waitFor(() => {
    expect(channel.sent).toContainEqual({
      kind: "response",
      id: 5,
      result: null,
    });
  });

  // Errors keep their wire code.
  const codeError = Object.assign(new Error("bad request"), { code: -32001 });
  bridge.handleRequest.mockRejectedValueOnce(codeError);
  channel.deliver({ kind: "request", id: 6, method: "getSessionInfo" });
  await vi.waitFor(() => {
    expect(channel.sent).toContainEqual({
      kind: "response",
      id: 6,
      error: { code: -32001, message: "bad request" },
    });
  });

  expect(exit).not.toHaveBeenCalled();
});

test("internal:shutdown waits for background work, replies, then exits 0", async () => {
  const bridge = createFakeBridge();
  const channel = createTestChannel();
  const exit = vi.fn();
  new SessionWorkerHost({
    channel: channel.channel,
    bridge: bridge as unknown as AgentBridge,
    exit,
  });

  channel.deliver({
    kind: "request",
    id: 9,
    method: "internal:shutdown",
    params: { waitForBackgroundWork: true },
  });
  await vi.waitFor(() => {
    expect(exit).toHaveBeenCalledWith(0);
  });
  expect(bridge.destroyAll).toHaveBeenCalledTimes(1);
  expect(bridge.waitForPendingBackgroundWork).toHaveBeenCalledTimes(1);
  expect(channel.sent).toContainEqual({
    kind: "response",
    id: 9,
    result: null,
  });
  const responseIndex = channel.sent.findIndex(
    (message) => message.kind === "response" && message.id === 9,
  );
  expect(responseIndex).toBeGreaterThanOrEqual(0);
  expect(exit).toHaveBeenCalledTimes(1);
});

test("internal:shutdown without waitForBackgroundWork does not await destroy background work", async () => {
  const bridge = createFakeBridge();
  const channel = createTestChannel();
  const exit = vi.fn();
  new SessionWorkerHost({
    channel: channel.channel,
    bridge: bridge as unknown as AgentBridge,
    exit,
  });
  channel.deliver({ kind: "request", id: 1, method: "internal:shutdown" });
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  expect(bridge.destroyAll).toHaveBeenCalledTimes(1);
  expect(bridge.waitForPendingBackgroundWork).not.toHaveBeenCalled();
});

test("disconnect runs cleanup and exits 0", async () => {
  const bridge = createFakeBridge();
  const channel = createTestChannel();
  const exit = vi.fn();
  new SessionWorkerHost({
    channel: channel.channel,
    bridge: bridge as unknown as AgentBridge,
    exit,
  });
  channel.disconnect();
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  expect(bridge.destroyAll).toHaveBeenCalledTimes(1);
  expect(bridge.waitForPendingBackgroundWork).not.toHaveBeenCalled();
});

test("disconnect cleanup is bounded by disconnectShutdownTimeoutMs", async () => {
  vi.useFakeTimers();
  const bridge = createFakeBridge({
    destroyAll: vi.fn(() => new Promise<void>(() => {})),
  });
  const channel = createTestChannel();
  const exit = vi.fn();
  new SessionWorkerHost({
    channel: channel.channel,
    bridge: bridge as unknown as AgentBridge,
    exit,
    disconnectShutdownTimeoutMs: 50,
  });
  channel.disconnect();
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(49);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(exit).toHaveBeenCalledWith(1);
  expect(exit).toHaveBeenCalledTimes(1);
});

test("disconnect with a closed channel still exits 0", async () => {
  const bridge = createFakeBridge();
  const channel = createTestChannel();
  const exit = vi.fn();
  new SessionWorkerHost({
    channel: channel.channel,
    bridge: bridge as unknown as AgentBridge,
    exit,
  });
  channel.setSendResult(false);
  channel.deliver({ kind: "request", id: 1, method: "internal:shutdown" });
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
});

test("handleSignal runs best-effort destroyAll and exits 0", async () => {
  const bridge = createFakeBridge();
  const channel = createTestChannel();
  const exit = vi.fn();
  const host = new SessionWorkerHost({
    channel: channel.channel,
    bridge: bridge as unknown as AgentBridge,
    exit,
  });
  host.handleSignal("SIGTERM");
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  expect(bridge.destroyAll).toHaveBeenCalledTimes(1);
  expect(bridge.waitForPendingBackgroundWork).not.toHaveBeenCalled();
  expect(exit).toHaveBeenCalledTimes(1);
});

test("handleSignal cleanup is bounded by signalShutdownTimeoutMs", async () => {
  vi.useFakeTimers();
  const bridge = createFakeBridge({
    destroyAll: vi.fn(() => new Promise<void>(() => {})),
  });
  const channel = createTestChannel();
  const exit = vi.fn();
  const host = new SessionWorkerHost({
    channel: channel.channel,
    bridge: bridge as unknown as AgentBridge,
    exit,
    signalShutdownTimeoutMs: 50,
  });
  host.handleSignal("SIGINT");
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(49);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(exit).toHaveBeenCalledWith(1);
  expect(exit).toHaveBeenCalledTimes(1);
});

test("repeated signals share one cleanup and one exit", async () => {
  const bridge = createFakeBridge();
  const channel = createTestChannel();
  const exit = vi.fn();
  const host = new SessionWorkerHost({
    channel: channel.channel,
    bridge: bridge as unknown as AgentBridge,
    exit,
  });
  host.handleSignal("SIGTERM");
  host.handleSignal("SIGINT");
  host.handleSignal("SIGHUP");
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  expect(bridge.destroyAll).toHaveBeenCalledTimes(1);
  expect(exit).toHaveBeenCalledTimes(1);
});
