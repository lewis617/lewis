import type {
  AttachmentDraft,
  Message,
  MessageBlock,
} from "../types/messaging.js";
import type { Task, TaskStatus } from "../types/tasks.js";
import { isAttachmentBlock } from "./attachmentBlocks.js";

export const TASK_REMINDER_CONFIG = {
  TURNS_SINCE_WRITE: 10,
  TURNS_BETWEEN_REMINDERS: 10,
};

const TASK_MANAGEMENT_TOOLS = new Set(["TaskCreate", "TaskUpdate"]);

export interface TaskReminderEntry {
  id: string;
  status: TaskStatus;
  subject: string;
}

export interface TaskReminderPayload {
  tasks: TaskReminderEntry[];
}

export type TaskReminderDraft = AttachmentDraft<
  "task_reminder",
  TaskReminderPayload
>;

const REMINDER_BODY =
  "The task tools haven't been used recently. If you're working on tasks that would benefit from tracking progress, consider using TaskCreate to add new tasks and TaskUpdate to update task status (set to in_progress when starting, completed when done). Also consider cleaning the task list if it has become stale. Only use these if you are working on the current work. This is just a gentle reminder - ignore if not applicable. Make sure that you never mention this reminder to the user";

const TASK_STATUSES = new Set<TaskStatus>([
  "pending",
  "in_progress",
  "completed",
  "deleted",
]);

/** Whether this block is a task-management write (flat or nested in REPL). */
function isTaskManagementWrite(block: MessageBlock): boolean {
  if (block.type !== "tool") return false;
  if (block.name && TASK_MANAGEMENT_TOOLS.has(block.name)) return true;
  return (block.nestedToolCalls ?? []).some((name) =>
    TASK_MANAGEMENT_TOOLS.has(name),
  );
}

function isQualifyingAssistantMessage(message: Message): boolean {
  if (message.role !== "assistant") return false;
  if (message.isMeta) return false;
  return message.blocks.some((block) => block.type !== "reasoning");
}

export function getTaskReminderTurnCounts(messages: Message[]): {
  turnsSinceLastTaskManagement: number;
  turnsSinceLastReminder: number;
} {
  let assistantTurnCount = 0;
  let turnsSinceLastTaskManagement: number | undefined;
  let turnsSinceLastReminder: number | undefined;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];

    for (const block of message.blocks) {
      if (
        turnsSinceLastTaskManagement === undefined &&
        isTaskManagementWrite(block)
      ) {
        turnsSinceLastTaskManagement = assistantTurnCount;
      }
      if (
        turnsSinceLastReminder === undefined &&
        isAttachmentBlock(block, "task_reminder")
      ) {
        turnsSinceLastReminder = assistantTurnCount;
      }
    }

    if (isQualifyingAssistantMessage(message)) {
      assistantTurnCount++;
    }
  }

  return {
    turnsSinceLastTaskManagement:
      turnsSinceLastTaskManagement ?? assistantTurnCount,
    turnsSinceLastReminder: turnsSinceLastReminder ?? assistantTurnCount,
  };
}

function renderBody(tasks: readonly TaskReminderEntry[]): string {
  let text = REMINDER_BODY;
  if (tasks.length > 0) {
    text += "\n\nHere are the existing tasks:\n";
    for (const task of tasks) {
      text += "#" + task.id + " [" + task.status + "] " + task.subject + "\n";
    }
  }
  return text;
}

function parsePayload(value: unknown): TaskReminderPayload | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as { tasks?: unknown };
  if (!Array.isArray(candidate.tasks)) return null;
  const tasks: TaskReminderEntry[] = [];
  for (const entry of candidate.tasks) {
    if (typeof entry !== "object" || entry === null) return null;
    const task = entry as { id?: unknown; status?: unknown; subject?: unknown };
    if (
      typeof task.id !== "string" ||
      typeof task.subject !== "string" ||
      typeof task.status !== "string" ||
      !TASK_STATUSES.has(task.status as TaskStatus)
    ) {
      return null;
    }
    tasks.push({
      id: task.id,
      status: task.status as TaskStatus,
      subject: task.subject,
    });
  }
  return { tasks };
}

/** Renderer fallback for a stored task_reminder attachment. */
export function renderTaskReminderPayload(payload: unknown): string | null {
  const parsed = parsePayload(payload);
  if (!parsed) return null;
  return renderBody(parsed.tasks);
}

export function buildTaskReminderText(tasks: Task[]): string {
  return renderBody(
    tasks.map((task) => ({
      id: task.id,
      status: task.status,
      subject: task.subject,
    })),
  );
}

export function buildTaskReminderDraft(tasks: Task[]): TaskReminderDraft {
  const payload: TaskReminderPayload = {
    tasks: tasks.map((task) => ({
      id: task.id,
      status: task.status,
      subject: task.subject,
    })),
  };
  return {
    kind: "task_reminder",
    payload,
    rendered: renderBody(payload.tasks),
  };
}

export function maybeInjectTaskReminder(
  turnCounts: {
    turnsSinceLastTaskManagement: number;
    turnsSinceLastReminder: number;
  },
  tasks: Task[],
): TaskReminderDraft | null {
  if (
    turnCounts.turnsSinceLastTaskManagement <
    TASK_REMINDER_CONFIG.TURNS_SINCE_WRITE
  ) {
    return null;
  }
  if (
    turnCounts.turnsSinceLastReminder <
    TASK_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS
  ) {
    return null;
  }

  return buildTaskReminderDraft(tasks);
}
