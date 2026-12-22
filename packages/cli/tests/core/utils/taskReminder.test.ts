import { describe, it, expect } from "vitest";
import {
  getTaskReminderTurnCounts,
  buildTaskReminderText,
  maybeInjectTaskReminder,
  renderTaskReminderPayload,
  TASK_REMINDER_CONFIG,
} from "@core/utils/taskReminder.js";
import { createAttachmentBlock } from "@core/utils/attachmentBlocks.js";
import type {
  Message,
  MessageBlock,
  ToolBlock,
} from "@core/types/messaging.js";
import type { Task } from "@core/types/tasks.js";
import { REPL_TOOL_NAME } from "@core/constants/tools.js";

function makeAssistantMessage(
  opts: { blocks?: MessageBlock[]; isMeta?: boolean } = {},
): Message {
  return {
    id: `msg-${Math.random().toString(36).slice(2)}`,
    role: "assistant",
    blocks: opts.blocks ?? [{ type: "text", content: "response" }],
    timestamp: new Date().toISOString(),
    isMeta: opts.isMeta,
  };
}

function makeReminderMessage(tasks: Array<{ id: string; status: string; subject: string }> = []): Message {
  const payload = { tasks };
  return {
    id: "reminder",
    role: "user",
    timestamp: new Date().toISOString(),
    isMeta: true,
    blocks: [
      createAttachmentBlock("task_reminder", payload, "reminder body"),
    ],
  };
}

function makeToolBlock(name: string): ToolBlock {
  return {
    type: "tool",
    name,
    stage: "end",
    success: true,
  };
}

/**
 * A deferred task tool leaves no block of its own — its name rides on the `REPL`
 * block that carried it (`ToolBlock.nestedToolCalls`).
 */
function makeReplBlock(nestedToolCalls: string[]): ToolBlock {
  return {
    type: "tool",
    name: REPL_TOOL_NAME,
    stage: "end",
    success: true,
    nestedToolCalls,
  };
}

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    subject: "Test task",
    description: "Test description",
    status: "pending",
    blocks: [],
    blockedBy: [],
    metadata: {},
    ...overrides,
  };
}

describe("getTaskReminderTurnCounts", () => {
  it("returns 0 for task management when TaskCreate used in most recent message", () => {
    const messages: Message[] = [
      makeAssistantMessage(),
      makeAssistantMessage(),
      makeAssistantMessage(),
      makeAssistantMessage(),
      makeAssistantMessage({
        blocks: [{ type: "text", content: "ok" }, makeToolBlock("TaskCreate")],
      }),
    ];

    const result = getTaskReminderTurnCounts(messages);
    expect(result.turnsSinceLastTaskManagement).toBe(0);
  });

  it("counts 15 turns since last task management when no task tools used", () => {
    const messages: Message[] = Array.from({ length: 15 }, () =>
      makeAssistantMessage(),
    );

    const result = getTaskReminderTurnCounts(messages);
    expect(result.turnsSinceLastTaskManagement).toBe(15);
  });

  it("treats a task tool called inside the REPL as a task-management write", () => {
    // A deferred task tool is absent from `tools[]`, so its call shows up as a
    // name on the REPL block instead of a block of its own. Reading only the
    // block name would keep counting right after an update.
    const messages: Message[] = [
      makeAssistantMessage(),
      makeAssistantMessage(),
      makeAssistantMessage({ blocks: [makeReplBlock(["TaskUpdate"])] }),
    ];

    expect(
      getTaskReminderTurnCounts(messages).turnsSinceLastTaskManagement,
    ).toBe(0);
  });

  it("still ignores read-only task tools called inside the REPL", () => {
    const messages: Message[] = [
      makeAssistantMessage(),
      makeAssistantMessage({
        blocks: [makeReplBlock(["TaskList", "TaskGet"])],
      }),
    ];

    expect(
      getTaskReminderTurnCounts(messages).turnsSinceLastTaskManagement,
    ).toBe(2);
  });

  it("counts turns since last reminder marker correctly", () => {
    // 15 assistant messages with user messages interspersed
    // Put a reminder marker in a user message 5 assistant turns from the end
    const messages: Message[] = [];
    for (let i = 0; i < 15; i++) {
      messages.push(makeAssistantMessage());
      if (i === 9) {
        // After 10th assistant msg (index 9), before 11th
        // From the end: assistant turns at indices 14,13,12,11,10 = 5 turns
        // then we hit this user message with the marker
        messages.push(makeReminderMessage());
      }
    }

    const result = getTaskReminderTurnCounts(messages);
    expect(result.turnsSinceLastReminder).toBe(5);
  });

  it("handles empty messages array", () => {
    const result = getTaskReminderTurnCounts([]);
    expect(result.turnsSinceLastTaskManagement).toBe(0);
    expect(result.turnsSinceLastReminder).toBe(0);
  });

  it("ignores meta assistant messages", () => {
    const messages: Message[] = [
      makeAssistantMessage({ isMeta: true }),
      makeAssistantMessage({ isMeta: true }),
      makeAssistantMessage(),
    ];

    const result = getTaskReminderTurnCounts(messages);
    // Only 1 qualifying assistant turn
    expect(result.turnsSinceLastTaskManagement).toBe(1);
  });

  it("ignores reasoning-only assistant messages", () => {
    const messages: Message[] = [
      makeAssistantMessage({
        blocks: [{ type: "reasoning", content: "thinking" }],
      }),
      makeAssistantMessage(),
    ];

    const result = getTaskReminderTurnCounts(messages);
    // Only 1 qualifying assistant turn (the reasoning-only one doesn't count)
    expect(result.turnsSinceLastTaskManagement).toBe(1);
  });

  it("finds task tool in earlier message", () => {
    const messages: Message[] = [
      makeAssistantMessage({
        blocks: [{ type: "text", content: "ok" }, makeToolBlock("TaskUpdate")],
      }),
      makeAssistantMessage(),
      makeAssistantMessage(),
      makeAssistantMessage(),
    ];

    const result = getTaskReminderTurnCounts(messages);
    // TaskUpdate is in the earliest message; 3 assistant turns after it
    expect(result.turnsSinceLastTaskManagement).toBe(3);
  });

  it("TaskList and TaskGet do NOT reset the management counter", () => {
    const messages: Message[] = [
      makeAssistantMessage({
        blocks: [{ type: "text", content: "ok" }, makeToolBlock("TaskList")],
      }),
      makeAssistantMessage({
        blocks: [{ type: "text", content: "ok" }, makeToolBlock("TaskGet")],
      }),
      makeAssistantMessage(),
    ];

    const result = getTaskReminderTurnCounts(messages);
    // TaskList and TaskGet are read-only; counter should count all 3 turns
    expect(result.turnsSinceLastTaskManagement).toBe(3);
  });
});

describe("buildTaskReminderText", () => {
  it("includes current task list content", () => {
    const tasks = [
      makeTask({ id: "1", subject: "Fix auth bug", status: "pending" }),
      makeTask({ id: "2", subject: "Add tests", status: "in_progress" }),
      makeTask({ id: "3", subject: "Update docs", status: "completed" }),
    ];

    const text = buildTaskReminderText(tasks);
    expect(text).not.toContain("<!--");
    expect(text).toContain("task tools haven't been used recently");
    expect(text).toContain("never mention this reminder to the user");
    expect(text).toContain("Here are the existing tasks:");
    expect(text).toContain("#1 [pending] Fix auth bug");
    expect(text).toContain("#2 [in_progress] Add tests");
    expect(text).toContain("#3 [completed] Update docs");
    expect(text).toContain("gentle reminder");
  });

  it("handles empty task list", () => {
    const text = buildTaskReminderText([]);
    expect(text).not.toContain("<!--");
    expect(text).toContain("task tools haven't been used recently");
    expect(text).not.toContain("Here are the existing tasks:");
    expect(text).not.toContain("currently empty");
  });

  it("empty task list reminder does not include task listing", () => {
    const text = buildTaskReminderText([]);
    expect(text).not.toContain("Here are the existing tasks");
    expect(text).not.toContain("currently empty");
    expect(text).not.toContain("<!--");
    expect(text).toContain("task tools haven't been used recently");
  });
});

describe("task reminder attachments", () => {
  it("counts from an attachment and resets once compaction drops it", () => {
    const messages: Message[] = Array.from({ length: 10 }, () =>
      makeAssistantMessage(),
    );
    messages.push(makeReminderMessage());
    Array.from({ length: 4 }, () => messages.push(makeAssistantMessage()));

    expect(getTaskReminderTurnCounts(messages).turnsSinceLastReminder).toBe(4);

    const compacted: Message[] = [
      {
        id: "compact",
        role: "assistant",
        timestamp: new Date().toISOString(),
        blocks: [{ type: "compact", content: "Summary" }],
      },
      ...Array.from({ length: 4 }, () => makeAssistantMessage()),
    ];
    // With the reminder attachment gone after compaction, the counter falls back
    // to all qualifying assistant turns rather than staying pinned.
    expect(
      getTaskReminderTurnCounts(compacted).turnsSinceLastReminder,
    ).toBe(5);
  });

  it("renderer fallback rejects malformed payloads", () => {
    expect(renderTaskReminderPayload(null)).toBeNull();
    expect(renderTaskReminderPayload({ tasks: [{ id: "1" }] })).toBeNull();
    expect(renderTaskReminderPayload({ tasks: "bad" })).toBeNull();
  });
});

describe("maybeInjectTaskReminder", () => {
  it("returns reminder text when thresholds are met", () => {
    const turnCounts = {
      turnsSinceLastTaskManagement: TASK_REMINDER_CONFIG.TURNS_SINCE_WRITE,
      turnsSinceLastReminder: TASK_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS,
    };
    const tasks = [
      makeTask({ id: "1", subject: "Do something", status: "pending" }),
    ];

    const result = maybeInjectTaskReminder(turnCounts, tasks);

    expect(result).not.toBeNull();
    expect(result!.rendered).toContain("#1 [pending] Do something");
    expect(result!.rendered).not.toContain("<!--");
    expect(result!.kind).toBe("task_reminder");
    expect(result!.payload).toEqual({
      tasks: [{ id: "1", status: "pending", subject: "Do something" }],
    });
    // Task reminders are not wrapped in a system-reminder.
    expect(result!.rendered).not.toContain("<system-reminder>");
    expect(renderTaskReminderPayload(result!.payload)).toBe(result!.rendered);
  });

  it("returns null when turnsSinceLastTaskManagement is below threshold", () => {
    const turnCounts = {
      turnsSinceLastTaskManagement: TASK_REMINDER_CONFIG.TURNS_SINCE_WRITE - 1,
      turnsSinceLastReminder: TASK_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS,
    };

    const result = maybeInjectTaskReminder(turnCounts, []);
    expect(result).toBeNull();
  });

  it("returns null when turnsSinceLastReminder is below threshold", () => {
    const turnCounts = {
      turnsSinceLastTaskManagement: TASK_REMINDER_CONFIG.TURNS_SINCE_WRITE,
      turnsSinceLastReminder: TASK_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS - 1,
    };

    const result = maybeInjectTaskReminder(turnCounts, []);
    expect(result).toBeNull();
  });

  it("returns null when both thresholds are below", () => {
    const turnCounts = {
      turnsSinceLastTaskManagement: 0,
      turnsSinceLastReminder: 0,
    };

    const result = maybeInjectTaskReminder(turnCounts, []);
    expect(result).toBeNull();
  });
});
