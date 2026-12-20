/**
 * Notification payload shapes for the daemon protocol (`lewis --daemon <socket>`).
 *
 * `AgentBridge` puts the agent's callbacks straight onto the wire, so every
 * frame it emits is built from this table: a method name and the fields of its
 * payload are defined once.
 *
 * Explicit picks rather than spreads: a field added to an SDK callback does not
 * silently join the wire.
 */

import type {
  AgentCallbacks,
  BackgroundTask,
  BackgroundTaskSummary,
  McpServerStatus,
  NoticeLevel,
  NoticeScope,
  PermissionMode,
  QueuedMessage,
  Task,
  ToolBlockUpdateCallbackParams,
  ToolPermissionContext,
} from "../core/index.js";
import { toolBlockUpdateForUi } from "./uiPayload.js";

/**
 * A content delta exactly as the SDK callback hands it over — derived rather
 * than re-declared, so a field added there cannot leave this table describing
 * a shape the agent does not produce.
 */
type StreamDelta = Parameters<
  NonNullable<AgentCallbacks["onAssistantContentUpdated"]>
>[0];

/**
 * Context-window usage as the percentage the ring renders: `used / window`.
 *
 * Same denominator as the `/context` panel's `usedPercent`, so the ring and the panel can never
 * disagree about one session — one of those two numbers being 57% while the
 * other said 47% is exactly what this split fixes. The cost is that the ring
 * tops out below 100 in practice: auto-compaction fires at 83.5% of a 200k
 * window. 0 when the cap is unknown.
 */
export function ringPercentOf(tokens: number, contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return Math.min(100, Math.round((tokens / contextWindow) * 100));
}

/** The shapes the bridge puts on the wire, keyed by the method they ride under. */
export const wireShapes = {
  /**
   * A pure-delta frame carries the delta and nothing else — no accumulated
   * value, so a notification's size is independent of how long the stream has
   * been running. Each callback chunk is pushed as its own frame (no
   * coalescing).
   */
  assistantContentUpdated: (params: StreamDelta) => ({
    messageId: params.messageId,
    chunk: params.chunk,
    stage: params.stage,
  }),

  /**
   * `streaming` frames carry only the delta (`parametersChunk`), while
   * `start` / `running` (one-time snapshots) and `end` (the authoritative
   * full value) keep `parameters`.
   *
   * `images` is cut on every stage: tool pictures are base64 that no bridge
   * client renders, and one of them can be larger than a frame should be.
   */
  toolBlockUpdated: (params: ToolBlockUpdateCallbackParams) => {
    const trimmed = toolBlockUpdateForUi(params);
    if (trimmed.stage !== "streaming") return trimmed;
    const { parameters, ...rest } = trimmed;
    return rest;
  },

  /** A notice line as the callback gave it; `scope` is omitted when absent. */
  noticeAdded: (notice: {
    level: NoticeLevel;
    content: string;
    scope?: NoticeScope;
  }) => ({
    level: notice.level,
    content: notice.content,
    ...(notice.scope === undefined ? {} : { scope: notice.scope }),
  }),

  assistantMessageDiscarded: (messageId: string) => ({ messageId }),

  loadingChange: (loading: boolean, latestTotalTokens?: number) => ({
    loading,
    ...(latestTotalTokens === undefined ? {} : { latestTotalTokens }),
  }),

  compactionStateChange: (isCompacting: boolean) => ({ isCompacting }),

  assistantReasoningUpdated: (params: StreamDelta) => ({
    messageId: params.messageId,
    chunk: params.chunk,
    stage: params.stage,
  }),

  commandRunningChange: (running: boolean) => ({ running }),

  queuedMessagesChange: (messages: QueuedMessage[]) => ({ messages }),

  tasksChange: (tasks: Task[]) => ({ tasks }),

  permissionModeChange: (mode: PermissionMode) => ({ mode }),

  mcpServersChange: (servers: McpServerStatus[]) => ({ servers }),

  workdirChange: (workdir: string) => ({ workdir }),

  workspaceRootChange: (workspaceRoot: string) => ({ workspaceRoot }),

  permissionRequest: (requestId: string, context: ToolPermissionContext) => ({
    requestId,
    context,
  }),

  permissionResolved: (requestId: string) => ({ requestId }),

  compactionContentUpdate: (content: string) => ({ content }),

  planFileUpdated: (content: string) => ({ content }),

  contextUsage: (latestTotalTokens: number, contextWindow: number) => ({
    percent: ringPercentOf(latestTotalTokens, contextWindow),
    tokens: latestTotalTokens,
    window: contextWindow,
  }),

  btwContent: (params: {
    question: string;
    requestId?: string;
    content: string;
    type: "content" | "thinking";
  }) => ({
    question: params.question,
    ...(params.requestId === undefined ? {} : { requestId: params.requestId }),
    content: params.content,
    type: params.type,
  }),

  startupStage: (stage: string) => ({ stage }),

  hostNotice: (notice: { kind: string; message: string }) => ({
    kind: notice.kind,
    message: notice.message,
  }),

  messagesChangeSignal: () => ({}),
} as const;

/**
 * A background task (shell / subagent / workflow) as it may travel: the
 * serializable half of `BackgroundTask`.
 *
 * A shape, hence this table's business — the bridge reads the list off the agent
 * on every snapshot (`getSessionInfo`) and every `backgroundTasksChange` push.
 * The fields dropped here are the reasons it exists: `process` (a `ChildProcess`)
 * and `onStop` (a function) cannot go over the wire, and the full
 * `stdout`/`stderr` are not shipped per task.
 */
export function toBackgroundTaskSummaries(
  tasks: BackgroundTask[],
): BackgroundTaskSummary[] {
  return tasks.map((task) => ({
    id: task.id,
    type: task.type,
    status: task.status,
    startTime: task.startTime,
    endTime: task.endTime,
    command: task.command,
    description: task.description,
    exitCode: task.exitCode,
    runtime: task.runtime,
    outputPath: task.outputPath,
  }));
}
