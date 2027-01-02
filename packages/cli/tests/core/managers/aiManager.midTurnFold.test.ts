import { describe, it, expect, vi, beforeEach } from "vitest";
import { Container } from "@core/utils/container.js";
import { AIManager } from "@core/managers/aiManager.js";
import { MessageQueue } from "@core/managers/messageQueue.js";
import type { ToolManager } from "@core/managers/toolManager.js";
import type { TaskManager } from "@core/services/taskManager.js";
import type { GatewayConfig, ModelConfig } from "@core/types/index.js";
import type { Message, TaskNotificationBlock } from "@core/types/messaging.js";

vi.mock("@core/utils/globalLogger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("node:fs", () => ({ existsSync: vi.fn() }));
vi.mock("@core/utils/gitUtils.js", () => ({ isGitRepository: vi.fn() }));

const { callAgentMock } = vi.hoisted(() => ({ callAgentMock: vi.fn() }));

vi.mock("@core/services/aiService.js", () => ({
  callAgent: callAgentMock,
  compactMessages: vi.fn().mockResolvedValue({
    content: "Compacted content",
    usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
  }),
  transformMessagesForExplicitCache: vi.fn((m) => m),
  extendUsageWithCacheMetrics: vi.fn((u) => u),
}));

vi.mock("@core/services/memory.js", () => ({
  MemoryService: vi.fn().mockImplementation(() => ({
    getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
    getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
    ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
    getAutoMemoryContent: vi.fn().mockResolvedValue(""),
  })),
  getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
}));

const mockGatewayConfig: GatewayConfig = {
  apiKey: "test-api-key",
  baseURL: "https://test-gateway.com",
};

const mockModelConfig: ModelConfig = {
  model: "test-agent-model",
  fastModel: "test-fast-model",
};

const NOTIFICATION_XML = [
  "<task-notification>",
  "<task-id>bg-1</task-id>",
  "<task-type>shell</task-type>",
  "<output-file>/tmp/bg-1.log</output-file>",
  "<status>completed</status>",
  '<summary>Command "make build" completed with exit code 0</summary>',
  "</task-notification>",
].join("\n");

const usage = { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 };

function toolCallResponse() {
  return {
    content: "",
    usage,
    tool_calls: [
      {
        id: "call_1",
        type: "function" as const,
        function: { name: "Read", arguments: "{}" },
      },
    ],
  };
}

function textResponse() {
  return { content: "All done.", usage, tool_calls: [] };
}

/** The exact packing Claude Code gives the model for a mid-turn user message. */
const PACKING_PREFIX = "The user sent a new message while you were working:\n";
const PACKING_SUFFIX =
  "\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.";

function packedMidTurn(prompt: string): string {
  return PACKING_PREFIX + prompt + PACKING_SUFFIX;
}

type RequestMessage = { role: string; content: unknown };
type RequestMessages = RequestMessage[];

/** Flatten a converted request into one text blob so ordering is assertable. */
function requestText(messages: RequestMessages): string {
  return messages
    .map((message) => {
      if (typeof message.content === "string") return message.content;
      if (!Array.isArray(message.content)) return "";
      return (message.content as Array<{ type?: string; text?: string }>)
        .map((part) =>
          part && part.type === "text" && typeof part.text === "string"
            ? part.text
            : "",
        )
        .join("\n");
    })
    .join("\n");
}

/** How many times a substring occurs — a duplicated row shows up as 2. */
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/**
 * A MessageManager double backed by a real message array: the fold path runs
 * through the REAL convertMessagesForAPI, so what the model receives is
 * asserted from the request body rather than from a mock call.
 */
function buildMessageManager(messages: Message[]) {
  return {
    getSessionId: vi.fn().mockReturnValue("test-session-id"),
    getMessages: vi.fn(() => messages),
    addAssistantMessage: vi.fn(() => {
      const message: Message = {
        id: `assistant-${messages.length}`,
        role: "assistant",
        blocks: [],
        timestamp: new Date().toISOString(),
      };
      messages.push(message);
      return message.id;
    }),
    addUserMessage: vi.fn(
      ({ content, isMeta }: { content: string; isMeta?: boolean }) => {
        const message: Message = {
          id: `user-${messages.length}`,
          role: "user",
          blocks: [{ type: "text", content }],
          timestamp: new Date().toISOString(),
          isMeta,
        };
        messages.push(message);
        return message.id;
      },
    ),
    addNotificationMessage: vi.fn(
      (params: Omit<TaskNotificationBlock, "type">) => {
        const block: TaskNotificationBlock = {
          type: "task_notification",
          ...params,
        };
        const message: Message = {
          id: `user-${messages.length}`,
          role: "user",
          blocks: [block],
          timestamp: new Date().toISOString(),
          isMeta: true,
        };
        messages.push(message);
        return message.id;
      },
    ),
    addMidTurnFoldRows: vi.fn((rows: readonly Message[]) => {
      messages.push(...rows);
    }),
    addAttachmentMessage: vi.fn(),
    addAttachmentMessageIfAbsent: vi.fn(() => false),
    appendCurrentMessageContent: vi.fn(),
    updateToolBlock: vi.fn(),
    mergeAssistantAdditionalFields: vi.fn(),
    setMessages: vi.fn(),
    getLatestTotalTokens: vi.fn().mockReturnValue(0),
    setlatestTotalTokens: vi.fn(),
    getCombinedMemory: vi.fn().mockResolvedValue(""),
    getMemoryForInjection: vi.fn().mockResolvedValue({ prependContent: "" }),
    processTriggeredRules: vi.fn().mockReturnValue([]),
    addNoticeBlock: vi.fn(),
    saveSession: vi.fn().mockResolvedValue(undefined),
    compactMessagesAndUpdateSession: vi.fn(),
    getTranscriptPath: vi.fn().mockReturnValue("/test/transcript.md"),
    triggerFileRead: vi.fn(),
    finalizeStreamingBlocks: vi.fn(),
    finalizeAbortedToolBlocks: vi.fn(),
  };
}

function buildHarness() {
  const messages: Message[] = [];
  const queue = new MessageQueue();
  const messageManager = buildMessageManager(messages);

  const container = new Container();
  container.register("MessageQueue", queue);
  container.register("ConfigurationService", {
    resolveGatewayConfig: vi.fn().mockReturnValue(mockGatewayConfig),
    resolveModelConfig: vi.fn().mockReturnValue(mockModelConfig),
    resolveContextWindow: vi.fn().mockReturnValue(96000),
    resolveAutoMemoryEnabled: vi.fn().mockReturnValue(true),
    resolveLanguage: vi.fn().mockReturnValue(undefined),
    resolveMaxOutputTokens: vi.fn().mockReturnValue(8000),
  });
  container.register("MessageManager", messageManager);
  container.register("ToolManager", {
    getToolsConfig: vi.fn().mockReturnValue([]),
    getTools: vi.fn().mockReturnValue([]),
    list: vi.fn().mockReturnValue([]),
    execute: vi
      .fn()
      .mockResolvedValue({ success: true, content: "file contents" }),
    isConcurrencySafe: vi.fn().mockReturnValue(true),
  } as unknown as ToolManager);
  container.register("TaskManager", {
    on: vi.fn(),
    listTasks: vi.fn().mockResolvedValue([]),
  } as unknown as TaskManager);
  container.register("MemoryService", {
    getCombinedMemoryContent: vi.fn().mockResolvedValue(""),
    getAutoMemoryDirectory: vi.fn().mockReturnValue("/mock/auto-memory"),
    ensureAutoMemoryDirectory: vi.fn().mockResolvedValue(undefined),
    getAutoMemoryContent: vi.fn().mockResolvedValue(""),
  });
  container.register("PermissionManager", {
    getCurrentEffectiveMode: vi.fn().mockReturnValue("normal"),
    clearTemporaryRules: vi.fn(),
    getPlanFilePath: vi.fn().mockReturnValue(undefined),
    setHasExitedPlanMode: vi.fn(),
    hasExitedPlanModeInSession: vi.fn(() => false),
    setNeedsPlanModeExitAttachment: vi.fn(),
    getNeedsPlanModeExitAttachment: vi.fn(() => false),
  });
  container.register("SubagentManager", {
    getConfigurations: vi.fn().mockReturnValue([]),
  });
  container.register("SkillManager", {
    getAvailableSkills: vi.fn().mockReturnValue([]),
  });
  container.register("AgentOptions", { callbacks: {} });

  const aiManager = new AIManager(container, {
    workdir: "/test/workdir",
    stream: false,
  });

  return { aiManager, queue, messageManager, messages };
}

function foldedRows(messageManager: ReturnType<typeof buildMessageManager>) {
  return (messageManager.addMidTurnFoldRows.mock.calls[0]?.[0] ??
    []) as Message[];
}

describe("AIManager mid-turn fold of queued user messages", () => {
  beforeEach(() => {
    callAgentMock.mockReset();
  });

  it("folds a queued user message into the same turn at the next tool-result boundary", async () => {
    const { aiManager, queue, messageManager, messages } = buildHarness();
    const prompt = "also update the docs";
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          // Typed while this turn's tool was running.
          queue.enqueue({ content: prompt });
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    expect(callAgentMock).toHaveBeenCalledTimes(2);
    expect(requestText(requests[0] ?? [])).not.toContain(prompt);
    const secondRequest = requestText(requests[1] ?? []);
    // The prompt reaches the model once — wrapped — never as a second row.
    expect(secondRequest).toContain(packedMidTurn(prompt));
    expect(countOccurrences(secondRequest, prompt)).toBe(1);
    expect(queue.getQueue()).toHaveLength(0);

    // Committed once, as a single visible user row holding the user's text.
    expect(messageManager.addMidTurnFoldRows).toHaveBeenCalledTimes(1);
    const rows = foldedRows(messageManager);
    expect(rows).toHaveLength(1);

    const userRow = rows[0]!;
    expect(userRow.role).toBe("user");
    expect(userRow.isMeta).toBeFalsy();
    expect("startsTurn" in userRow).toBe(false);
    expect(userRow.additionalFields).toEqual({ queueMessageId: "mq-0" });
    const textBlock = userRow.blocks.find((block) => block.type === "text");
    expect(textBlock?.type === "text" ? textBlock.content : undefined).toBe(
      prompt,
    );
    expect(userRow.blocks.some((block) => block.type === "attachment")).toBe(
      false,
    );
    expect(userRow.id).toBeTruthy();

    // The row lands in history too, still showing the user's own text.
    const promptRows = messages.filter((message) =>
      message.blocks.some(
        (block) => block.type === "text" && block.content === prompt,
      ),
    );
    expect(promptRows).toEqual([userRow]);
    expect(messages).toContainEqual(userRow);
  });

  it("keeps a folded message wrapped exactly once in every later request", async () => {
    const { aiManager, queue } = buildHarness();
    const prompt = "also update the docs";
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: prompt });
          return toolCallResponse();
        }
        if (requests.length === 2) return toolCallResponse();
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    expect(callAgentMock).toHaveBeenCalledTimes(3);
    for (const request of [requests[1], requests[2]]) {
      const text = requestText(request ?? []);
      expect(text).toContain(packedMidTurn(prompt));
      expect(countOccurrences(text, prompt)).toBe(1);
    }
  });

  it("wraps only folded rows — an ordinary user message stays verbatim", async () => {
    const { aiManager, queue, messages } = buildHarness();
    messages.push({
      id: "plain-user",
      role: "user",
      blocks: [{ type: "text", content: "plain question" }],
      timestamp: new Date().toISOString(),
    });
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: "folded note" });
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    const second = requestText(requests[1] ?? []);
    expect(second).toContain("plain question");
    expect(second).not.toContain(packedMidTurn("plain question"));
    expect(countOccurrences(second, "plain question")).toBe(1);
    expect(second).toContain(packedMidTurn("folded note"));
  });

  it("leaves the queue alone on the turn's first request — a message queued before the turn waits", async () => {
    const { aiManager, queue, messageManager } = buildHarness();
    queue.enqueue({ content: "before the turn" });
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    expect(callAgentMock).toHaveBeenCalledTimes(1);
    expect(requestText(requests[0] ?? [])).not.toContain("before the turn");
    expect(messageManager.addMidTurnFoldRows).not.toHaveBeenCalled();
    // Still queued: the turn-end path dispatches it as the next turn.
    expect(queue.getQueue().map((m) => m.content)).toEqual(["before the turn"]);
  });

  it("drains notifications before folding user messages at the same boundary", async () => {
    const { aiManager, queue, messageManager, messages } = buildHarness();
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueueNotification(NOTIFICATION_XML);
          queue.enqueue({ content: "change direction" });
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    expect(callAgentMock).toHaveBeenCalledTimes(2);
    const second = requestText(requests[1] ?? []);
    const notificationAt = second.indexOf("<task-id>bg-1</task-id>");
    const foldAt = second.indexOf(packedMidTurn("change direction"));
    expect(notificationAt).toBeGreaterThanOrEqual(0);
    expect(foldAt).toBeGreaterThan(notificationAt);

    // And in history: the notification row precedes the fold rows.
    const notificationRow = messages.findIndex((m) =>
      m.blocks.some((b) => b.type === "task_notification"),
    );
    const foldRow = messages.findIndex(
      (m) => m.additionalFields?.queueMessageId === "mq-1",
    );
    expect(notificationRow).toBeGreaterThanOrEqual(0);
    expect(foldRow).toBeGreaterThan(notificationRow);
    expect(messageManager.addMidTurnFoldRows).toHaveBeenCalledTimes(1);
  });

  it("folds every queued message at one boundary in insertion order, each with its own rows and id", async () => {
    const { aiManager, queue, messageManager } = buildHarness();
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: "first" });
          queue.enqueue({ content: "second" });
          queue.enqueue({ content: "third" });
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    const second = requestText(requests[1] ?? []);
    const firstAt = second.indexOf(packedMidTurn("first"));
    const secondAt = second.indexOf(packedMidTurn("second"));
    const thirdAt = second.indexOf(packedMidTurn("third"));
    expect(firstAt).toBeGreaterThanOrEqual(0);
    expect(secondAt).toBeGreaterThan(firstAt);
    expect(thirdAt).toBeGreaterThan(secondAt);

    expect(messageManager.addMidTurnFoldRows).toHaveBeenCalledTimes(1);
    const rows = foldedRows(messageManager);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.additionalFields?.queueMessageId)).toEqual([
      "mq-0",
      "mq-1",
      "mq-2",
    ]);
    const prompts = rows.map((row) => {
      const block = row.blocks.find((b) => b.type === "text");
      return block?.type === "text" ? block.content : null;
    });
    expect(prompts).toEqual(["first", "second", "third"]);
    // Each prompt appears once — its own wrapped row, nothing else.
    expect(countOccurrences(second, "first")).toBe(1);
    expect(countOccurrences(second, "second")).toBe(1);
    expect(countOccurrences(second, "third")).toBe(1);
    expect(queue.getQueue()).toHaveLength(0);
  });

  it("a message queued while a fold is in flight waits for the next boundary", async () => {
    const { aiManager, queue, messageManager } = buildHarness();
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: "first" });
          return toolCallResponse();
        }
        if (requests.length === 2) {
          // Arrives after the batch was taken and the request projected/committed.
          queue.enqueue({ content: "second" });
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    expect(callAgentMock).toHaveBeenCalledTimes(3);
    expect(requestText(requests[1] ?? [])).toContain(packedMidTurn("first"));
    expect(requestText(requests[1] ?? [])).not.toContain("second");
    expect(requestText(requests[2] ?? [])).toContain(packedMidTurn("second"));
    expect(messageManager.addMidTurnFoldRows).toHaveBeenCalledTimes(2);
    const secondCallRows = (messageManager.addMidTurnFoldRows.mock
      .calls[1]?.[0] ?? []) as Message[];
    expect(secondCallRows).toHaveLength(1);
    expect(secondCallRows[0]?.additionalFields).toEqual({
      queueMessageId: "mq-1",
    });
    expect(queue.getQueue()).toHaveLength(0);
  });

  it("does not fold slash, skill or bang entries — they stay queued for the turn end", async () => {
    const { aiManager, queue, messageManager } = buildHarness();
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: "/compact" });
          queue.enqueue({ content: "!ls", type: "bang" });
          queue.enqueue({ content: "/my-skill arg" });
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    expect(callAgentMock).toHaveBeenCalledTimes(2);
    const second = requestText(requests[1] ?? []);
    expect(second).not.toContain("/compact");
    expect(second).not.toContain("!ls");
    expect(second).not.toContain("/my-skill");
    expect(messageManager.addMidTurnFoldRows).not.toHaveBeenCalled();
    expect(queue.getQueue().map((m) => m.content)).toEqual([
      "/compact",
      "!ls",
      "/my-skill arg",
    ]);
  });

  it("folds the edited prompt and skips an entry cancelled before the boundary", async () => {
    const { aiManager, queue, messageManager } = buildHarness();
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: "one" });
          queue.enqueue({ content: "two" });
          queue.updateById("mq-0", { content: "one edited" });
          queue.removeById("mq-1");
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    const second = requestText(requests[1] ?? []);
    expect(second).toContain(packedMidTurn("one edited"));
    expect(second).not.toContain("two");
    const rows = foldedRows(messageManager);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.additionalFields).toEqual({ queueMessageId: "mq-0" });
    expect(countOccurrences(second, "one edited")).toBe(1);
  });

  it("keeps '@file' and '@agent:' text verbatim — the fold does not run prompt scanning", async () => {
    const { aiManager, queue, messageManager } = buildHarness();
    const prompt = "please read @src/index.ts and call @agent:foo";
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: prompt });
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    expect(requestText(requests[1] ?? [])).toContain(packedMidTurn(prompt));
    const rows = foldedRows(messageManager);
    expect(rows).toHaveLength(1);
    const block = rows[0]?.blocks.find((b) => b.type === "text");
    expect(block?.type === "text" ? block.content : null).toBe(prompt);
  });

  it("carries the entry's images on the same row and wraps only its text in the request", async () => {
    const { aiManager, queue, messageManager } = buildHarness();
    const dataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const images = [{ path: dataUrl, mimeType: "image/png" }];
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: "look at this", images });
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    const rows = foldedRows(messageManager);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.blocks.some((b) => b.type === "attachment")).toBe(false);
    const textBlock = row.blocks.find((b) => b.type === "text");
    expect(textBlock?.type === "text" ? textBlock.content : null).toBe(
      "look at this",
    );
    const imageBlock = row.blocks.find((b) => b.type === "image");
    expect(imageBlock?.type === "image" ? imageBlock.imageUrls : null).toEqual([
      dataUrl,
    ]);

    // Request: the text part is wrapped, the image part rides along as-is.
    const secondRequest = requests[1] ?? [];
    const foldedRequestRow = secondRequest.find(
      (message) =>
        Array.isArray(message.content) &&
        (message.content as Array<{ type?: string; text?: string }>).some(
          (part) =>
            part.type === "text" && part.text === packedMidTurn("look at this"),
        ),
    );
    expect(foldedRequestRow).toBeDefined();
    const parts = foldedRequestRow?.content as Array<{
      type?: string;
      text?: string;
      image_url?: { url?: string };
    }>;
    expect(
      parts.some(
        (part) => part.type === "image_url" && part.image_url?.url === dataUrl,
      ),
    ).toBe(true);
    expect(countOccurrences(requestText(secondRequest), "look at this")).toBe(
      1,
    );
  });

  it("keeps the queue id out of the request sent to the model", async () => {
    const { aiManager, queue } = buildHarness();
    const requests: RequestMessages[] = [];

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: "trace me" });
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    expect(JSON.stringify(requests[1] ?? [])).not.toContain("queueMessageId");
  });

  it("puts the batch back at the head of the queue when the turn is aborted before the request goes out", async () => {
    const { aiManager, queue, messageManager, messages } = buildHarness();
    const requests: RequestMessages[] = [];
    let armed = false;

    // Simulate an abort landing after the fold was taken but before the
    // request went out: the take emptied the queue, so the first getMessages
    // afterwards is the projection read for that very request.
    messageManager.getMessages.mockImplementation(() => {
      if (armed && queue.getQueue().length === 0) {
        armed = false;
        queue.enqueue({ content: "later" });
        aiManager.abortAIMessage();
      }
      return messages;
    });

    callAgentMock.mockImplementation(
      (options: { messages: RequestMessages; abortSignal?: AbortSignal }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: "first" });
          armed = true;
          return toolCallResponse();
        }
        if (options.abortSignal?.aborted) {
          return Promise.reject(new Error("The operation was aborted"));
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    // Consumed nothing: the batch is back in front of what queued meanwhile,
    // in its original order, and no row reached the history.
    expect(messageManager.addMidTurnFoldRows).not.toHaveBeenCalled();
    expect(queue.getQueue().map((m) => m.id)).toEqual(["mq-0", "mq-1"]);
    expect(queue.getQueue().map((m) => m.content)).toEqual(["first", "later"]);
    expect(
      messages.some((m) =>
        m.blocks.some((b) => b.type === "text" && b.content === "first"),
      ),
    ).toBe(false);
  });

  it("puts the batch back when the request cannot be prepared (error before commit)", async () => {
    const { aiManager, queue, messageManager, messages } = buildHarness();
    const requests: RequestMessages[] = [];
    let armed = false;

    messageManager.getMessages.mockImplementation(() => {
      if (armed && queue.getQueue().length === 0) {
        armed = false;
        throw new Error("cannot prepare request");
      }
      return messages;
    });

    callAgentMock.mockImplementation(
      async (options: { messages: RequestMessages }) => {
        requests.push(options.messages);
        if (requests.length === 1) {
          queue.enqueue({ content: "first" });
          armed = true;
          return toolCallResponse();
        }
        return textResponse();
      },
    );

    await aiManager.sendAIMessage();

    expect(callAgentMock).toHaveBeenCalledTimes(1);
    expect(messageManager.addMidTurnFoldRows).not.toHaveBeenCalled();
    expect(queue.getQueue().map((m) => m.content)).toEqual(["first"]);
    expect(
      messages.some((m) =>
        m.blocks.some((b) => b.type === "text" && b.content === "first"),
      ),
    ).toBe(false);
  });
});
