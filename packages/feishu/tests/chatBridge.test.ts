import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DaemonClientError } from "@lewis617/lewis/host";

import { ChatBridge, type ChatBridgeOptions } from "../src/bridge/chatBridge.js";
import { SessionStore } from "../src/bridge/sessions.js";
import { FakeDaemon, delay, waitForSends } from "./fakeDaemon.js";

const tempDirs: string[] = [];
const bridges: ChatBridge[] = [];

interface SetupOverrides {
  turnTimeoutMs?: number;
  livenessProbeIntervalMs?: number;
  livenessProbeTimeoutMs?: number;
  livenessProbeMaxFailures?: number;
  mcpServersForChat?: ChatBridgeOptions["mcpServersForChat"];
  disallowedTools?: ChatBridgeOptions["disallowedTools"];
  send?: (chatId: string, text: string) => Promise<void>;
  /** Turn on the process-card channel adapter. */
  cards?: boolean;
  cardUpdateIntervalMs?: number;
  sendCard?: ChatBridgeOptions["sendCard"];
  updateCard?: ChatBridgeOptions["updateCard"];
}

interface CardCall {
  kind: "send" | "patch";
  messageId: string;
  text: string;
}

/** The one markdown line a process card carries. */
function cardText(card: Record<string, unknown>): string {
  const body = card.body as
    | { elements?: Array<{ content?: string }> }
    | undefined;
  return (body?.elements ?? []).map((element) => element?.content ?? "").join("\n");
}

function setup(overrides: SetupOverrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-feishu-bridge-"));
  tempDirs.push(dir);
  const sessionsPath = path.join(dir, "feishu-sessions.json");
  const sessions = new SessionStore(sessionsPath);
  const daemon = new FakeDaemon();
  const sent = new Map<string, string[]>();
  const messagesOf = (chatId = "chat-1"): string[] => {
    let list = sent.get(chatId);
    if (!list) {
      list = [];
      sent.set(chatId, list);
    }
    return list;
  };
  const send =
    overrides.send ??
    (async (chatId: string, text: string): Promise<void> => {
      messagesOf(chatId).push(text);
    });
  const cardCalls: CardCall[] = [];
  let cardSeq = 0;
  const sendCard =
    overrides.sendCard ??
    (async (_chatId: string, card: Record<string, unknown>) => {
      cardSeq += 1;
      const messageId = `om_card_${cardSeq}`;
      cardCalls.push({ kind: "send", messageId, text: cardText(card) });
      return messageId;
    });
  const updateCard =
    overrides.updateCard ??
    (async (messageId: string, card: Record<string, unknown>) => {
      cardCalls.push({ kind: "patch", messageId, text: cardText(card) });
    });
  const options: ChatBridgeOptions = {
    daemon,
    sessions,
    send,
    workdir: "/tmp/work",
    ...(overrides.cards
      ? {
          sendCard,
          updateCard,
          cardUpdateIntervalMs: overrides.cardUpdateIntervalMs ?? 5,
        }
      : {}),
    ...(overrides.turnTimeoutMs !== undefined
      ? { turnTimeoutMs: overrides.turnTimeoutMs }
      : {}),
    ...(overrides.livenessProbeIntervalMs !== undefined
      ? { livenessProbeIntervalMs: overrides.livenessProbeIntervalMs }
      : {}),
    ...(overrides.livenessProbeTimeoutMs !== undefined
      ? { livenessProbeTimeoutMs: overrides.livenessProbeTimeoutMs }
      : {}),
    ...(overrides.livenessProbeMaxFailures !== undefined
      ? { livenessProbeMaxFailures: overrides.livenessProbeMaxFailures }
      : {}),
    ...(overrides.mcpServersForChat !== undefined
      ? { mcpServersForChat: overrides.mcpServersForChat }
      : {}),
    ...(overrides.disallowedTools !== undefined
      ? { disallowedTools: overrides.disallowedTools }
      : {}),
  };
  const bridge = new ChatBridge(options);
  bridges.push(bridge);
  return {
    dir,
    sessionsPath,
    sessions,
    daemon,
    sent,
    cardCalls,
    bridge,
    messagesOf,
  };
}

function noGetMessages(daemon: FakeDaemon): void {
  expect(daemon.requests.filter((r) => r.method === "getMessages")).toHaveLength(
    0,
  );
}

afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.stop();
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ChatBridge", () => {
  it("creates a session and streams text/tool output from notifications without polling", async () => {
    const { bridge, daemon, sessions, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    expect(daemon.sessions.has("sess-1")).toBe(true);
    expect(sessions.get("chat-1")?.sessionId).toBe("sess-1");

    const initRequest = daemon.requests.find((r) => r.method === "initialize");
    expect(initRequest?.params).toEqual({
      workdir: "/tmp/work",
      permissionMode: "bypassPermissions",
      entrypoint: "cli",
      disallowedTools: [
        "AskUserQuestion",
        "EnterPlanMode",
        "ExitPlanMode",
        "SendUserFile",
      ],
    });
    const sendRequest = daemon.requests.find((r) => r.method === "sendMessage");
    expect(sendRequest?.params).toEqual({ text: "hello" });
    expect(sendRequest?.sessionId).toBe("sess-1");

    // Text accumulates in the buffer; nothing is posted until a tool flushes it.
    daemon.streamText("sess-1", "Let me check.");
    await delay(20);
    expect(messagesOf()).toEqual([]);

    // A streaming tool without authoritative parameters does not flush yet.
    daemon.updateTool("sess-1", {
      id: "tool-1",
      name: "Bash",
      parameters: "",
      stage: "start",
    });
    daemon.updateTool("sess-1", {
      id: "tool-1",
      name: "Bash",
      parametersChunk: '{"desc',
      stage: "streaming",
    });
    await delay(20);
    expect(messagesOf()).toEqual([]);

    // Authoritative parameters -> flush buffered text + tool line immediately.
    daemon.updateTool("sess-1", {
      id: "tool-1",
      name: "Bash",
      parameters: JSON.stringify({ command: "ls", description: "  list   files " }),
      stage: "running",
    });
    await waitForSends(messagesOf(), 1);
    expect(messagesOf()[0]).toBe("Let me check.\n\n**Bash** list files");

    daemon.streamText("sess-1", "Done.");
    daemon.endAssistantText("sess-1");
    await delay(20);
    expect(messagesOf()).toHaveLength(1);

    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 2);
    expect(messagesOf()).toEqual(["Let me check.\n\n**Bash** list files", "Done."]);
    expect(messagesOf().filter((m) => m.includes("**Bash**"))).toHaveLength(1);
    noGetMessages(daemon);
  });

  it("restores the session id from the legacy mapping file", async () => {
    const { bridge, daemon, sessions, sessionsPath } = setup();
    fs.writeFileSync(
      sessionsPath,
      JSON.stringify({
        "chat-1": {
          sessionId: "74cdc12e-84fe-48c3-86bc-94ec1460bde3",
          updatedAt: "2026-12-19T12:40:19.592Z",
        },
      }),
    );
    daemon.sessions.set("74cdc12e-84fe-48c3-86bc-94ec1460bde3", {
      messages: [],
      loading: false,
    });

    bridge.handleIncomingText("chat-1", "continue");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    expect(daemon.sends[0].sessionId).toBe("74cdc12e-84fe-48c3-86bc-94ec1460bde3");
    const initRequest = daemon.requests.find((r) => r.method === "initialize");
    expect(initRequest?.params).toMatchObject({
      restoreSessionId: "74cdc12e-84fe-48c3-86bc-94ec1460bde3",
    });
    expect(daemon.requests.some((r) => r.method === "restoreSession")).toBe(true);
    expect(daemon.sessions.size).toBe(1);
    expect(sessions.get("chat-1")?.sessionId).toBe(
      "74cdc12e-84fe-48c3-86bc-94ec1460bde3",
    );
  });

  it("falls back to a fresh session when the stored session cannot be restored", async () => {
    const { bridge, daemon, sessions, sessionsPath } = setup();
    fs.writeFileSync(
      sessionsPath,
      JSON.stringify({
        "chat-1": { sessionId: "gone-session", updatedAt: "2026-12-19T12:40:19.592Z" },
      }),
    );

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    const initRequests = daemon.requests.filter((r) => r.method === "initialize");
    expect(initRequests).toHaveLength(2);
    expect(initRequests[0]?.params).toMatchObject({ restoreSessionId: "gone-session" });
    expect(initRequests[1]?.params).not.toHaveProperty("restoreSessionId");
    expect(daemon.sends[0].sessionId).toBe("sess-1");
    expect(sessions.get("chat-1")?.sessionId).toBe("sess-1");
  });

  it("queues behind a restored session that is still loading — no force", async () => {
    const { bridge, daemon, sessionsPath } = setup();
    fs.writeFileSync(
      sessionsPath,
      JSON.stringify({
        "chat-1": { sessionId: "busy-session", updatedAt: "2026-12-19T12:40:19.592Z" },
      }),
    );
    daemon.sessions.set("busy-session", { messages: [], loading: true });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() =>
      expect(
        daemon.requests.filter((r) => r.method === "sendMessage"),
      ).toHaveLength(1),
    );
    const sendRequest = daemon.requests.find((r) => r.method === "sendMessage");
    expect(sendRequest?.params).toEqual({ text: "hello" });
    expect(sendRequest?.sessionId).toBe("busy-session");
    // The running turn is left alone: the message sits in the daemon queue and
    // no turn of its own is opened for it yet.
    expect(daemon.sends).toHaveLength(0);
    expect(daemon.requests.some((r) => r.method === "abortMessage")).toBe(false);
  });

  it("queues a mid-turn message instead of interrupting the running turn", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "first");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.streamText("sess-1", "partial answer");
    await delay(20);

    bridge.handleIncomingText("chat-1", "second");
    await vi.waitFor(() =>
      expect(
        daemon.requests.filter((r) => r.method === "sendMessage"),
      ).toHaveLength(2),
    );
    const sendRequests = daemon.requests.filter(
      (r) => r.method === "sendMessage",
    );
    expect(sendRequests[0]?.params).toEqual({ text: "first" });
    expect(sendRequests[1]?.params).toEqual({ text: "second" });
    // Nothing is interrupted: the running turn keeps its output.
    expect(daemon.requests.some((r) => r.method === "abortMessage")).toBe(false);

    daemon.streamText("sess-1", " finished");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["partial answer finished"]);

    // The queued message opens the next turn and renders its own answer.
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));
    expect(daemon.sends[1]?.text).toBe("second");
    daemon.streamText("sess-1", "answer two");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 2);
    expect(messagesOf()).toEqual(["partial answer finished", "answer two"]);
  });

  it("discards a half-streamed message and renders only the fallback answer", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "run");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    const oldAssistantId = daemon.sends[0].assistantMessageId;

    daemon.streamText("sess-1", "half-streamed ");
    daemon.updateTool("sess-1", {
      id: "discarded-tool",
      name: "Bash",
      parameters: "",
      stage: "start",
    });
    await delay(20);
    expect(messagesOf()).toEqual([]);

    daemon.discardAssistantMessage("sess-1", oldAssistantId);
    // A late delta for the discarded message is ignored.
    daemon.emit(
      "assistantContentUpdated",
      { messageId: oldAssistantId, chunk: "stale", stage: "streaming" },
      "sess-1",
    );
    daemon.announceAssistantMessage("sess-1", []);
    daemon.streamText("sess-1", "final answer");
    daemon.completeTurn("sess-1");

    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["final answer"]);
    noGetMessages(daemon);
  });

  it("forwards every notice level in real time, including abort notices", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "run");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.pushNotice("sess-1", { level: "info", content: "just info" });
    daemon.pushNotice("sess-1", { level: "warning", content: "just a warning" });
    daemon.pushNotice("sess-1", {
      level: "error",
      content: "Operation cancelled by user",
    });
    daemon.pushNotice("sess-1", {
      level: "error",
      content: "Request was aborted",
    });
    daemon.pushNotice("sess-1", { level: "error", content: "  Something   broke " });

    // Emitted immediately, without waiting for the turn to finish.
    await waitForSends(messagesOf(), 5);
    expect(messagesOf()).toEqual([
      "just info",
      "just a warning",
      "Error: Operation cancelled by user",
      "Error: Request was aborted",
      "Error: Something broke",
    ]);

    daemon.completeTurn("sess-1");
    await delay(20);
    expect(messagesOf()).toHaveLength(5);
    noGetMessages(daemon);
  });

  it("forwards repeated notice content every time it is pushed", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "run");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.pushNotice("sess-1", { level: "error", content: "rate limited" });
    daemon.pushNotice("sess-1", { level: "error", content: "rate limited" });
    await waitForSends(messagesOf(), 2);
    expect(messagesOf()).toEqual([
      "Error: rate limited",
      "Error: rate limited",
    ]);

    daemon.completeTurn("sess-1");
    await delay(20);
    expect(messagesOf()).toEqual([
      "Error: rate limited",
      "Error: rate limited",
    ]);

    bridge.handleIncomingText("chat-1", "run again");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));
    daemon.pushNotice("sess-1", { level: "error", content: "rate limited" });
    await waitForSends(messagesOf(), 3);
    expect(messagesOf()).toEqual([
      "Error: rate limited",
      "Error: rate limited",
      "Error: rate limited",
    ]);
    daemon.completeTurn("sess-1");
  });

  it("delivers an abort notice that lands after a timeout already ended the turn", async () => {
    const { bridge, daemon, messagesOf } = setup({ turnTimeoutMs: 60 });

    bridge.handleIncomingText("chat-1", "slow");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    await waitForSends(messagesOf(), 1, 1_000);
    expect(messagesOf()[0]).toContain("超时");
    expect(bridge.isBusy("chat-1")).toBe(false);

    // The daemon's abort notices arrive after endTurn finished the turn; each
    // push is delivered (no dedupe).
    daemon.pushNotice("sess-1", {
      level: "error",
      content: "Operation cancelled by user",
    });
    daemon.pushNotice("sess-1", {
      level: "error",
      content: "Operation cancelled by user",
    });
    await waitForSends(messagesOf(), 3);
    await delay(20);
    expect(messagesOf()).toEqual([
      messagesOf()[0],
      "Error: Operation cancelled by user",
      "Error: Operation cancelled by user",
    ]);
  });

  it("delivers a notice pushed mid-turn, then both turns' answers in order", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "first");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    bridge.handleIncomingText("chat-1", "second");
    await vi.waitFor(() =>
      expect(
        daemon.requests.filter((r) => r.method === "sendMessage"),
      ).toHaveLength(2),
    );

    daemon.pushNotice("sess-1", {
      level: "error",
      content: "Operation cancelled by user",
    });
    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["Error: Operation cancelled by user"]);

    daemon.streamText("sess-1", "answer one");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 2);
    expect(messagesOf()).toEqual([
      "Error: Operation cancelled by user",
      "answer one",
    ]);

    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));
    daemon.streamText("sess-1", "answer two");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 3);
    expect(messagesOf()).toEqual([
      "Error: Operation cancelled by user",
      "answer one",
      "answer two",
    ]);
  });

  it("does not suppress a queued notice when the turn ends on timeout", async () => {
    const gates: Array<() => void> = [];
    const delivered: string[] = [];
    const { bridge, daemon } = setup({
      turnTimeoutMs: 60,
      send: async (_chatId, text) => {
        await new Promise<void>((resolve) => gates.push(resolve));
        delivered.push(text);
      },
    });

    bridge.handleIncomingText("chat-1", "run");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.pushNotice("sess-1", {
      level: "error",
      content: "Operation cancelled by user",
    });
    // The notice send is still in flight when the turn times out and ends.
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    await delay(120);
    gates.forEach((release) => release());
    await waitForSends(delivered, 1);
    expect(delivered[0]).toBe("Error: Operation cancelled by user");
  });

  it("forwards compaction state changes as simple chat messages", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    daemon.emit("compactionStateChange", { isCompacting: true }, "sess-1");
    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["开始压缩"]);

    daemon.emit("compactionStateChange", { isCompacting: false }, "sess-1");
    await waitForSends(messagesOf(), 2);
    expect(messagesOf()).toEqual(["开始压缩", "压缩结束"]);

    daemon.streamText("sess-1", "done");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 3);
    expect(messagesOf()).toEqual(["开始压缩", "压缩结束", "done"]);
  });

  it("forwards compaction state changes without an active turn", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["lewis 没有返回结果"]);

    daemon.emit("compactionStateChange", { isCompacting: true }, "sess-1");
    daemon.emit("compactionStateChange", { isCompacting: false }, "sess-1");
    await waitForSends(messagesOf(), 3);
    expect(messagesOf()).toEqual([
      "lewis 没有返回结果",
      "开始压缩",
      "压缩结束",
    ]);
  });

  it("reports an error when a turn produces no result", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "silent");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.completeTurn("sess-1");

    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["lewis 没有返回结果"]);
  });

  it("auto-denies pending permission requests and warns the chat once", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "use a tool");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.pendingPermissions.push({
      requestId: "perm-1",
      sessionId: "sess-1",
      context: { toolName: "Bash" },
    });
    daemon.updateTool("sess-1", {
      id: "tool-perm",
      name: "Bash",
      parameters: JSON.stringify({ description: "use a tool" }),
      stage: "running",
    });

    await waitForSends(messagesOf(), 2);
    expect(messagesOf()).toEqual([
      "**Bash** use a tool",
      "⚠️ 已自动拒绝权限请求：Bash（飞书桥不提供人工审批）",
    ]);
    const responses = daemon.sentNotifications.filter(
      (n) => n.method === "permissionResponse",
    );
    expect(responses).toHaveLength(1);
    expect(responses[0]?.sessionId).toBe("sess-1");
    expect(responses[0]?.params).toMatchObject({
      requestId: "perm-1",
      decision: { behavior: "deny" },
    });
    const decision = (
      responses[0]?.params as { decision: { message: string } } | undefined
    )?.decision;
    expect(decision?.message).toContain("Bash");

    await delay(30);
    expect(
      daemon.sentNotifications.filter((n) => n.method === "permissionResponse"),
    ).toHaveLength(1);
    expect(messagesOf()).toHaveLength(2);

    daemon.completeTurn("sess-1");
    await delay(40);
    expect(messagesOf()).toHaveLength(2);
    noGetMessages(daemon);
  });

  it("follows sessionIdChange and persists the new session id", async () => {
    const { bridge, daemon, sessions, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    const shared = daemon.sessionOf("sess-1");
    daemon.sessions.set("sess-2", shared);
    daemon.emit("sessionIdChange", { sessionId: "sess-2" }, "sess-1");

    await vi.waitFor(() => expect(sessions.get("chat-1")?.sessionId).toBe("sess-2"));
    daemon.streamText("sess-2", "after change");
    daemon.completeTurn("sess-2");
    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["after change"]);
    noGetMessages(daemon);
  });

  it("ends the active turn when the daemon connection closes and re-attaches next turn", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.sessionOf("sess-1").loading = false;
    daemon.closeConnection();

    await waitForSends(messagesOf(), 1);
    expect(messagesOf()[0]).toContain("与 lewis daemon 的连接已断开");

    bridge.handleIncomingText("chat-1", "again");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));
    expect(daemon.sends[1].sessionId).toBe("sess-1");
    expect(daemon.sends[1].text).toBe("again");
    const initRequests = daemon.requests.filter((r) => r.method === "initialize");
    expect(initRequests).toHaveLength(2);
    expect(initRequests[1]?.params).toMatchObject({ restoreSessionId: "sess-1" });
  });

  it("renders output from a daemon-initiated wake-up turn with no bridge turn", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.streamText("sess-1", "hi");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 1);

    // A background task wakes the session after the chat went idle: the daemon
    // emits loadingChange(true) with no bridge turn behind it.
    daemon.setLoading("sess-1", true);
    daemon.announceAssistantMessage("sess-1");
    daemon.streamText("sess-1", "background report");
    daemon.endAssistantText("sess-1");
    daemon.setLoading("sess-1", false);
    await waitForSends(messagesOf(), 2);

    expect(messagesOf()).toEqual(["hi", "background report"]);
    // The wake-up turn is daemon-driven: no sendMessage was issued for it.
    expect(daemon.sends).toHaveLength(1);
  });

  it("keeps a wake-up turn with no output silent", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.streamText("sess-1", "hi");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 1);

    daemon.setLoading("sess-1", true);
    daemon.setLoading("sess-1", false);
    await delay(30);

    expect(messagesOf()).toEqual(["hi"]);
  });

  it("does not open a second turn while a chat turn is already active", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.setLoading("sess-1", true);
    daemon.announceAssistantMessage("sess-1");
    daemon.streamText("sess-1", "only once");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 1);
    await delay(30);

    expect(messagesOf()).toEqual(["only once"]);
    expect(daemon.sends).toHaveLength(1);
  });

  it("queues a user message sent during a wake-up turn instead of preempting it", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.streamText("sess-1", "hi");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 1);

    daemon.setLoading("sess-1", true);
    daemon.announceAssistantMessage("sess-1");
    daemon.streamText("sess-1", "half of report");

    bridge.handleIncomingText("chat-1", "进度");
    await vi.waitFor(() =>
      expect(
        daemon.requests.filter((r) => r.method === "sendMessage"),
      ).toHaveLength(2),
    );
    const queued = daemon.requests.filter((r) => r.method === "sendMessage")[1];
    expect(queued?.params).toEqual({ text: "进度" });
    expect(queued?.sessionId).toBe("sess-1");

    daemon.streamText("sess-1", " and done");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 2);
    expect(messagesOf()).toEqual(["hi", "half of report and done"]);

    // The queued message then opens its own turn.
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));
    expect(daemon.sends[1]?.text).toBe("进度");
    daemon.streamText("sess-1", "answer");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 3);
    expect(messagesOf()).toEqual(["hi", "half of report and done", "answer"]);
  });

  it("honors an explicit opt-in hard timeout when configured", async () => {
    const { bridge, daemon, messagesOf } = setup({ turnTimeoutMs: 60 });

    bridge.handleIncomingText("chat-1", "slow");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    await waitForSends(messagesOf(), 1, 1_000);

    expect(messagesOf()[0]).toContain("超时");
    const abortRequest = daemon.requests.find((r) => r.method === "abortMessage");
    // A plain abort: the daemon's queue resumes, so a message the user sent
    // while this turn ran is still delivered afterwards.
    expect(abortRequest?.params).toBeUndefined();
    expect(abortRequest?.sessionId).toBe("sess-1");
  });

  it("keeps a 30-minute turn running while liveness probes succeed", async () => {
    vi.useFakeTimers();
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-1", "long task");
    await vi.advanceTimersByTimeAsync(0);
    expect(daemon.sends).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000);

    expect(daemon.sends).toHaveLength(1);
    expect(
      daemon.requests.filter((r) => r.method === "listPendingPermissions").length,
    ).toBeGreaterThanOrEqual(60);
    expect(daemon.requests.some((r) => r.method === "abortMessage")).toBe(false);
    expect(messagesOf().join("")).not.toContain("超时");
    expect(messagesOf().join("")).not.toContain("失去响应");

    daemon.streamText("sess-1", "done");
    daemon.completeTurn("sess-1");
    await vi.advanceTimersByTimeAsync(0);
    expect(messagesOf()).toEqual(["done"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats a JSON-RPC error answer to the probe as alive", async () => {
    vi.useFakeTimers();
    const { bridge, daemon, messagesOf } = setup({
      livenessProbeIntervalMs: 1000,
      livenessProbeTimeoutMs: 100,
      livenessProbeMaxFailures: 2,
    });
    daemon.override("listPendingPermissions", () => {
      throw new DaemonClientError("Method not found: listPendingPermissions", -32601);
    });

    bridge.handleIncomingText("chat-1", "old daemon");
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(daemon.sends).toHaveLength(1);
    expect(messagesOf().join("")).not.toContain("失去响应");
    expect(daemon.requests.some((r) => r.method === "abortMessage")).toBe(false);
  });

  it("ends the turn and aborts when consecutive liveness probes fail", async () => {
    vi.useFakeTimers();
    const { bridge, daemon, messagesOf } = setup({
      livenessProbeIntervalMs: 1000,
      livenessProbeTimeoutMs: 100,
      livenessProbeMaxFailures: 3,
    });
    daemon.override("listPendingPermissions", () => new Promise<never>(() => {}));

    bridge.handleIncomingText("chat-1", "stuck");
    await vi.advanceTimersByTimeAsync(0);
    expect(daemon.sends).toHaveLength(1);

    // Probe ticks at 1000/2000/3000ms; each times out 100ms later, so the
    // third failure lands at 3100ms.
    await vi.advanceTimersByTimeAsync(3000);
    expect(messagesOf().join("")).not.toContain("失去响应");
    await vi.advanceTimersByTimeAsync(500);

    await vi.advanceTimersByTimeAsync(0);
    expect(messagesOf().some((m) => m.includes("与 lewis daemon 失去响应"))).toBe(
      true,
    );
    const abortRequest = daemon.requests.find((r) => r.method === "abortMessage");
    // A plain abort: the daemon's queue resumes, so a message the user sent
    // while this turn ran is still delivered afterwards.
    expect(abortRequest?.params).toBeUndefined();
    expect(abortRequest?.sessionId).toBe("sess-1");
    expect(bridge.isBusy("chat-1")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears liveness probe timers when the bridge stops", async () => {
    vi.useFakeTimers();
    const { bridge, daemon } = setup();

    bridge.handleIncomingText("chat-1", "hello");
    await vi.advanceTimersByTimeAsync(0);
    expect(daemon.sends).toHaveLength(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    bridge.stop();
    expect(vi.getTimerCount()).toBe(0);
  });


  it("forwards images to daemon as UserImage params", async () => {
    const { bridge, daemon } = setup();
    const image = { path: "/tmp/lewis-feishu/pic.png", mimeType: "image/png" };

    bridge.handleIncomingMessage("chat-1", { text: "look", images: [image] });
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    const sendRequest = daemon.requests.find((r) => r.method === "sendMessage");
    expect(sendRequest?.params).toEqual({ text: "look", images: [image] });
  });

  it("appends file paths to the turn text", async () => {
    const { bridge, daemon } = setup();
    const file = { path: "/tmp/lewis-feishu/oc_1/om_1/report.pdf", name: "report.pdf" };

    bridge.handleIncomingMessage("chat-1", {
      text: "read this",
      files: [file],
    });
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    const sendRequest = daemon.requests.find((r) => r.method === "sendMessage");
    expect(sendRequest?.params).toEqual({
      text: "read this\n\n附件: /tmp/lewis-feishu/oc_1/om_1/report.pdf",
    });
  });

  it("starts a turn for image-only and file-only messages without text", async () => {
    const { bridge, daemon } = setup();
    const image = { path: "/tmp/lewis-feishu/pic.png", mimeType: "image/png" };

    bridge.handleIncomingMessage("chat-1", { text: "   ", images: [image] });
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    bridge.handleIncomingMessage("chat-2", {
      text: "",
      files: [{ path: "/tmp/lewis-feishu/only.txt", name: "only.txt" }],
    });
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));

    const sendRequests = daemon.requests.filter((r) => r.method === "sendMessage");
    expect(sendRequests[0]?.params).toEqual({ text: "", images: [image] });
    expect(sendRequests[1]?.params).toEqual({
      text: "附件: /tmp/lewis-feishu/only.txt",
    });
  });

  it("keeps every message queued while attaching, in order, each with its own attachments", async () => {
    const { bridge, daemon } = setup();
    daemon.override("initialize", async () => {
      await delay(40);
      daemon.sessions.set("sess-1", { messages: [], loading: false });
      return { sessionId: "sess-1" };
    });
    const oldImage = { path: "/tmp/old.png", mimeType: "image/png" };

    bridge.handleIncomingMessage("chat-1", {
      text: "old text",
      images: [oldImage],
    });
    bridge.handleIncomingMessage("chat-1", {
      text: "new text",
      files: [{ path: "/tmp/new.txt", name: "new.txt" }],
    });
    await vi.waitFor(() =>
      expect(
        daemon.requests.filter((r) => r.method === "sendMessage"),
      ).toHaveLength(2),
    );

    const sendRequests = daemon.requests.filter(
      (r) => r.method === "sendMessage",
    );
    expect(sendRequests[0]?.params).toEqual({
      text: "old text",
      images: [oldImage],
    });
    expect(sendRequests[1]?.params).toEqual({
      text: "new text\n\n附件: /tmp/new.txt",
    });

    // Nothing was replaced or dropped: the first message runs, the second waits
    // in the daemon queue and opens its own turn once the first ends.
    expect(daemon.sends).toHaveLength(1);
    expect(daemon.pendingSends("sess-1")).toEqual([
      { text: "new text\n\n附件: /tmp/new.txt" },
    ]);
    daemon.completeTurn("sess-1");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));
    expect(daemon.sends[1]?.text).toBe("new text\n\n附件: /tmp/new.txt");
  });

  it("queues a mid-turn message with its own attachments without interrupting", async () => {
    const { bridge, daemon, messagesOf } = setup();
    const firstImage = { path: "/tmp/first.png", mimeType: "image/png" };

    bridge.handleIncomingMessage("chat-1", {
      text: "first",
      images: [firstImage],
    });
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.streamText("sess-1", "partial answer");
    await delay(20);

    bridge.handleIncomingMessage("chat-1", {
      text: "second",
      files: [{ path: "/tmp/second.txt", name: "second.txt" }],
    });
    await vi.waitFor(() =>
      expect(
        daemon.requests.filter((r) => r.method === "sendMessage"),
      ).toHaveLength(2),
    );

    const sendRequests = daemon.requests.filter(
      (r) => r.method === "sendMessage",
    );
    expect(sendRequests).toHaveLength(2);
    expect(sendRequests[0]?.params).toEqual({
      text: "first",
      images: [firstImage],
    });
    expect(sendRequests[1]?.params).toEqual({
      text: "second\n\n附件: /tmp/second.txt",
    });
    expect(daemon.requests.some((r) => r.method === "abortMessage")).toBe(false);

    daemon.streamText("sess-1", " done");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["partial answer done"]);

    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));
    expect(daemon.sends[1]?.text).toBe("second\n\n附件: /tmp/second.txt");
  });

  it("hands every message queued while busy to the daemon in arrival order", async () => {
    const { bridge, daemon } = setup();

    bridge.handleIncomingText("chat-1", "first");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    bridge.handleIncomingText("chat-1", "second");
    bridge.handleIncomingText("chat-1", "third");
    bridge.handleIncomingText("chat-1", "fourth");
    await vi.waitFor(() =>
      expect(
        daemon.requests.filter((r) => r.method === "sendMessage"),
      ).toHaveLength(4),
    );

    const sendRequests = daemon.requests.filter(
      (r) => r.method === "sendMessage",
    );
    expect(
      sendRequests.map((r) => (r.params as { text: string }).text),
    ).toEqual(["first", "second", "third", "fourth"]);
    // Nothing was merged into one message and nothing replaced another: all
    // three wait in the daemon queue, in the order they were written.
    expect(daemon.sends).toHaveLength(1);
    expect(daemon.pendingSends("sess-1").map((p) => p.text)).toEqual([
      "second",
      "third",
      "fourth",
    ]);
    expect(daemon.requests.some((r) => r.method === "abortMessage")).toBe(false);
  });

  it("retries a queued send whose session vanished — and the retry carries no force", async () => {
    const { bridge, daemon } = setup();

    bridge.handleIncomingText("chat-1", "first");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    let attempts = 0;
    daemon.override("sendMessage", (params, sessionId) => {
      const p = params as { text: string };
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject(new Error("Session not found: sess-1"));
      }
      const session = daemon.sessionOf(sessionId ?? "");
      session.pending = session.pending ?? [];
      session.pending.push({ text: p.text });
      return Promise.resolve(null);
    });

    bridge.handleIncomingText("chat-1", "second");
    await vi.waitFor(() => expect(attempts).toBe(2));

    const sendRequests = daemon.requests.filter(
      (r) => r.method === "sendMessage",
    );
    expect(sendRequests).toHaveLength(3);
    expect(sendRequests[2]?.params).toEqual({ text: "second" });
    expect(sendRequests[2]?.sessionId).toBe("sess-1");
    expect(daemon.pendingSends("sess-1").map((p) => p.text)).toEqual(["second"]);
    // The vanished session was re-attached before the retry.
    expect(
      daemon.requests.filter((r) => r.method === "initialize"),
    ).toHaveLength(2);
  });

  it("keeps chats on independent sessions and sends output to the right chat", async () => {
    const { bridge, daemon, messagesOf } = setup();

    bridge.handleIncomingText("chat-a", "hello a");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    bridge.handleIncomingText("chat-b", "hello b");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));

    const sessionA = daemon.sends[0].sessionId;
    const sessionB = daemon.sends[1].sessionId;
    expect(sessionA).toBe("sess-1");
    expect(sessionB).toBe("sess-2");

    daemon.streamText(sessionA, "answer a");
    daemon.streamText(sessionB, "answer b");
    daemon.completeTurn(sessionA);
    daemon.completeTurn(sessionB);

    await waitForSends(messagesOf("chat-a"), 1);
    await waitForSends(messagesOf("chat-b"), 1);
    expect(messagesOf("chat-a")).toEqual(["answer a"]);
    expect(messagesOf("chat-b")).toEqual(["answer b"]);
  });
});

describe("ChatBridge per-chat MCP servers", () => {
  const mcpServersForChat = (chatId: string) => ({
    feishu: {
      type: "http" as const,
      url: `http://127.0.0.1:43210/mcp/${encodeURIComponent(chatId)}`,
    },
  });

  it("passes mcpServers to initialize for a fresh session", async () => {
    const { bridge, daemon } = setup({ mcpServersForChat });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    const initRequest = daemon.requests.find((r) => r.method === "initialize");
    expect(initRequest?.params).toMatchObject({
      mcpServers: {
        feishu: {
          type: "http",
          url: "http://127.0.0.1:43210/mcp/chat-1",
        },
      },
    });
  });

  it("passes mcpServers to initialize on the restore path", async () => {
    const { bridge, daemon, sessionsPath } = setup({ mcpServersForChat });
    fs.writeFileSync(
      sessionsPath,
      JSON.stringify({
        "chat-restore": {
          sessionId: "restored-session",
          updatedAt: "2026-12-19T12:40:19.592Z",
        },
      }),
    );
    daemon.sessions.set("restored-session", { messages: [], loading: false });

    bridge.handleIncomingText("chat-restore", "continue");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    const initRequest = daemon.requests.find((r) => r.method === "initialize");
    expect(initRequest?.params).toMatchObject({
      restoreSessionId: "restored-session",
      mcpServers: {
        feishu: {
          type: "http",
          url: "http://127.0.0.1:43210/mcp/chat-restore",
        },
      },
    });
  });

  it("re-sends the restarted bridge's new MCP URL when restoring a live session", async () => {
    const first = setup({
      mcpServersForChat: (chatId) => ({
        feishu: {
          type: "http" as const,
          url: `http://127.0.0.1:33095/mcp/${encodeURIComponent(chatId)}`,
        },
      }),
    });
    first.bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(first.daemon.sends).toHaveLength(1));
    expect(first.sessions.get("chat-1")?.sessionId).toBe("sess-1");
    const firstInit = first.daemon.requests.find((r) => r.method === "initialize");
    expect(firstInit?.params).toMatchObject({
      mcpServers: { feishu: { url: "http://127.0.0.1:33095/mcp/chat-1" } },
    });

    // Bridge restart: new process, new ephemeral MCP port, same daemon (with
    // the session still live in memory) and same sessions store.
    const restarted = new ChatBridge({
      daemon: first.daemon,
      sessions: new SessionStore(first.sessionsPath),
      send: async () => {},
      workdir: "/tmp/work",
      mcpServersForChat: (chatId) => ({
        feishu: {
          type: "http" as const,
          url: `http://127.0.0.1:41891/mcp/${encodeURIComponent(chatId)}`,
        },
      }),
    });
    bridges.push(restarted);

    restarted.handleIncomingText("chat-1", "again");
    await vi.waitFor(() =>
      expect(
        first.daemon.requests.filter((r) => r.method === "sendMessage"),
      ).toHaveLength(2),
    );

    const initRequests = first.daemon.requests.filter((r) => r.method === "initialize");
    const reattach = initRequests.at(-1);
    expect(reattach?.params).toMatchObject({
      restoreSessionId: "sess-1",
      mcpServers: { feishu: { url: "http://127.0.0.1:41891/mcp/chat-1" } },
    });
    // The same session id is used for the message: no rebuild, and since the
    // restored session is still running a turn the message is queued on it.
    const queuedSend = first.daemon.requests.filter(
      (r) => r.method === "sendMessage",
    )[1];
    expect(queuedSend?.sessionId).toBe("sess-1");
    expect(queuedSend?.params).toEqual({ text: "again" });
  });

  it("binds each chat's initialize to its own MCP URL and omits mcpServers when unset", async () => {
    const { bridge, daemon } = setup({ mcpServersForChat });

    bridge.handleIncomingText("chat-a", "one");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    bridge.handleIncomingText("chat-b", "two");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));

    const initRequests = daemon.requests.filter((r) => r.method === "initialize");
    expect(initRequests).toHaveLength(2);
    expect(initRequests[0]?.params).toMatchObject({
      mcpServers: {
        feishu: { url: "http://127.0.0.1:43210/mcp/chat-a" },
      },
    });
    expect(initRequests[1]?.params).toMatchObject({
      mcpServers: {
        feishu: { url: "http://127.0.0.1:43210/mcp/chat-b" },
      },
    });

    const plain = setup();
    plain.bridge.handleIncomingText("chat-plain", "hi");
    await vi.waitFor(() => expect(plain.daemon.sends).toHaveLength(1));
    const plainInit = plain.daemon.requests.find((r) => r.method === "initialize");
    expect(plainInit?.params).not.toHaveProperty("mcpServers");
  });
});

describe("ChatBridge disabled tools", () => {
  it("keeps the chat-hostile tools out of fresh and restored sessions", async () => {
    const { bridge, daemon, sessionsPath } = setup();
    fs.writeFileSync(
      sessionsPath,
      JSON.stringify({
        "chat-restore": {
          sessionId: "restored-session",
          updatedAt: "2026-12-19T12:40:19.592Z",
        },
      }),
    );
    daemon.sessions.set("restored-session", { messages: [], loading: false });

    bridge.handleIncomingText("chat-new", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    bridge.handleIncomingText("chat-restore", "continue");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(2));

    const initRequests = daemon.requests.filter(
      (r) => r.method === "initialize",
    );
    expect(initRequests).toHaveLength(2);
    for (const initRequest of initRequests) {
      expect(initRequest.params).toMatchObject({
        disallowedTools: [
          "AskUserQuestion",
          "EnterPlanMode",
          "ExitPlanMode",
          "SendUserFile",
        ],
      });
    }
  });

  it("lets a caller replace the disabled tool list", async () => {
    const { bridge, daemon } = setup({ disallowedTools: ["WebFetch"] });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    const initRequest = daemon.requests.find((r) => r.method === "initialize");
    expect(initRequest?.params).toMatchObject({
      disallowedTools: ["WebFetch"],
    });
  });
});

describe("ChatBridge process cards", () => {
  const runningBash = {
    id: "tool-1",
    name: "Bash",
    parameters: JSON.stringify({ command: "ls", description: "list files" }),
    compactParams: "list files",
    stage: "running" as const,
  };
  const runningRead = {
    id: "tool-2",
    name: "Read",
    parameters: JSON.stringify({ file_path: "a.ts" }),
    compactParams: "a.ts:1-20",
    stage: "running" as const,
  };

  it("keeps one tool run in a single card and settles it with the tool count", async () => {
    const { bridge, daemon, cardCalls, messagesOf } = setup({ cards: true });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    daemon.streamText("sess-1", "Let me check.");
    daemon.updateTool("sess-1", runningBash);

    // The text goes out as its own message; the tool line lives in the card.
    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["Let me check."]);
    await vi.waitFor(() =>
      expect(
        cardCalls.some((call) => /^\*\*list files\*\* · 用时 \d+s$/.test(call.text)),
      ).toBe(true),
    );

    daemon.updateTool("sess-1", runningRead);
    await vi.waitFor(() =>
      expect(cardCalls.some((call) => call.text.startsWith("**Read a.ts:1-20**"))).toBe(true),
    );

    daemon.streamText("sess-1", "Done.");
    daemon.endAssistantText("sess-1");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 2);
    await vi.waitFor(() =>
      expect(cardCalls.at(-1)?.text).toMatch(/^2 次工具调用 · 用时 \d+s$/),
    );

    expect(messagesOf()).toEqual(["Let me check.", "Done."]);
    // Card one is the turn's own thinking card, settled when the text went out;
    // card two carries the tool run and is patched through to its summary.
    const sends = cardCalls.filter((call) => call.kind === "send");
    expect(sends.map((call) => call.messageId)).toEqual(["om_card_1", "om_card_2"]);
    expect(sends[0]?.text).toMatch(/^(正在思考|思考完成) · 用时 \d+s$/);
    expect(sends[1]?.text).toMatch(/^\*\*list files\*\* · 用时 \d+s$/);
    const toolCard = cardCalls.filter((call) => call.messageId === "om_card_2");
    expect(toolCard.at(-1)?.text).toMatch(/^2 次工具调用 · 用时 \d+s$/);
  });

  it("settles the card before the text that follows it", async () => {
    const log: string[] = [];
    const { bridge, daemon } = setup({
      cards: true,
      send: async (_chatId, text) => {
        log.push(`text:${text}`);
      },
      sendCard: async (_chatId, card) => {
        log.push(`card:${cardText(card)}`);
        return "om_card_1";
      },
      updateCard: async (_messageId, card) => {
        log.push(`patch:${cardText(card)}`);
      },
    });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    daemon.streamText("sess-1", "First.");
    daemon.updateTool("sess-1", runningBash);
    await vi.waitFor(() =>
      expect(
        log.some((entry) => /^(card|patch):\*\*list files\*\* · 用时 \d+s$/.test(entry)),
      ).toBe(true),
    );

    daemon.updateTool("sess-1", runningRead);
    await vi.waitFor(() =>
      expect(
        log.some((entry) => /^patch:\*\*Read a\.ts:1-20\*\* · 用时 \d+s$/.test(entry)),
      ).toBe(true),
    );

    daemon.streamText("sess-1", " Second.");
    daemon.completeTurn("sess-1");

    await vi.waitFor(() => expect(log).toContain("text:Second."));
    expect(log.indexOf("text:First.")).toBeLessThan(
      log.findIndex((entry) => /^(card|patch):\*\*list files\*\*/.test(entry)),
    );
    const settled = log.findIndex((entry) => entry.startsWith("patch:2 次工具调用"));
    expect(settled).toBeGreaterThan(-1);
    expect(settled).toBeLessThan(log.indexOf("text:Second."));
  });

  it("opens a fresh card for the next tool run after an assistant text", async () => {
    const { bridge, daemon, cardCalls, messagesOf } = setup({ cards: true });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    // The turn card opens before any call; the text settles it and the tool
    // that follows gets a card of its own.
    daemon.streamText("sess-1", "First.");
    daemon.updateTool("sess-1", runningBash);
    await vi.waitFor(() =>
      expect(cardCalls.filter((call) => call.kind === "send")).toHaveLength(2),
    );

    daemon.streamText("sess-1", " Second.");
    daemon.updateTool("sess-1", runningRead);
    daemon.completeTurn("sess-1");

    await waitForSends(messagesOf(), 2);
    expect(messagesOf()).toEqual(["First.", "Second."]);
    await vi.waitFor(() =>
      expect(cardCalls.filter((call) => call.kind === "send")).toHaveLength(3),
    );
    expect(cardCalls.filter((call) => call.kind === "send").map((call) => call.messageId)).toEqual([
      "om_card_1",
      "om_card_2",
      "om_card_3",
    ]);
    expect(cardCalls.filter((call) => call.text.startsWith("1 次工具调用"))).toHaveLength(2);
  });

  it("sends no card for a turn that ends before the first heartbeat tick", async () => {
    const { bridge, daemon, cardCalls, messagesOf } = setup({
      cards: true,
      cardUpdateIntervalMs: 60_000,
    });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    daemon.streamText("sess-1", "Done.");
    daemon.endAssistantText("sess-1");
    daemon.completeTurn("sess-1");

    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["Done."]);
    expect(cardCalls).toEqual([]);
  });

  it("shows the thinking clock and settles it as thinking done without tool calls", async () => {
    const { bridge, daemon, cardCalls, messagesOf } = setup({ cards: true });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() =>
      expect(cardCalls[0]?.text).toMatch(/^正在思考 · 用时 \d+s$/),
    );

    daemon.streamText("sess-1", "Done.");
    daemon.completeTurn("sess-1");

    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["Done."]);
    await vi.waitFor(() =>
      expect(cardCalls.at(-1)?.text).toMatch(/^思考完成 · 用时 \d+s$/),
    );
    expect(cardCalls.filter((call) => call.kind === "send")).toHaveLength(1);
  });

  it("puts compaction in the card line while a turn is running", async () => {
    const { bridge, daemon, cardCalls, messagesOf } = setup({ cards: true });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() =>
      expect(cardCalls[0]?.text).toMatch(/^正在思考 · 用时 \d+s$/),
    );

    daemon.emit("compactionStateChange", { isCompacting: true }, "sess-1");
    await vi.waitFor(() =>
      expect(cardCalls.at(-1)?.text).toMatch(/^\*\*压缩中\*\* · 用时 \d+s$/),
    );

    daemon.streamText("sess-1", "done");
    daemon.completeTurn("sess-1");
    await waitForSends(messagesOf(), 1);
    expect(messagesOf()).toEqual(["done"]);
    await vi.waitFor(() =>
      expect(cardCalls.at(-1)?.text).toMatch(/^思考完成 · 用时 \d+s$/),
    );
  });

  it("writes the card only on a heartbeat tick, so a short run settles it first", async () => {
    const { bridge, daemon, cardCalls } = setup({
      cards: true,
      cardUpdateIntervalMs: 60_000,
    });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    daemon.updateTool("sess-1", runningBash);
    daemon.streamText("sess-1", "Done.");
    daemon.completeTurn("sess-1");

    await vi.waitFor(() => expect(cardCalls).toHaveLength(1));
    expect(cardCalls[0]).toMatchObject({ kind: "send" });
    expect(cardCalls[0]?.text).toMatch(/^1 次工具调用 · 用时 \d+s$/);
  });

  it("keeps the description when a progress frame carries no parameters", async () => {
    const { bridge, daemon, cardCalls } = setup({ cards: true });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    daemon.updateTool("sess-1", {
      id: "tool-9",
      name: "REPL",
      parameters: JSON.stringify({ code: "…", description: "run the tests" }),
      compactParams: "run the tests",
      stage: "running",
    });
    await vi.waitFor(() =>
      expect(
        cardCalls.some((call) => /^\*\*run the tests\*\* · 用时 \d+s$/.test(call.text)),
      ).toBe(true),
    );

    // A long script reports progress with a short result and no parameters: the
    // line must stay the description rather than "REPL run the tests".
    daemon.updateTool("sess-1", {
      id: "tool-9",
      name: "REPL",
      compactParams: "run the tests",
      shortResult: "3 passed",
      stage: "running",
    });
    daemon.updateTool("sess-1", runningBash);
    await vi.waitFor(() =>
      expect(cardCalls.at(-1)?.text).toMatch(/^\*\*list files\*\* · 用时 \d+s$/),
    );
    expect(cardCalls.some((call) => call.text.includes("**REPL"))).toBe(false);
  });

  it("falls back to a text summary when the card cannot be written", async () => {
    const { bridge, daemon, messagesOf } = setup({
      cards: true,
      sendCard: async () => {
        throw new Error("card rejected");
      },
    });

    bridge.handleIncomingText("chat-1", "hello");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));

    daemon.streamText("sess-1", "Let me check.");
    daemon.updateTool("sess-1", runningBash);
    daemon.streamText("sess-1", "Done.");
    daemon.completeTurn("sess-1");

    await waitForSends(messagesOf(), 3);
    const messages = messagesOf();
    expect(messages[0]).toBe("Let me check.");
    expect(messages[1]).toMatch(/^1 次工具调用 · 用时 \d+s$/);
    expect(messages[2]).toBe("Done.");
  });

  it("closes an open card when the turn ends on timeout", async () => {
    const { bridge, daemon, cardCalls } = setup({ cards: true, turnTimeoutMs: 300 });

    bridge.handleIncomingText("chat-1", "first");
    await vi.waitFor(() => expect(daemon.sends).toHaveLength(1));
    daemon.updateTool("sess-1", runningBash);
    await vi.waitFor(() =>
      expect(cardCalls.some((call) => call.text.startsWith("**list files**"))).toBe(true),
    );

    await vi.waitFor(() =>
      expect(
        cardCalls.some(
          (call) =>
            call.kind === "patch" &&
            call.messageId === "om_card_1" &&
            /1 次工具调用 · 用时 \d+s/.test(call.text),
        ),
      ).toBe(true),
    );
  });
});

