import { describe, it, expect, vi, beforeEach } from "vitest";
import * as path from "node:path";
import fsPromises from "node:fs/promises";
import { MessageManager } from "@core/managers/messageManager.js";
import { createAttachmentBlock } from "@core/utils/attachmentBlocks.js";
import { Container } from "@core/utils/container.js";
import type { Message } from "@core/types/messaging.js";

vi.mock("fs/promises", () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  readFile: vi.fn(),
}));

vi.mock("node:fs/promises");

vi.mock("@core/services/session.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    createSession: vi.fn().mockResolvedValue(undefined),
    appendMessages: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@core/services/memory.js", () => ({
  getCombinedMemoryContent: vi.fn().mockResolvedValue("base memory"),
}));

// Simulate Windows' case-folding comparison key on Linux: a raw path and its
// normalized key must land on the same loadedNestedMemoryPaths entry, or a
// restored nested_memory attachment gets injected again after restart/compact.
vi.mock("@core/utils/worktreePaths.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@core/utils/worktreePaths.js")>();
  return {
    ...actual,
    normalizePathForComparison: (p: string) =>
      actual.normalizePathForComparison(p).toLowerCase(),
  };
});

const workdir = "/test/workdir";

function makeManager(extra?: Record<string, unknown>): MessageManager {
  const container = new Container();
  container.register("MemoryService", {
    getCombinedMemoryContent: vi.fn().mockResolvedValue("base memory"),
  } as unknown as Record<string, unknown>);
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      container.register(key, value as Record<string, unknown>);
    }
  }
  return new MessageManager(container, { callbacks: {}, workdir });
}

function sessionData(messages: Message[]) {
  return {
    id: "session-restore",
    messages,
    metadata: {
      workdir,
      lastActiveAt: "2026-01-01T00:00:00.000Z",
      latestTotalTokens: 0,
    },
  };
}

describe("MessageManager attachments", () => {
  const workdirResolved = path.resolve(workdir);
  const memoryFile = path.join(workdirResolved, "packages/foo/AGENTS.md");

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fsPromises.readFile).mockImplementation(async (filePath) => {
      if (String(filePath) === memoryFile) {
        return "foo conventions" as unknown as Awaited<
          ReturnType<typeof fsPromises.readFile>
        >;
      }
      throw Object.assign(new Error("ENOENT: " + String(filePath)), {
        code: "ENOENT",
      });
    });
  });

  it("stores an attachment as a hidden meta user message", () => {
    const mm = makeManager();
    const id = mm.addAttachmentMessage(
      "rule",
      { ruleId: "r1", content: "Rule body" },
      "rendered rule",
    );

    const message = mm.getMessages()[0];
    expect(message.id).toBe(id);
    expect(message.role).toBe("user");
    expect(message.isMeta).toBe(true);
    expect(message.blocks[0]).toMatchObject({
      type: "attachment",
      kind: "rule",
      payload: { ruleId: "r1", content: "Rule body" },
      rendered: "rendered rule",
    });
  });

  it("dedupes by kind and structurally equal payload, ignoring key order", () => {
    const mm = makeManager();

    expect(
      mm.addAttachmentMessageIfAbsent(
        "environment",
        { snapshot: { a: 1, b: 2 } },
        "first",
      ),
    ).toBe(true);
    expect(
      mm.addAttachmentMessageIfAbsent(
        "environment",
        { snapshot: { b: 2, a: 1 } },
        "second",
      ),
    ).toBe(false);
    expect(mm.getMessages()).toHaveLength(1);

    expect(
      mm.addAttachmentMessageIfAbsent(
        "environment",
        { snapshot: { a: 1, b: 3 } },
        "changed",
      ),
    ).toBe(true);
    expect(mm.getMessages()).toHaveLength(2);
  });

  it("re-injects an attachment after compaction folds the old copy away", async () => {
    const mm = makeManager();
    expect(
      mm.addAttachmentMessageIfAbsent(
        "hook_additional_context",
        { hookName: "SessionStart", hookEvent: "SessionStart", content: "notes" },
        "rendered",
      ),
    ).toBe(true);
    mm.addUserMessage({ content: "first question" });
    mm.addAssistantMessage("first answer");
    mm.addUserMessage({ content: "second question" });
    mm.addAssistantMessage("second answer");

    await mm.compactMessagesAndUpdateSession("summary");

    expect(mm.getMessages()[0].blocks[0]).toMatchObject({ type: "compact" });
    expect(mm.getMessages().some((m) => m.blocks.some((b) => b.type === "attachment"))).toBe(
      false,
    );
    expect(
      mm.addAttachmentMessageIfAbsent(
        "hook_additional_context",
        { hookName: "SessionStart", hookEvent: "SessionStart", content: "notes" },
        "rendered",
      ),
    ).toBe(true);
  });

  it("keeps deduping an attachment that survives compaction in a retained round", async () => {
    const mm = makeManager();
    mm.addUserMessage({ content: "first question" });
    mm.addAssistantMessage("first answer");
    mm.addUserMessage({ content: "second question" });
    mm.addAssistantMessage("second answer");
    mm.addAttachmentMessage(
      "hook_additional_context",
      { hookName: "SessionStart", hookEvent: "SessionStart", content: "notes" },
      "rendered",
    );

    await mm.compactMessagesAndUpdateSession("summary");

    expect(mm.getMessages().some((m) => m.blocks.some((b) => b.type === "attachment"))).toBe(
      true,
    );
    expect(
      mm.addAttachmentMessageIfAbsent(
        "hook_additional_context",
        { hookName: "SessionStart", hookEvent: "SessionStart", content: "notes" },
        "rendered",
      ),
    ).toBe(false);
  });

  it("rebuilds loaded rule ids from restored rule attachments", () => {
    const mm = makeManager({
      MemoryRuleManager: {
        getActiveRulesSplit: vi.fn().mockReturnValue({
          unconditional: [],
          conditional: [
            { id: "r1", content: "Rule one" },
            { id: "r2", content: "Rule two" },
          ],
        }),
      },
    });
    mm.initializeFromSession(
      sessionData([
        {
          id: "m-rule",
          role: "user",
          isMeta: true,
          timestamp: "2026-01-01T00:00:00.000Z",
          blocks: [
            createAttachmentBlock(
              "rule",
              { ruleId: "r1", content: "Rule one" },
              "rendered rule",
            ),
          ],
        },
      ]),
    );

    mm.triggerFileRead("src/index.ts");
    expect(mm.processTriggeredRules().map((rule) => rule.id)).toEqual(["r2"]);
  });

  it("rebuilds loaded rule ids after compaction and re-injects a folded rule", async () => {
    const mm = makeManager({
      MemoryRuleManager: {
        getActiveRulesSplit: vi.fn().mockReturnValue({
          unconditional: [],
          conditional: [
            { id: "r1", content: "Rule one" },
            { id: "r2", content: "Rule two" },
          ],
        }),
      },
    });
    mm.triggerFileRead("src/index.ts");
    expect(mm.processTriggeredRules().map((rule) => rule.id)).toEqual(["r1", "r2"]);
    mm.addAttachmentMessage(
      "rule",
      { ruleId: "r1", content: "Rule one" },
      "rendered rule",
    );
    mm.addUserMessage({ content: "q1" });
    mm.addAssistantMessage("a1");
    mm.addUserMessage({ content: "q2" });
    mm.addAssistantMessage("a2");

    await mm.compactMessagesAndUpdateSession("summary");

    mm.triggerFileRead("src/index.ts");
    expect(mm.processTriggeredRules().map((rule) => rule.id)).toEqual(["r1", "r2"]);
  });

  it("keeps a rule attachment that survives compaction marked as loaded", async () => {
    const mm = makeManager({
      MemoryRuleManager: {
        getActiveRulesSplit: vi.fn().mockReturnValue({
          unconditional: [],
          conditional: [
            { id: "r1", content: "Rule one" },
            { id: "r2", content: "Rule two" },
          ],
        }),
      },
    });
    mm.addUserMessage({ content: "q1" });
    mm.addAssistantMessage("a1");
    mm.addUserMessage({ content: "q2" });
    mm.addAssistantMessage("a2");
    mm.addAttachmentMessage(
      "rule",
      { ruleId: "r1", content: "Rule one" },
      "rendered rule",
    );

    await mm.compactMessagesAndUpdateSession("summary");

    mm.triggerFileRead("src/index.ts");
    expect(mm.processTriggeredRules().map((rule) => rule.id)).toEqual(["r2"]);
  });

  it("rebuilds loaded nested memory paths from restored attachments", async () => {
    const mm = makeManager();
    mm.initializeFromSession(
      sessionData([
        {
          id: "m-nested",
          role: "user",
          isMeta: true,
          timestamp: "2026-01-01T00:00:00.000Z",
          blocks: [
            createAttachmentBlock(
              "nested_memory",
              { path: memoryFile, content: "foo conventions" },
              "rendered memory",
            ),
          ],
        },
      ]),
    );

    mm.triggerNestedMemory("packages/foo/src/a.ts");
    expect(await mm.collectNestedMemoryFiles()).toEqual([]);
  });

  it("rebuilds nested memory dedup keys through normalizePathForComparison (Windows case folding)", async () => {
    const mm = makeManager();
    mm.initializeFromSession(
      sessionData([
        {
          id: "m-nested-case",
          role: "user",
          isMeta: true,
          timestamp: "2026-01-01T00:00:00.000Z",
          blocks: [
            createAttachmentBlock(
              "nested_memory",
              { path: memoryFile.toUpperCase(), content: "foo conventions" },
              "rendered memory",
            ),
          ],
        },
      ]),
    );

    mm.triggerNestedMemory("packages/foo/src/a.ts");
    expect(await mm.collectNestedMemoryFiles()).toEqual([]);
  });

  it("re-injects nested memory after compaction drops its attachment", async () => {
    const mm = makeManager();
    mm.addAttachmentMessage(
      "nested_memory",
      { path: memoryFile, content: "foo conventions" },
      "rendered memory",
    );
    mm.addUserMessage({ content: "q1" });
    mm.addAssistantMessage("a1");
    mm.addUserMessage({ content: "q2" });
    mm.addAssistantMessage("a2");

    await mm.compactMessagesAndUpdateSession("summary");

    mm.triggerNestedMemory("packages/foo/src/a.ts");
    expect(await mm.collectNestedMemoryFiles()).toEqual([
      { path: memoryFile, content: "foo conventions" },
    ]);
  });

  it("keeps deduping nested memory whose attachment survives compaction", async () => {
    const mm = makeManager();
    mm.addUserMessage({ content: "q1" });
    mm.addAssistantMessage("a1");
    mm.addUserMessage({ content: "q2" });
    mm.addAssistantMessage("a2");
    mm.addAttachmentMessage(
      "nested_memory",
      { path: memoryFile, content: "foo conventions" },
      "rendered memory",
    );

    await mm.compactMessagesAndUpdateSession("summary");

    mm.triggerNestedMemory("packages/foo/src/b.ts");
    expect(await mm.collectNestedMemoryFiles()).toEqual([]);
  });

  it("ignores restored attachment payloads without a rule id", () => {
    const mm = makeManager({
      MemoryRuleManager: {
        getActiveRulesSplit: vi.fn().mockReturnValue({
          unconditional: [],
          conditional: [{ id: "r1", content: "Rule one" }],
        }),
      },
    });
    mm.initializeFromSession(
      sessionData([
        {
          id: "m-bad",
          role: "user",
          isMeta: true,
          timestamp: "2026-01-01T00:00:00.000Z",
          blocks: [
            {
              type: "attachment",
              attachmentId: "att-bad",
              kind: "rule",
              payload: null,
              rendered: "x",
            } as unknown as Message["blocks"][number],
          ],
        },
      ]),
    );

    mm.triggerFileRead("src/index.ts");
    expect(mm.processTriggeredRules().map((rule) => rule.id)).toEqual(["r1"]);
  });
});
