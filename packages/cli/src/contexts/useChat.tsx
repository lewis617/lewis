import React, {
  createContext,
  useContext,
  useCallback,
  useMemo,
  useReducer,
  useRef,
  useEffect,
  useState,
} from "react";
import { useInput, useStdout } from "ink";
import { useAppConfig } from "./useAppConfig.js";
import type {
  Message,
  MessageBlock,
  McpServerStatus,
  McpOAuthClearResult,
  BackgroundTask,
  Task,
  SlashCommand,
  SubagentConfiguration,
  SkillMetadata,
  HookEventConfig,
  PermissionDecision,
  PermissionMode,
  QueuedMessage,
  WorkflowRun,
  ToolBlockUpdateCallbackParams,
  RewindCheckpoint,
  TranscriptExportStats,
} from "../core/index.js";
import {
  Agent,
  AgentCallbacks,
  type ToolPermissionContext,
  type WorktreeSession,
  OPERATION_CANCELLED_BY_USER,
  extractLatestTotalTokens,
  PLUGIN_CHANGE_PENDING_MESSAGE,
  PLUGIN_RELOADED_MESSAGE,
  readCliSettings,
  onHostNotice,
  buildExportFilename,
  describeTranscriptUnavailable,
  ensureTxtExtension,
  TranscriptUnavailableError,
} from "../core/index.js";
import { isFocusViewMode } from "../core/constants/index.js";
import { logger } from "../utils/logger.js";
import { displayUsageSummary } from "../utils/usageSummary.js";
import { formatContextBreakdown } from "../utils/formatContextBreakdown.js";
import { renderTranscriptPlainText } from "../utils/exportRenderer.js";
import { setClipboardText } from "../utils/clipboard.js";
import {
  describeConfirmationRequest,
  IDLE_TURN_COMPLETED_BODY,
  IDLE_TURN_ERROR_BODY,
  notifyTerminal,
} from "../utils/terminalNotify.js";
import { expandLongTextPlaceholders } from "../managers/inputHandlers.js";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { BaseAppProps } from "../types.js";

// Main Chat Context
export interface PlanViewData {
  path?: string;
  content?: string;
  message?: string;
}

/** `/export` 浮层要显示的东西（正文不在里面：它渲染一次后放在 ref 里复用）。 */
export interface ExportDialogData {
  defaultFilename: string;
  stats: TranscriptExportStats;
}

/** 一条待确认的权限请求（`showConfirmation` 入队的形状）。 */
interface PendingConfirmation {
  requestId: string;
  toolName: string;
  toolInput?: Record<string, unknown>;
  suggestedPrefix?: string;
  hidePersistentOption?: boolean;
  outsideSafeZoneDirectory?: string;
  planContent?: string;
  permissionMode?: PermissionMode;
  warning?: string;
  resolver: (decision: PermissionDecision) => void;
  reject: () => void;
}

/** 确认对话框的队列：`current` 是屏幕上那一条，`queue` 是等着的一条条。 */
interface ConfirmationQueueState {
  current: PendingConfirmation | null;
  queue: PendingConfirmation[];
}

type ConfirmationQueueAction =
  | { type: "enqueue"; item: PendingConfirmation }
  /** 当前这条答完了（或用户关掉了）：丢掉它，队列里还有就直接顶上。 */
  | { type: "settle" };

const EMPTY_CONFIRMATION_QUEUE: ConfirmationQueueState = {
  current: null,
  queue: [],
};

/** 没有在显示的那一条时，从队头补上（队列空则保持不变）。 */
function withCurrentFilled(
  state: ConfirmationQueueState,
): ConfirmationQueueState {
  if (state.current || state.queue.length === 0) return state;
  const [next, ...rest] = state.queue;
  return { current: next, queue: rest };
}

/**
 * 谁该在屏幕上只有这一个判据：`current` 非空就是它，空了就从队头取下一个。
 *
 * 推进放在 reducer 里（纯函数、一次提交）：以前是「hide 把三个 state 置空 →
 * effect 里再 setState 开下一条」，两次提交之间有一帧一个对话框都没有，而且那
 * 个 effect 每次渲染都会重跑一遍（`processNextConfirmation` 的依赖一直在变）。
 */
function confirmationQueueReducer(
  state: ConfirmationQueueState,
  action: ConfirmationQueueAction,
): ConfirmationQueueState {
  switch (action.type) {
    case "enqueue":
      // 屏幕上那条还没答完就先排队；没有在显示的，这一条立刻顶上去。
      return withCurrentFilled({
        current: state.current,
        queue: [...state.queue, action.item],
      });
    case "settle":
      // 没有在显示的确认时无事可做（重复 settle 不该换出一个新对象）。
      if (!state.current) return state;
      return withCurrentFilled({ current: null, queue: state.queue });
  }
}

export interface ChatContextType {
  messages: Message[];
  isLoading: boolean;
  isCompacting: boolean;
  /** Accumulated streaming text from the compaction fork, shown as the
   * last-30-chars tail on the CLI compacting loading indicator. */
  compactionStream: string;
  // Message display state
  isExpanded: boolean;
  /**
   * 聚焦视图：回答的每一段都留在屏幕上，夹在
   * 段与段之间的过程各折成一行。
   *
   * 初值来自 settings.json 顶层 `viewMode`（持久默认）；
   * `/focus on|off` 只在**本会话**上覆盖它，不落盘。
   */
  focusView: boolean;
  /** `/focus [on|off]`：本会话的聚焦视图开关（裸命令取反），不写 settings。 */
  toggleFocusView: (args?: string) => void;
  /**
   * 减少动效（settings.json 顶层 `prefersReducedMotion`）：为真时状态行的动效退化成静止/慢速明暗 —— 雪花不轮转、进行态那行
   * 文案不扫光。启动时读一次，与 `viewMode` 同一层语义；终端读不到系统的「减少
   * 动效」，只能由这个键决定。
   */
  prefersReducedMotion: boolean;
  isTaskListVisible: boolean;
  setIsTaskListVisible: (visible: boolean) => void;
  // True while the /btw side-question overlay is on display
  isBtwActive: boolean;
  setIsBtwActive: (active: boolean) => void;
  queuedMessages: QueuedMessage[];
  // AI functionality
  sessionId: string;
  /** 当前会话的用户自定义标题（/rename 写盘的 custom-title）；未命名为 undefined。 */
  customTitle?: string;
  /** 当前会话首条真实用户消息的原文（会话主题；终端标题的兜底文本来源）。 */
  sessionTopic?: string;
  sendMessage: (
    content: string,
    images?: Array<{ path: string; mimeType: string }>,
    longTextMap?: Record<string, string>,
  ) => Promise<void>;
  askBtw: (
    question: string,
    abortSignal?: AbortSignal,
    onContent?: (content: string) => void,
  ) => Promise<string>;
  clearMessages: () => Promise<void>;
  compact: (instructions?: string) => Promise<void>;
  /**
   * Append a read-only report of the context window's composition (`/context`).
   * UI-only: the report is never sent to the model.
   */
  showContextBreakdown: () => Promise<void>;
  /**
   * Set the current session's custom title (`/rename <title>`). A blank title
   * only prints the usage hint — no AI-generated titles.
   */
  renameSession: (args?: string) => Promise<void>;
  /**
   * Copy this conversation into a new session and switch to it (`/branch`).
   * The original is left untouched; an empty conversation is a no-op.
   */
  branchSession: (args?: string) => Promise<void>;
  /**
   * Switch to another conversation in-process (`/resume`). Pass `resumeWorkdir`
   * when the target session lives in a sibling worktree of the same repo — the
   * session then moves into that directory too.
   */
  resumeSession: (sessionId: string, resumeWorkdir?: string) => Promise<void>;
  abortMessage: () => void;
  recallQueuedMessage: () => QueuedMessage | null;
  removeQueuedMessageById: (id: string) => boolean;
  latestTotalTokens: number;
  contextWindow: number;
  maxOutputTokens: number;
  // Model functionality
  currentModel: string;
  configuredModels: string[];
  getConfiguredModels: () => string[];
  setModel: (model: string) => void;
  // MCP functionality
  mcpServers: McpServerStatus[];
  connectMcpServer: (serverName: string) => Promise<boolean>;
  disconnectMcpServer: (serverName: string) => Promise<boolean>;
  /** Stop and dial again (the panel's `Reconnect`). */
  reconnectMcpServer: (serverName: string) => Promise<boolean>;
  /** Switch a server on/off for good, writing `disabled` into its config. */
  setMcpServerEnabled: (
    serverName: string,
    enabled: boolean,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** Authenticate / re-authenticate: forget the stored token, start a flow. */
  reauthorizeMcpServer: (serverName: string) => Promise<boolean>;
  /** Finish a running flow with a pasted callback URL (or a bare code). */
  completeMcpAuthorization: (
    serverName: string,
    value: string,
  ) => Promise<boolean>;
  /** Revoke where possible, then delete this machine's copy. */
  clearMcpAuthorization: (serverName: string) => Promise<McpOAuthClearResult>;
  // Background tasks
  backgroundTasks: BackgroundTask[];
  // Workflow runs
  workflowRuns: WorkflowRun[];
  getWorkflowAgentActivity: (runId: string, agentIndex: number) => string;
  saveWorkflowScript: (
    runId: string,
    options: { name: string; scope: "project" | "user"; overwrite?: boolean },
  ) => Promise<{ name: string; path: string }>;
  // Tasks
  tasks: Task[];
  getBackgroundTaskOutput: (taskId: string) => {
    stdout: string;
    stderr: string;
    status: string;
    outputPath?: string;
  } | null;
  stopBackgroundTask: (taskId: string) => boolean;
  // Slash Command functionality
  slashCommands: SlashCommand[];
  hasSlashCommand: (commandId: string) => boolean;
  // Agent definitions (for /agents overlay)
  agentDefinitions: SubagentConfiguration[];
  // Skill metadata (for /skills overlay)
  skills: SkillMetadata[];
  // Hook configs per scope (for /hooks overlay)
  hooks: Partial<
    Record<"user" | "project" | "plugin", Record<string, HookEventConfig[]>>
  >;
  // Permission functionality
  permissionMode: PermissionMode;
  setPermissionMode: (mode: PermissionMode) => void;
  // /plan overlay state + handler
  planView: PlanViewData | null;
  setPlanView: (view: PlanViewData | null) => void;
  handlePlanCommand: (args?: string) => Promise<void>;
  /**
   * `/export`：把当前会话的转录渲染成纯文本。
   * 带 `args` 时直接写文件、跳过选择浮层（对齐 Claude Code 的 `/export <filename>`）。
   * 转录读不到时只在会话里追一条消息，不打开浮层。
   */
  exportTranscript: (args?: string) => Promise<void>;
  /** 浮层数据：正文已经在 `exportTranscript` 里渲染好，这里只带默认名与统计。 */
  exportDialog: ExportDialogData | null;
  copyExportToClipboard: () => Promise<void>;
  saveExportToFile: (filename: string) => Promise<void>;
  closeExportDialog: () => void;
  // Permission confirmation state
  isConfirmationVisible: boolean;
  hasPendingConfirmations: boolean;
  confirmingTool?: {
    name: string;
    input?: Record<string, unknown>;
    suggestedPrefix?: string;
    hidePersistentOption?: boolean;
    outsideSafeZoneDirectory?: string;
    planContent?: string;
    permissionMode?: PermissionMode;
    warning?: string;
  };
  showConfirmation: (
    toolName: string,
    toolInput?: Record<string, unknown>,
    suggestedPrefix?: string,
    hidePersistentOption?: boolean,
    planContent?: string,
    permissionMode?: PermissionMode,
    warning?: string,
    outsideSafeZoneDirectory?: string,
  ) => Promise<PermissionDecision>;
  hideConfirmation: () => void;
  handleConfirmationDecision: (decision: PermissionDecision) => void;
  handleConfirmationCancel: () => void;
  // Background current task
  backgroundCurrentTask: () => void;
  // Remount functionality
  remountKey: number;
  forceRemount: (options?: { preserveScrollback?: boolean }) => void;
  // Rewind functionality
  handleRewindSelect: (index: number) => Promise<void>;
  /** `/rewind` 的检查点表：SDK 扫转录投影，CLI 不留整条线程。 */
  getRewindCheckpoints: () => Promise<RewindCheckpoint[]>;
  // Status metadata
  getGatewayConfig: () => import("../core/index.js").GatewayConfig;
  getModelConfig: () => import("../core/index.js").ModelConfig;
  workingDirectory: string;
  workspaceRoot: string;
  version?: string;
  workdir?: string;
  // Plugin in-place reload
  reloadPlugins: () => Promise<void>;
  notifyPluginChange: () => void;
  hint: string | null;

}

const ChatContext = createContext<ChatContextType | null>(null);

/**
 * Handoff for the agent teardown that React unmount can only *start*.
 *
 * A React effect cleanup is synchronous: it cannot await `Agent.destroy()`,
 * whose teardown (bash process trees, MCP children, LSP, async work drain) is
 * async. `cli.tsx` used to call `process.exit(0)` the moment `waitUntilExit()`
 * resolved, which cut that teardown short — the detached bash process group
 * never received its SIGTERM and survived as an orphan. The promise is parked
 * here so the exit path can await it before exiting.
 */
let pendingAgentDestroy: Promise<void> | null = null;

/** The in-flight teardown started by the unmount cleanup, if any. */
export function getPendingAgentDestroy(): Promise<void> | null {
  return pendingAgentDestroy;
}

export const useChat = () => {
  const context = useContext(ChatContext);
  if (!context) {
    throw new Error("useChat must be used within ChatProvider");
  }
  return context;
};

export interface ChatProviderProps extends BaseAppProps {
  children: React.ReactNode;
}

interface StreamingUpdateParams {
  messageId: string;
  chunk: string;
  stage: "streaming" | "end";
}

/**
 * Snapshot a SDK message for consumer state. The SDK mutates its internal
 * message blocks in-place BEFORE firing the delta callback (it writes the full
 * accumulated value to the shared block, then computes the chunk delta by
 * slicing the new value). A consumer that pushed the SDK message object by
 * live reference would read the already-updated block and append the delta
 * again — the first delta is double-counted ("LetLet me think..."), affecting
 * reasoning and text content alike.
 * The clone must be at least one layer deep (message + blocks) so the in-place
 * block mutation never leaks into consumer state.
 *
 * IMPORTANT: the caller must invoke this EAGERLY at callback time and capture
 * the result before scheduling any state update. React batches setState calls
 * that happen in the same synchronous tick and runs the updater functions only
 * at flush time — after the SDK has already written the first chunk into the
 * shared message. A snapshot evaluated inside the updater (lazily) would copy
 * the post-mutation blocks, and the first delta append would then double-count
 * the first word ("HelloHello") whenever `onAssistantMessageAdded` and the
 * first delta callback land in the same batch.
 */
const snapshotMessage = (message: Message): Message => ({
  ...message,
  blocks: message.blocks.map((block) => ({ ...block })),
});

/**
 * Pure updater: appends a text-content delta to the target message's text
 * block (creating it on first delta), applying the stage signal.
 */
const applyContentDelta = (
  prev: Message[],
  params: StreamingUpdateParams,
): Message[] => {
  const { messageId, chunk, stage } = params;
  return prev.map((m) => {
    if (m.id !== messageId) return m;
    const textBlockIndex = m.blocks.findIndex((b) => b.type === "text");
    if (textBlockIndex === -1) {
      return {
        ...m,
        blocks: [...m.blocks, { type: "text", content: chunk, stage }],
      };
    }
    return {
      ...m,
      blocks: m.blocks.map((b, idx) =>
        idx === textBlockIndex && b.type === "text"
          ? {
              ...b,
              content: (b.content || "") + chunk,
              stage,
            }
          : b,
      ),
    };
  });
};

/**
 * Pure updater: appends a reasoning delta to the target message's reasoning
 * block (creating it on first delta), applying the stage signal.
 */
const applyReasoningDelta = (
  prev: Message[],
  params: StreamingUpdateParams,
): Message[] => {
  const { messageId, chunk, stage } = params;
  return prev.map((m) => {
    if (m.id !== messageId) return m;
    const reasoningBlockIndex = m.blocks.findIndex(
      (b) => b.type === "reasoning",
    );
    if (reasoningBlockIndex === -1) {
      return {
        ...m,
        blocks: [...m.blocks, { type: "reasoning", content: chunk, stage }],
      };
    }
    return {
      ...m,
      blocks: m.blocks.map((b, idx) =>
        idx === reasoningBlockIndex && b.type === "reasoning"
          ? {
              ...b,
              content: (b.content || "") + chunk,
              stage,
            }
          : b,
      ),
    };
  });
};

/**
 * Pure updater: applies a tool block update. Streaming carries only the
 * `parametersChunk` delta, appended to the accumulated parameters;
 * start/running/end carry the authoritative value and replace wholesale.
 */
const applyToolBlockUpdate = (
  prev: Message[],
  params: ToolBlockUpdateCallbackParams,
): Message[] => {
  const { messageId, id: toolBlockId, parametersChunk, ...updates } = params;
  return prev.map((m) => {
    if (m.id !== messageId) return m;
    const toolBlockIndex = m.blocks.findIndex(
      (b) => b.type === "tool" && b.id === toolBlockId,
    );
    if (toolBlockIndex === -1) {
      return {
        ...m,
        blocks: [
          ...m.blocks,
          {
            type: "tool",
            id: toolBlockId,
            name: updates.name || "",
            stage: updates.stage || "start",
            parameters: (updates.parameters || "") + (parametersChunk || ""),
            result: updates.result || "",
            ...updates,
          },
        ],
      };
    }
    return {
      ...m,
      blocks: m.blocks.map((b, idx) =>
        idx === toolBlockIndex && b.type === "tool"
          ? {
              ...b,
              ...updates,
              parameters: parametersChunk
                ? (b.parameters || "") + parametersChunk
                : updates.parameters !== undefined
                  ? updates.parameters
                  : b.parameters,
            }
          : b,
      ),
    };
  });
};

/**
 * Append a block to the last message — only when it is an assistant message
 * (the current turn's in-flight reply). If the last message is a user message,
 * the block belongs BELOW it: create a new assistant message instead of
 * polluting the stale assistant from an earlier turn.
 *
 * Both the error and the system line use this: the SDK appends them to the
 * same place (`appendBlockToLastAssistant`), so the CLI must not invent a
 * second placement rule.
 */
const appendBlockToLastAssistant = (
  prev: Message[],
  block: MessageBlock,
): Message[] => {
  const last = prev[prev.length - 1];
  if (last && last.role === "assistant") {
    return prev.map((m, idx) =>
      idx === prev.length - 1 ? { ...m, blocks: [...m.blocks, block] } : m,
    );
  }
  return [
    ...prev,
    {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
      role: "assistant",
      timestamp: new Date().toISOString(),
      blocks: [block],
    },
  ];
};

export const ChatProvider: React.FC<ChatProviderProps> = ({
  children,
  bypassPermissions,
  permissionMode: initialPermissionMode,
  pluginDirs,
  skillsSources,
  tools,
  allowedTools,
  disallowedTools,
  workdir,
  worktreeSession,
  originalCwd,
  version,
  model,
  mcpServers,
  onClearOutput,
}) => {
  const { restoreSessionId, continueLastSession } = useAppConfig();
  const { stdout } = useStdout();

  // Message Display State
  const [isExpanded, setIsExpanded] = useState(false);

  // 聚焦视图。两层，别把它们混成一颗状态：
  //  - **持久默认**来自 settings.json 顶层 `viewMode`，启动时读一次；
  //  - `/focus on|off` 只覆盖**这个进程里的当前会话**，不写盘 —— 对齐 CC（命令写
  //    会话级 flag，`viewMode` 只是「启动时的默认视图」）。所以敲完 /focus 之后
  //    持久设置不变，这是刻意的两层语义。
  // 读不到配置（还没登录 / 文件坏）按缺省档处理：`undefined` 就是聚焦视图。
  const [focusView, setFocusView] = useState(() =>
    isFocusViewMode(readCliSettings().viewMode),
  );
  // 减少动效：只读一次（与上面的 `viewMode` 同一层），没有会话级覆盖。
  const [prefersReducedMotion] = useState(
    () => readCliSettings().prefersReducedMotion === true,
  );
  // 终端通知通道：与上面同一层，启动时读一次，没有会话级覆盖。
  const [notifPreference] = useState(
    () => readCliSettings().preferredNotifChannel,
  );
  // 会话标题的两个来源（终端标题只是读者）：用户命名标题（/rename）与首条用户
  // 消息主题。两者都由 agent 的 messageManager 维护（压缩 / 恢复都不会丢），
  // 这里只在显式同步点读回 state。
  const [customTitle, setCustomTitle] = useState<string | undefined>(undefined);
  const [sessionTopic, setSessionTopic] = useState<string | undefined>(
    undefined,
  );
  const syncSessionTitle = useCallback((agent: Agent | null | undefined) => {
    if (!agent) return;
    setCustomTitle(agent.customTitle);
    setSessionTopic(agent.getThreadSummary?.().firstUserText);
  }, []);
  const isExpandedRef = useRef(isExpanded);

  const [isTaskListVisible, setIsTaskListVisible] = useState(true);
  const [isBtwActive, setIsBtwActive] = useState(false);

  const [messages, setMessages] = useState<Message[]>([]);
  const [latestTotalTokens, setLatestTotalTokens] = useState(0);
  const [contextWindow, setContextWindow] = useState(200000);
  const [maxOutputTokens, setMaxOutputTokens] = useState(32000);

  // All message-state updates apply IMMEDIATELY via setMessages — no data-layer
  // throttling (removed 2026-10-15 after observing fully-immediate rendering in
  // a real terminal with no flicker: Ink's log-update only rewrites the dynamic
  // zone tail and its built-in maxFps:30 coalesces short-result line-count
  // oscillation). Arrival order = application order.

  useEffect(() => {
    isExpandedRef.current = isExpanded;
  }, [isExpanded]);

  const [isLoading, setIsLoading] = useState(false);
  const [sessionId, setSessionId] = useState("");
  const [isCompacting, setIsCompacting] = useState(false);
  const [compactionStream, setCompactionStream] = useState("");
  const [currentModel, setCurrentModelState] = useState("");
  const [configuredModels, setConfiguredModels] = useState<string[]>([]);
  const [queuedMessages, setQueuedMessages] = useState<QueuedMessage[]>([]);

  // MCP State
  const [mcpServerStatuses, setMcpServerStatuses] = useState<McpServerStatus[]>(
    [],
  );

  // Background tasks state
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTask[]>([]);
  // Workflow runs state
  const [workflowRuns, setWorkflowRuns] = useState<WorkflowRun[]>([]);
  // Tasks state
  const [tasks, setTasks] = useState<Task[]>([]);

  // Command state
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);

  // Agent definitions (for /agents overlay)
  const [agentDefinitions, setAgentDefinitions] = useState<
    SubagentConfiguration[]
  >([]);
  // Skill metadata (for /skills overlay)
  const [skills, setSkills] = useState<SkillMetadata[]>([]);
  // Hook configs per scope (for /hooks overlay)
  const [hooks, setHooks] = useState<
    Partial<
      Record<"user" | "project" | "plugin", Record<string, HookEventConfig[]>>
    >
  >({});

  // Permission state
  const [permissionMode, setPermissionModeState] = useState<PermissionMode>(
    initialPermissionMode ||
      (bypassPermissions ? "bypassPermissions" : "default"),
  );

  /**
   * 用户手动选过的权限档位 —— **只**给建会话的人读。
   *
   * 新对话的 agent 是异步建起来的（插件 / MCP / 配置都在里面），建好之前
   * `setPermissionMode` 没有 agent 可写，选择只落在上面的 state 里。以前建会话
   * 时不读它，会话就按启动 props 建起来，掉回配置里的 `permissions.defaultMode`
   * ——用户报到的是「新对话里切成跳过权限确认，第一条消息仍然按修改前询问」。
   *
   * 用独立标记而不是 state 的值：state 的初值永远非空（至少 `"default"`），拿它
   * 当覆盖值会把「用户没选过 → 跟随 `permissions.defaultMode`」变成「写死
   * default」。这里 `null` 才表示「没选过」。
   */
  const pendingPermissionModeRef = useRef<PermissionMode | null>(null);

  // Plan view state for the /plan command overlay
  const [planView, setPlanView] = useState<PlanViewData | null>(null);

  // /export: the rendered plain text stays in a ref — the dialog only needs the
  // stats and the default filename, and re-rendering the whole transcript on
  // every keystroke of the filename input would be pointless.
  const [exportDialog, setExportDialog] = useState<ExportDialogData | null>(
    null,
  );
  const exportContentRef = useRef("");

  // Confirmation state with queue-based architecture
  //
  // 「屏幕上哪一条」和「还排着什么」是同一个纯规则的两半，所以整组收进一个
  // `useReducer`（见文件头的 `confirmationQueueReducer`），入队与答完各只提交一次。
  const [
    { current: currentConfirmation, queue: confirmationQueue },
    dispatchConfirmation,
  ] = useReducer(confirmationQueueReducer, EMPTY_CONFIRMATION_QUEUE);
  // 有没有对话框 = 有没有 current：这两个以前永远同步写，不可能分叉，因此不再
  // 单独存一个布尔（外面对外的仍叫 `isConfirmationVisible`，名字不变）。
  const isConfirmationVisible = currentConfirmation !== null;
  // 选择器要的字段是 current 的逐字段映射 —— 它是视图、不是状态，算出来即可。
  // 字段名沿用入队前那个 state 的形状，消费侧（ChatInterface / ConfirmationSelector）
  // 一个字都不用改。
  const confirmingTool = useMemo(
    () =>
      currentConfirmation
        ? {
            name: currentConfirmation.toolName,
            input: currentConfirmation.toolInput,
            suggestedPrefix: currentConfirmation.suggestedPrefix,
            hidePersistentOption: currentConfirmation.hidePersistentOption,
            outsideSafeZoneDirectory:
              currentConfirmation.outsideSafeZoneDirectory,
            planContent: currentConfirmation.planContent,
            permissionMode: currentConfirmation.permissionMode,
            warning: currentConfirmation.warning,
          }
        : undefined,
    [currentConfirmation],
  );

  const permissionCounterRef = useRef(0);

  // ── 终端通知的记账（都在回调里读写，不参与渲染）────────────────────
  // 还排着 / 正显示的确认条数：>0 时「本轮结束」的通知让路（那条待确认自己
  // 已经弹过通知了）；新入队时也只有 0→1 这一下才发，别连弹好几条。
  const pendingConfirmationsRef = useRef(0);
  // 上一刻的 loading：只认 true→false 这一个边沿，也就是「一轮结束」。
  const loadingRef = useRef(false);
  // 这一轮是用户打断的：打断既不弹「已完成」也不弹「出错」。
  const abortedTurnRef = useRef(false);
  // 这一轮以错误收尾（scope === "turn" 的 error）：结束时换出错文案。
  const erroredTurnRef = useRef(false);

  // Remount state
  const [remountKey, setRemountKey] = useState(0);

  // Remount so Ink's append-only <Static> re-renders from scratch. Used on
  // structural actions (/clear, session switch, rewind, ctrl-o) where the
  // already-written Static output no longer matches the message list.
  //
  // The re-render duplicates whatever is still on screen, so the default erases
  // the screen *and* the terminal scrollback. `/clear` passes
  // `preserveScrollback`: it only wants a fresh conversation, and keeping the
  // old one scrollable above is the point of the command.
  const forceRemount = useCallback(
    (options?: { preserveScrollback?: boolean }) => {
      const remount = () => setRemountKey((prev) => prev + 1);
      if (options?.preserveScrollback && onClearOutput) {
        // ink's own clear erases just the frame it drew, leaving scrollback
        // intact — and resets the row bookkeeping a hand-written escape
        // sequence cannot reach.
        onClearOutput();
        remount();
        return;
      }
      stdout?.write("\u001b[2J\u001b[3J\u001b[0;0H", remount);
    },
    [onClearOutput, stdout],
  );

  // Status metadata state
  const [workingDirectory, setWorkingDirectory] = useState("");
  const [workspaceRoot, setWorkspaceRoot] = useState("");

  const agentRef = useRef<Agent | null>(null);
  /**
   * Messages submitted while Agent.create() is still running. The input box
   * clears on submit, so a silent no-op would lose the text; they are held
   * here and sent as soon as the agent exists.
   */
  const pendingInitialMessagesRef = useRef<
    Array<{
      content: string;
      images?: Array<{ path: string; mimeType: string }>;
    }>
  >([]);

  // Full-list refresh — used only for structural changes (compact/clear/rewind/
  // collapse/init). Streaming updates flow through the incremental callbacks in
  // initializeAgent below.
  const refreshMessages = useCallback(() => {
    const agent = agentRef.current;
    if (!isExpandedRef.current && agent) {
      // `agent.messages` 是「最近一次压缩 + 其后消息」：CLI 屏幕只渲染最近几十
      // 条、清屏重放也只放这些条数，压缩前的历史在这里没有任何读者，留着只是把
      // 图片 base64 挂在堆上。从未压缩过的会话这里就是整条线程。
      const msgs = agent.messages.map(snapshotMessage);
      // The snapshot makes the SDK state authoritative: with no throttle
      // window there is nothing pending to cancel — every pre-pull update is
      // already applied and contained in `msgs`, and post-pull deltas append
      // on top of the snapshot.
      setMessages(msgs);
      setLatestTotalTokens(extractLatestTotalTokens(msgs));
    }
  }, []);

  // Permission confirmation methods with queue support
  const showConfirmation = useCallback(
    async (
      toolName: string,
      toolInput?: Record<string, unknown>,
      suggestedPrefix?: string,
      hidePersistentOption?: boolean,
      planContent?: string,
      permissionMode?: PermissionMode,
      warning?: string,
      outsideSafeZoneDirectory?: string,
    ): Promise<PermissionDecision> => {
      const requestId = `cli_perm_${++permissionCounterRef.current}`;
      return new Promise<PermissionDecision>((resolve, reject) => {
        const settle = (decision: PermissionDecision) => {
          pendingConfirmationsRef.current = Math.max(
            0,
            pendingConfirmationsRef.current - 1,
          );
          resolve(decision);
        };
        const cancel = () => {
          pendingConfirmationsRef.current = Math.max(
            0,
            pendingConfirmationsRef.current - 1,
          );
          reject();
        };
        const queueItem = {
          requestId,
          toolName,
          toolInput,
          suggestedPrefix,
          hidePersistentOption,
          outsideSafeZoneDirectory,
          planContent,
          permissionMode,
          warning,
          resolver: settle,
          reject: cancel,
        };

        // 第一条待确认才发系统通知（队列里已有待确认时不重复发）。
        const outstanding = pendingConfirmationsRef.current;
        pendingConfirmationsRef.current = outstanding + 1;
        if (outstanding === 0) {
          notifyTerminal(
            describeConfirmationRequest(toolName, toolInput).body,
            { preference: notifPreference },
          );
        }

        // 入队即推进：没有在显示的确认时这一条直接成为「屏幕上那一条」。
        dispatchConfirmation({ type: "enqueue", item: queueItem });
      });
    },
    [notifPreference],
  );

  // Initialize AI manager
  const initializeAgent = useCallback(
    async (restoreSessionIdOverride?: string) => {
      const effectiveRestoreSessionId =
        restoreSessionIdOverride ?? restoreSessionId;

      const callbacks: AgentCallbacks = {
        // ── Incremental message updates (no full-list pushes) ──────
        // Every update applies immediately via setMessages — no data-layer
        // throttling (removed 2026-10-15).
        // Arrival order = application order; terminal write frequency is
        // bounded by Ink's built-in maxFps:30.
        onUserMessageAdded: () => {
          // 首条用户消息就是会话主题：第一条进来时同步一次（meta 消息由
          // getThreadSummary 自己过滤）。
          syncSessionTitle(agentRef.current);
          if (isExpandedRef.current || !agentRef.current) return;
          const msgs = agentRef.current.messages;
          const last = msgs[msgs.length - 1];
          if (!last || last.role !== "user") return;
          // Eager snapshot at callback time — React defers updater execution to
          // the batch flush, so evaluating snapshotMessage inside the updater
          // would read the SDK message after its in-place mutations.
          const snapshot = snapshotMessage(last);
          // One-shot structural update — applied directly (a window would
          // only delay the message card, no coalescing value).
          setMessages((prev) =>
            prev.some((m) => m.id === last.id) ? prev : [...prev, snapshot],
          );
        },
        onAssistantMessageAdded: (messageId: string) => {
          if (isExpandedRef.current || !agentRef.current) return;
          const msg = agentRef.current.messages.find((m) => m.id === messageId);
          if (!msg) return;
          // Eager snapshot (see onUserMessageAdded): `addAssistantMessage()`
          // fires this callback BEFORE the first delta writes into the shared
          // message, so capturing here copies the pre-mutation (empty) blocks.
          const snapshot = snapshotMessage(msg);
          setMessages((prev) =>
            prev.some((m) => m.id === messageId) ? prev : [...prev, snapshot],
          );
        },
        onAssistantMessageDiscarded: (messageId: string) => {
          // The streamed attempt died mid-body and was re-issued without
          // streaming; its half message is void.
          if (isExpandedRef.current) return;
          setMessages((prev) => prev.filter((m) => m.id !== messageId));
        },
        onAssistantContentUpdated: (params) => {
          if (isExpandedRef.current) return;
          // Text delta: height grows monotonically → per-delta application.
          // No flush on end: this channel has no pending updates, and the
          // tool-running window must not be cut short by a text end.
          setMessages((prev) => applyContentDelta(prev, params));
        },
        onAssistantReasoningUpdated: (params) => {
          if (isExpandedRef.current) return;
          setMessages((prev) => applyReasoningDelta(prev, params));
        },
        onToolBlockUpdated: (params) => {
          if (isExpandedRef.current) return;
          // All stages (start/streaming/running/end) apply directly —
          // `end` carries the authoritative final values.
          setMessages((prev) => applyToolBlockUpdate(prev, params));
        },
        onNoticeAdded: (notice) => {
          const { level, content, scope } = notice;
          // 出错收尾的回合（scope 为 "turn" 的 error）：结束时的通知换文案。
          // 用户中断不带 scope，所以不会被当成出错。
          if (scope === "turn" && level === "error") {
            erroredTurnRef.current = true;
          }
          if (isExpandedRef.current) return;
          // One-shot structural update — applied directly (a failure must not
          // be delayed by the tool-running window; a hook's round line must
          // not wait for the next `refreshMessages`).
          setMessages((prev) =>
            appendBlockToLastAssistant(prev, {
              type: "notice",
              level,
              content,
            }),
          );
        },
        onLatestTotalTokensChange: (tokens) => {
          setLatestTotalTokens(tokens);
        },
        onMcpServersChange: (servers) => {
          setMcpServerStatuses([...servers]);
        },
        onSessionIdChange: (sessionId) => {
          setSessionId(sessionId);
          // `/focus` 的覆盖只属于当时那条会话：会话身份一变就回到 `viewMode` 那一档。复位挂在这个
          // 唯一信号上——`/clear` 换新 id、`/resume` 载入另一条都经由此，
          // 不再依赖每个切会话的动作自己记得清。
          setFocusView(
            isFocusViewMode(readCliSettings().viewMode),
          );
        },
        onCompactionStateChange: (isCompactingState) => {
          setIsCompacting(isCompactingState);
          if (!isCompactingState) {
            setCompactionStream("");
            // 压缩结束 = 上下文已经折叠成「摘要 + 保留轮次」：列表要跟着收缩，
            // 否则这一轮之后仍挂着压缩前的全量（自动压缩不走 `/compact` 那条
            // refresh 路径）。
            refreshMessages();
          }
        },
        onCompactionContentUpdate: (content) => {
          // Delta of newly produced compaction text — appended; the loading
          // indicator renders only the last 30 characters (streaming tail).
          setCompactionStream((prev) => prev + content);
        },
        onBackgroundTasksChange: async (tasks) => {
          setBackgroundTasks([...tasks]);
          // Also refresh workflow runs since workflows are background tasks
          const runs = await agentRef.current?.getWorkflowRuns();
          if (runs) setWorkflowRuns([...runs]);
        },
        onTasksChange: (newTasks) => {
          setTasks((prev) => {
            if (
              prev.length === newTasks.length &&
              prev.every(
                (t, i) =>
                  t.id === newTasks[i].id && t.status === newTasks[i].status,
              )
            ) {
              return prev;
            }
            return [...newTasks];
          });
        },
        onPermissionModeChange: (mode) => {
          setPermissionModeState(mode);
        },
        onModelChange: (model) => {
          setCurrentModelState(model);
        },
        // CLI 的选择器只要名字，能力标识由具体界面自行展示。
        onConfiguredModelsChange: (models) => {
          setConfiguredModels(models.map((m) => m.name));
        },
        onLoadingChange: (loading) => {
          const wasLoading = loadingRef.current;
          loadingRef.current = loading;
          if (loading) {
            // 新一轮开始：把上一轮的记账清掉。
            abortedTurnRef.current = false;
            erroredTurnRef.current = false;
          } else if (wasLoading) {
            const aborted = abortedTurnRef.current;
            const errored = erroredTurnRef.current;
            abortedTurnRef.current = false;
            erroredTurnRef.current = false;
            // 用户打断不发；确认框还开着时让路（那条待确认自己弹过了）。
            if (!aborted && pendingConfirmationsRef.current === 0) {
              notifyTerminal(
                errored ? IDLE_TURN_ERROR_BODY : IDLE_TURN_COMPLETED_BODY,
                { preference: notifPreference },
              );
            }
          }
          setIsLoading(loading);
        },
        onWorkspaceRootChange: (root) => {
          setWorkspaceRoot(root);
        },
        onQueuedMessagesChange: (messages) => {
          setQueuedMessages([...messages]);
        },
      };

      try {
        // Create the permission callback inside the try block to access showConfirmation
        const permissionCallback = async (
          context: ToolPermissionContext,
        ): Promise<PermissionDecision> => {
          try {
            return await showConfirmation(
              context.toolName,
              context.toolInput,
              context.suggestedPrefix,
              context.hidePersistentOption,
              context.planContent,
              context.permissionMode,
              context.warning,
              context.outsideSafeZoneDirectory,
            );
          } catch {
            // If confirmation was cancelled or failed, deny the operation
            return {
              behavior: "deny",
              message: OPERATION_CANCELLED_BY_USER,
            };
          }
        };

        const agent = await Agent.create({
          callbacks,
          restoreSessionId: effectiveRestoreSessionId,
          continueLastSession,
          logger,
          permissionMode:
            initialPermissionMode ||
            (bypassPermissions ? "bypassPermissions" : undefined),
          canUseTool: permissionCallback,
          stream: true,
          plugins: pluginDirs?.map((path) => ({ type: "local", path })),
          skillsSources,
          tools,
          allowedTools,
          disallowedTools,
          workdir,
          worktreeName: worktreeSession?.name,
          isNewWorktree: worktreeSession?.isNew,
          model,
          mcpServers,
          // This session was created from the interactive CLI → `app.entrypoint`.
          entrypoint: "cli",
        });

        agentRef.current = agent;

        // `Agent.create` 是异步的（配置 / 插件 / MCP 都在里面），这期间输入框已经
        // 能用：此刻选的档位在 `setPermissionMode` 时没有 agent 可写，只能记在
        // `pendingPermissionModeRef` 里（见那里的注释）。会话刚建好，在这里补上，
        // 否则新会话的第一条消息仍按配置默认档执行。
        const pendingMode = pendingPermissionModeRef.current;
        if (pendingMode) {
          await agent.setPermissionMode(pendingMode);
        }

        // Inject worktree session into this agent's own DI container so system
        // prompts and permission checks reflect the CLI -w worktree. This state is
        // per-session, not process-global.
        if (worktreeSession) {
          const session: WorktreeSession = {
            originalCwd: originalCwd ?? worktreeSession.repoRoot,
            worktreePath: worktreeSession.path,
            worktreeBranch: worktreeSession.branch,
            worktreeName: worktreeSession.name,
            isNew: worktreeSession.isNew,
            repoRoot: worktreeSession.repoRoot,
          };
          agent.setWorktreeSession(session);
        }

        // Get initial state — all synchronous reads, so a notification arriving
        // mid-init cannot be overwritten by a stale read. The list is
        // `agent.messages` (the API context): after compaction that is the
        // summary plus the rounds the compaction kept, which is exactly what
        // the CLI shows; a never-compacted session is the whole thread.
        setSessionId(agent.sessionId);
        setMessages(agent.messages.map(snapshotMessage));
        setLatestTotalTokens(extractLatestTotalTokens(agent.messages));
        setIsLoading(agent.isLoading);
        setIsCompacting(agent.isCompacting);
        setPermissionModeState(agent.getPermissionMode());
        setWorkingDirectory(agent.currentWorkdir);
        setWorkspaceRoot(agent.workspaceRoot);
        setCurrentModelState(agent.getModelConfig().model || "");
        setConfiguredModels(agent.getConfiguredModels().map((m) => m.name));
        setContextWindow(agent.getContextWindow());
        setMaxOutputTokens(agent.getMaxOutputTokens?.() ?? 32_000);
        syncSessionTitle(agent);

        // Get initial MCP servers state
        const initialMcpServers = agent.getMcpServers?.() || [];
        setMcpServerStatuses(initialMcpServers);

        // Get initial commands (the list arrives asynchronously).
        const agentSlashCommands = (await agent.getSlashCommands?.()) || [];
        setSlashCommands(agentSlashCommands);

        // Get initial agent definitions
        const initialAgentDefinitions =
          agent.getSubagentConfigurations?.() || [];
        setAgentDefinitions(initialAgentDefinitions);

        // Get initial skill metadata
        const initialSkills = agent.getSkillMetadata?.() || [];
        setSkills(initialSkills);

        // Get initial hooks (user/project from settings.json, plugin from
        // the hook manager's plugin-registered set) — snapshot for /hooks.
        const [userHooks, projectHooks, pluginHooks] = await Promise.all([
          agent.getHooksByScope("user"),
          agent.getHooksByScope("project"),
          agent.getHooksByScope("plugin"),
        ]);
        setHooks({
          user: userHooks,
          project: projectHooks,
          plugin: pluginHooks,
        });

        // Flush messages submitted before this agent existed (see sendMessage).
        // Shift one at a time so messages appended while an earlier queued
        // turn runs stay behind it instead of overtaking or being dropped.
        while (pendingInitialMessagesRef.current.length > 0) {
          const pending = pendingInitialMessagesRef.current.shift();
          if (!pending) break;
          try {
            await agent.sendMessage(pending.content, pending.images);
          } catch (error) {
            console.error("Failed to send queued message:", error);
          }
        }
      } catch (error) {
        console.error("Failed to initialize AI manager:", error);
      }
    },
    [
      restoreSessionId,
      continueLastSession,
      bypassPermissions,
      showConfirmation,
      pluginDirs,
      skillsSources,
      tools,
      allowedTools,
      disallowedTools,
      workdir,
      worktreeSession,
      originalCwd,
      model,
      initialPermissionMode,
      mcpServers,
      refreshMessages,
      notifPreference,
      syncSessionTitle,
    ],
  );

  // 一次性提示（Notifications 行那一格灰字）：多来源共用同一个槽位，谁最后设置谁
  // 显示，数秒后自行消失。来源包括插件变更 / 重载完成与进程级提示。
  const [hint, setHint] = useState<string | null>(null);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showHint = useCallback((message: string) => {
    setHint(message);
    if (hintTimer.current) {
      clearTimeout(hintTimer.current);
    }
    // 一次性提示：数秒后自行消失，不留常驻标识。
    hintTimer.current = setTimeout(() => setHint(null), 8000);
  }, []);

  /**
   * `/focus [on|off]`：切换**当前会话**的聚焦
   * 视图，不落盘。裸 `/focus` 取反；`/focus on` / `/focus off` 显式设定；别的参数
   * 不猜，回一句用法。
   *
   * 切换要整屏重印（与 Ctrl+O 同一条路）：Ink 的 `<Static>` 游标记的是「这一份
   * 列表已经打印了几项」，而全量与折叠两份列表长度不同，把游标套到另一份上只会
   * 重印（关掉聚焦视图时把整段历史再打一遍）或漏印（刚打开时新的折叠行要等游标
   * 追上来才出现）。已打印的行改不了，只能清屏重来。
   */
  const toggleFocusView = useCallback(
    (args?: string) => {
      const arg = args?.trim().toLowerCase();
      if (arg !== undefined && arg !== "" && arg !== "on" && arg !== "off") {
        showHint("用法：/focus [on|off]");
        return;
      }
      const next = arg === "on" ? true : arg === "off" ? false : !focusView;
      if (next !== focusView) {
        setFocusView(next);
        // Redundant `/focus on` (already on) must not wipe the screen.
        forceRemount();
      }
      showHint(next ? "聚焦视图：开" : "聚焦视图：关");
    },
    [focusView, forceRemount, showHint],
  );

  const notifyPluginChange = useCallback(() => {
    showHint(PLUGIN_CHANGE_PENDING_MESSAGE);
  }, [showHint]);

  // 换装后本进程各会话的能力已变，UI 侧的命令 / 子代理 / 技能列表同步重读。
  const refreshAgentPluginLists = useCallback(
    async (agent: Agent | null = agentRef.current) => {
      if (!agent) return;
      setSlashCommands((await agent.getSlashCommands?.()) || []);
      setAgentDefinitions(agent.getSubagentConfigurations?.() || []);
      setSkills(agent.getSkillMetadata?.() || []);
    },
    [],
  );

  // 进程级提示（如配置文件解析失败、后台补装插件）早于或独立于任何会话，由
  // SDK 去重后回调。文案是 SDK 给的原文，这里不加工、不拼第二句。
  useEffect(
    () =>
      onHostNotice((notice) => {
        showHint(notice.message);
        if (notice.kind === "pluginAutoInstalled") {
          // 后台补装完成后 SDK 已在原会话里重载插件；UI 侧列表同步重读。
          void refreshAgentPluginLists();
        }
      }),
    [showHint, refreshAgentPluginLists],
  );

  const reloadPlugins = useCallback(async () => {
    const agent = agentRef.current;
    if (!agent) return;
    try {
      const result = await agent.reloadPlugins();
      await refreshAgentPluginLists(agent);
      if (result.failures.length > 0) {
        // 失败不回滚：如实提示，会话继续可用。
        showHint(
          `${PLUGIN_RELOADED_MESSAGE}部分插件加载失败：${result.failures
            .map((failure) => `${failure.path}: ${failure.error}`)
            .join("；")}`,
        );
      } else {
        showHint(PLUGIN_RELOADED_MESSAGE);
      }
    } catch (error) {
      showHint(
        `插件重载失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }, [showHint, refreshAgentPluginLists]);

  // Run initial agent creation
  useEffect(() => {
    void initializeAgent();
  }, [initializeAgent]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (agentRef.current) {
        const agent = agentRef.current;
        try {
          // Display usage summary before cleanup
          const usages = agent.usages;
          const sessionFilePath = agent.sessionFilePath;
          displayUsageSummary(usages, sessionFilePath);
        } catch {
          // Silently ignore usage summary errors during cleanup
        }

        // Park the promise instead of dropping it: the exit path in `cli.tsx`
        // awaits it before `process.exit()` so the teardown actually runs
        // (see `pendingAgentDestroy`). Failures are swallowed so a broken
        // teardown cannot turn a clean exit into an unhandled rejection.
        pendingAgentDestroy = agent.destroy().catch((error: unknown) => {
          logger.warn("Agent teardown failed during exit:", error);
        });
      }
    };
  }, []);

  // Send message function (including judgment logic)
  const sendMessage = useCallback(
    async (
      content: string,
      images?: Array<{ path: string; mimeType: string }>,
      longTextMap?: Record<string, string>,
    ) => {
      // Check if there's content to send (text content or image attachments)
      const hasTextContent = content.trim();
      const hasImageAttachments = images && images.length > 0;

      if (!hasTextContent && !hasImageAttachments) return;

      try {
        const expandedContent = longTextMap
          ? expandLongTextPlaceholders(content, longTextMap)
          : content;

        const agent = agentRef.current;
        // Agent.create() 还没返回，或前面的初始化消息仍在队列里：入队保持顺序，
        // 由 initializeAgent 的 flush 循环发送，不静默丢弃。
        if (!agent || pendingInitialMessagesRef.current.length > 0) {
          pendingInitialMessagesRef.current.push({
            content: expandedContent,
            images,
          });
          if (!agent) {
            showHint("会话初始化中，消息将在就绪后发送。");
          }
          return;
        }

        try {
          await agent.sendMessage(expandedContent, images);
        } catch (error) {
          console.error("Failed to send message:", error);
        }
      } catch (error) {
        console.error("Failed to send message:", error);
      }
    },
    [showHint],
  );

  const askBtw = useCallback(
    async (
      question: string,
      abortSignal?: AbortSignal,
      onContent?: (content: string) => void,
    ) => {
      if (!agentRef.current) {
        throw new Error("Agent not initialized");
      }
      return await agentRef.current.askBtw(question, abortSignal, onContent);
    },
    [],
  );

  const clearMessages = useCallback(async () => {
    await agentRef.current?.clearMessages();
    syncSessionTitle(agentRef.current);
    refreshMessages();
    forceRemount({ preserveScrollback: true });
  }, [syncSessionTitle, refreshMessages, forceRemount]);

  const compact = useCallback(
    async (instructions?: string) => {
      await agentRef.current?.compact(instructions);
      refreshMessages();
      forceRemount();
    },
    [refreshMessages, forceRemount],
  );

  // /rename: set the current conversation's custom title. The title is stored
  // as a reserved `custom-title` entry appended to the session's own JSONL
  // file, so `lewis -r` and every GUI host read the same value. A blank title
  // only prints the usage hint — no AI-generated titles.
  const renameSession = useCallback(async (args?: string) => {
    const agent = agentRef.current;
    if (!agent) return;

    const title = (args ?? "").trim();
    const showResult = (content: string) => {
      setMessages((prev) => [
        ...prev,
        {
          id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
          role: "assistant",
          timestamp: new Date().toISOString(),
          blocks: [{ type: "text", content, stage: "end" }],
        },
      ]);
    };

    if (!title) {
      showResult("Usage: /rename <title>");
      return;
    }

    try {
      await agent.renameSession(title);
      syncSessionTitle(agent);
      showResult(`Conversation renamed to "${title}".`);
    } catch (error) {
      showResult(
        `Failed to rename conversation: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }, [syncSessionTitle]);

  // /branch: copy this conversation into a new session and switch to it. The copy is an ordinary session file, so the
  // switch below is the same one /resume does — only the notice differs.
  const branchSession = useCallback(
    async (args?: string) => {
      const agent = agentRef.current;
      if (!agent) return;

      const showResult = (content: string) => {
        setMessages((prev) => [
          ...prev,
          {
            id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
            role: "assistant",
            timestamp: new Date().toISOString(),
            blocks: [{ type: "text", content, stage: "end" }],
          },
        ]);
      };

      // Ignored mid-turn, same as /clear and /rewind: it must not swap the
      // session out from under a running reply.
      if (agent.isLoading) {
        return;
      }

      const originalSessionId = agent.sessionId;
      try {
        const branched = await agent.branchSession(args);
        if (!branched) {
          // Only the empty-conversation case reaches here (a running turn is
          // filtered above), so this is the whole answer.
          showResult("Nothing to branch yet.");
          return;
        }

        setSessionId(agent.sessionId);
        setWorkingDirectory(agent.currentWorkdir);
        setWorkspaceRoot(agent.workspaceRoot);
        setIsLoading(agent.isLoading);
        syncSessionTitle(agent);
        refreshMessages();
        forceRemount();
        showResult(
          `Branched session "${branched.title}". You're now in the new one (${branched.sessionId}). Back to the original: /resume ${originalSessionId}`,
        );
      } catch (error) {
        showResult(
          `Failed to branch conversation: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
    [syncSessionTitle, forceRemount, refreshMessages],
  );

  // /context: append a read-only report of what is occupying the context
  // window. It is a UI-only assistant text
  // message — same display path as /context's notice — so it never enters the
  // model's context and never blocks the next turn.
  const showContextBreakdown = useCallback(async () => {
    const agent = agentRef.current;
    if (!agent) return;

    const sessionAtRequest = agent.sessionId;
    const showResult = (content: string) => {
      setMessages((prev) => [
        ...prev,
        {
          id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
          role: "assistant",
          timestamp: new Date().toISOString(),
          blocks: [{ type: "text", content, stage: "end" }],
        },
      ]);
    };

    try {
      const breakdown = await agent.getContextBreakdown();
      // The report was built from the session that was active when the command
      // ran; if it moved on (/resume, /clear) the numbers belong to another
      // conversation, so drop them instead of pasting them onto the new one.
      if (agent.sessionId !== sessionAtRequest) return;
      showResult(formatContextBreakdown(breakdown));
    } catch (error) {
      showResult(
        `Failed to read context usage: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }, []);

  // /export: render the conversation's transcript to plain text and hand it to
  // the clipboard or a `.txt` file. The text is read from the session's own
  // transcript, not from `agent.messages` — the latter starts after the last
  // compaction (`refreshMessages`), and an export that silently drops everything
  // before the compression point would be a lie. Every outcome lands in the
  // conversation as a UI-only message, same display path as /rename.
  const showExportResult = useCallback((content: string) => {
    setMessages((prev) => [
      ...prev,
      {
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
        role: "assistant",
        timestamp: new Date().toISOString(),
        blocks: [{ type: "text", content, stage: "end" }],
      },
    ]);
  }, []);

  const saveExportToFile = useCallback(
    async (filename: string) => {
      setExportDialog(null);
      // "The current directory" is the session's live workdir (the one Bash
      // spawns in), not `process.cwd()` — after a `cd` they differ.
      const target = join(
        agentRef.current?.currentWorkdir ?? process.cwd(),
        ensureTxtExtension(filename),
      );
      try {
        await writeFile(target, exportContentRef.current, "utf8");
        showExportResult(`Conversation exported to: ${target}`);
      } catch (error) {
        showExportResult(
          `Failed to export conversation: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    },
    [showExportResult],
  );

  const copyExportToClipboard = useCallback(async () => {
    setExportDialog(null);
    const copied = await setClipboardText(exportContentRef.current);
    if (copied) {
      showExportResult("Conversation copied to clipboard");
      return;
    }
    // `setClipboardText` writes an OSC 52 sequence and reports whether it could
    // write at all; it cannot know whether the terminal honoured it. Its
    // contract (utils/clipboard.ts) is that a caller with another place to put
    // the text points there instead of failing silently.
    showExportResult(
      "Failed to copy conversation to clipboard: this terminal did not accept the clipboard sequence. Use /export <filename> to save it to a file instead.",
    );
  }, [showExportResult]);

  // Esc on the option list cancels the export and says so, like Claude Code.
  const closeExportDialog = useCallback(() => {
    setExportDialog(null);
    showExportResult("Export cancelled");
  }, [showExportResult]);

  const exportTranscript = useCallback(
    async (args?: string) => {
      const agent = agentRef.current;
      if (!agent) return;

      let exported;
      try {
        exported = await agent.exportTranscript();
      } catch (error) {
        if (error instanceof TranscriptUnavailableError) {
          // Two reasons, two different answers: a cleaned-up transcript is a
          // normal end state (`cleanupPeriodDays`, default 30 days), a read
          // failure is a bug the user cannot fix by waiting.
          showExportResult(describeTranscriptUnavailable(error));
          return;
        }
        showExportResult(
          `Failed to export conversation: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return;
      }

      if (exported.messages.length === 0) {
        showExportResult(
          "Nothing to export yet: this conversation has no messages.",
        );
        return;
      }

      exportContentRef.current = await renderTranscriptPlainText(
        exported.messages,
      );

      // `/export <filename>` writes straight to that file, skipping the picker
      // (Claude Code's `/export <filename>` branch).
      const filename = (args ?? "").trim();
      if (filename) {
        await saveExportToFile(filename);
        return;
      }

      setExportDialog({
        defaultFilename: buildExportFilename(exported.messages, new Date()),
        stats: exported.stats,
      });
    },
    [showExportResult, saveExportToFile],
  );

  // /resume: switch to another conversation without leaving the process. The
  // session id and its on-disk project directory move together, so the next
  // message is appended to the target's own transcript. A failed restore leaves
  // the current session untouched and only surfaces a notice.
  const resumeSession = useCallback(
    async (sessionId: string, resumeWorkdir?: string) => {
      const agent = agentRef.current;
      if (!agent) return;

      try {
        await agent.restoreSession(
          sessionId,
          resumeWorkdir ? { workdir: resumeWorkdir } : undefined,
        );
      } catch (error) {
        // UI-only notice (same display path as /context's report): nothing was
        // switched, so nothing about the failed target is persisted.
        setMessages((prev) => [
          ...prev,
          {
            id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
            role: "assistant",
            timestamp: new Date().toISOString(),
            blocks: [
              {
                type: "notice",
                level: "error",
                content: `Failed to resume conversation: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              },
            ],
          },
        ]);
        return;
      }

      setSessionId(agent.sessionId);
      setWorkingDirectory(agent.currentWorkdir);
      setWorkspaceRoot(agent.workspaceRoot);
      setIsLoading(agent.isLoading);
      syncSessionTitle(agent);
      // `/focus` 的覆盖随 sessionId 在 `onSessionIdChange` 里一起回到持久默认，
      // 这里不再单独复位。
      refreshMessages();
      forceRemount();
    },
    [syncSessionTitle, forceRemount, refreshMessages],
  );

  // Unified interrupt method, interrupt both AI messages and command execution
  const abortMessage = useCallback(() => {
    abortedTurnRef.current = true;
    agentRef.current?.abortMessage();
  }, []);

  const recallQueuedMessage = useCallback((): QueuedMessage | null => {
    return agentRef.current?.recallQueuedMessage() ?? null;
  }, []);

  const removeQueuedMessageById = useCallback((id: string): boolean => {
    return agentRef.current?.removeQueuedMessageById(id) ?? false;
  }, []);

  // Permission management methods
  const setPermissionMode = useCallback((mode: PermissionMode) => {
    // 记下来：会话还没建起来时（新对话的 agent 还在异步初始化），这次选择只能
    // 交给 `initializeAgent` 在建会话时带上（见 `pendingPermissionModeRef`）。
    pendingPermissionModeRef.current = mode;
    setPermissionModeState((prev) => {
      if (prev === mode) return prev;
      if (agentRef.current && agentRef.current.getPermissionMode() !== mode) {
        agentRef.current.setPermissionMode(mode);
      }
      return mode;
    });
  }, []);

  // /plan command handler:
  // - Outside plan mode: switch to plan mode, wait for the plan file path
  //   (generated asynchronously by PlanManager), then either send the given
  //   description as a message (starting a plan query) or show a confirmation.
  // - Inside plan mode: display the current plan file contents; `/plan open`
  //   is not supported on any end.
  const handlePlanCommand = useCallback(
    async (args?: string) => {
      const agent = agentRef.current;
      const description = args?.trim() ?? "";
      const argList = description.split(/\s+/).filter(Boolean);
      const wantsOpen = argList[0] === "open";

      if (permissionMode !== "plan") {
        setPermissionMode("plan");
        // Wait for the plan file path to be generated before triggering a
        // query so the model always receives the plan file location.
        const planPath = await agent?.awaitPlanFilePath();

        if (description && !wantsOpen) {
          await sendMessage(description);
          return;
        }
        setPlanView({ message: "Enabled plan mode", path: planPath });
        return;
      }

      // Already in plan mode — display the current plan file contents.
      const planPath =
        agent?.getPlanFilePath() ?? (await agent?.awaitPlanFilePath());
      if (!planPath) {
        setPlanView({ message: "No plan written yet." });
        return;
      }
      try {
        const content = await readFile(planPath, "utf8");
        setPlanView({ path: planPath, content });
      } catch (error) {
        logger.warn("Failed to read plan file:", error);
        setPlanView({ message: "No plan written yet." });
      }
    },
    [permissionMode, sendMessage, setPermissionMode],
  );

  // MCP management methods - delegate to Agent
  const connectMcpServer = useCallback(async (serverName: string) => {
    return (await agentRef.current?.connectMcpServer(serverName)) ?? false;
  }, []);

  const disconnectMcpServer = useCallback(async (serverName: string) => {
    return (await agentRef.current?.disconnectMcpServer(serverName)) ?? false;
  }, []);

  const reconnectMcpServer = useCallback(async (serverName: string) => {
    return (await agentRef.current?.reconnectMcpServer(serverName)) ?? false;
  }, []);

  const setMcpServerEnabled = useCallback(
    async (serverName: string, enabled: boolean) => {
      return (
        (await agentRef.current?.setMcpServerEnabled(serverName, enabled)) ?? {
          ok: false,
          error: "会话还没有准备好",
        }
      );
    },
    [],
  );

  // Authorization actions the MCP panel drives in place. All three are plain Agent calls: the panel owns the interaction,
  // the SDK owns the flow and the credential file, so there is no second
  // implementation of OAuth in the CLI.
  const reauthorizeMcpServer = useCallback(async (serverName: string) => {
    return (await agentRef.current?.reauthorizeMcpServer(serverName)) ?? false;
  }, []);

  const completeMcpAuthorization = useCallback(
    async (serverName: string, value: string) => {
      const result = await agentRef.current?.completeMcpAuthorization(
        serverName,
        value,
      );
      return result?.ok ?? false;
    },
    [],
  );

  const clearMcpAuthorization = useCallback(async (serverName: string) => {
    return (
      (await agentRef.current?.clearMcpAuthorization(serverName)) ?? {
        ok: false,
        revoked: false,
        kept: 0,
        error: "会话还没有准备好",
      }
    );
  }, []);

  // Background task management methods - delegate to Agent
  const getBackgroundTaskOutput = useCallback((taskId: string) => {
    if (!agentRef.current) return null;
    return agentRef.current.getBackgroundTaskOutput(taskId);
  }, []);

  const stopBackgroundTask = useCallback((taskId: string) => {
    if (!agentRef.current) return false;
    return agentRef.current.stopBackgroundTask(taskId);
  }, []);

  // 单个 agent 的活动日志尾部：CLI 内嵌 Agent，所以直接读，不经过命令通道。读不到就是空串。
  const getWorkflowAgentActivity = useCallback(
    (runId: string, agentIndex: number) => {
      if (!agentRef.current) return "";
      return agentRef.current.getWorkflowAgentActivity(runId, agentIndex)
        .activity;
    },
    [],
  );

  const saveWorkflowScript = useCallback(
    async (
      runId: string,
      options: { name: string; scope: "project" | "user"; overwrite?: boolean },
    ) => {
      if (!agentRef.current) {
        throw new Error("Agent not available");
      }
      return agentRef.current.saveWorkflowScript(runId, options);
    },
    [],
  );

  const hasSlashCommand = useCallback((commandId: string) => {
    if (!agentRef.current) return false;
    return agentRef.current.hasSlashCommand(commandId);
  }, []);

  // 关掉当前这条；队列里还有就直接顶上下一条（reducer 里一次提交完成，不再像
  // 以前那样先置空、等一个 effect 再开下一条）。
  const hideConfirmation = useCallback(() => {
    dispatchConfirmation({ type: "settle" });
  }, []);

  const handleConfirmationDecision = useCallback(
    (decision: PermissionDecision) => {
      if (currentConfirmation) {
        currentConfirmation.resolver(decision);
      }
      hideConfirmation();
    },
    [currentConfirmation, hideConfirmation],
  );

  const handleConfirmationCancel = useCallback(() => {
    if (currentConfirmation) {
      currentConfirmation.reject();
    }
    abortedTurnRef.current = true;
    agentRef.current?.abortMessage();
    hideConfirmation();
  }, [currentConfirmation, hideConfirmation]);

  const backgroundCurrentTask = useCallback(() => {
    void agentRef.current?.backgroundCurrentTask();
  }, []);

  const handleRewindSelect = useCallback(
    async (index: number) => {
      if (agentRef.current) {
        try {
          await agentRef.current.truncateHistory(index);
          syncSessionTitle(agentRef.current);
          refreshMessages();
          forceRemount();
        } catch (error) {
          logger.error("Failed to rewind:", error);
        }
      }
    },
    [syncSessionTitle, forceRemount, refreshMessages],
  );

  const getRewindCheckpoints = useCallback(async () => {
    if (agentRef.current) {
      return await agentRef.current.getRewindCheckpoints();
    }
    return [];
  }, []);

  const getGatewayConfig = useCallback(() => {
    if (!agentRef.current) {
      return { baseURL: "" };
    }
    return agentRef.current.getGatewayConfig();
  }, []);

  const getModelConfig = useCallback(() => {
    if (!agentRef.current) {
      return { model: "", fastModel: "" };
    }
    return agentRef.current.getModelConfig();
  }, []);

  const getConfiguredModels = useCallback(() => {
    if (!agentRef.current) {
      return [];
    }
    return agentRef.current.getConfiguredModels().map((m) => m.name);
  }, []);

  const setModel = useCallback((model: string) => {
    if (agentRef.current) {
      void agentRef.current.setModel(model);
      setCurrentModelState(model);
    }
  }, []);

  // Listen for Ctrl+O hotkey to toggle collapse/expand state and ESC to cancel confirmation
  useInput((input, key) => {
    if (key.ctrl && input === "o") {
      // Use ref to get the current value to avoid stale closure
      const nextExpanded = !isExpandedRef.current;
      setIsExpanded(nextExpanded);
      isExpandedRef.current = nextExpanded;

      if (nextExpanded) {
        // Transitioning to EXPANDED: Freeze the current view
        // Incremental updates are skipped while expanded (isExpandedRef guard)
      } else {
        // Transitioning to COLLAPSED: Restore from agent's actual state
        refreshMessages();
      }
      // Force remount to ensure Static items re-render
      forceRemount();
    }

    if (key.ctrl && input === "t") {
      setIsTaskListVisible((prev) => !prev);
    }

    // Handle ESC key to cancel confirmation
    if (key.escape && isConfirmationVisible) {
      handleConfirmationCancel();
    }
  });

  const contextValue: ChatContextType = {
    messages,
    isLoading,
    isExpanded,
    focusView,
    toggleFocusView,
    prefersReducedMotion,
    isTaskListVisible,
    setIsTaskListVisible,
    isBtwActive,
    setIsBtwActive,
    queuedMessages,
    sessionId,
    customTitle,
    sessionTopic,
    sendMessage,
    askBtw,
    clearMessages,
    compact,
    showContextBreakdown,
    renameSession,
    branchSession,
    resumeSession,
    abortMessage,
    recallQueuedMessage,
    removeQueuedMessageById,
    latestTotalTokens,
    contextWindow,
    maxOutputTokens,
    currentModel,
    configuredModels,
    getConfiguredModels,
    setModel,
    isCompacting,
    compactionStream,
    mcpServers: mcpServerStatuses,
    connectMcpServer,
    disconnectMcpServer,
    reconnectMcpServer,
    setMcpServerEnabled,
    reauthorizeMcpServer,
    completeMcpAuthorization,
    clearMcpAuthorization,
    backgroundTasks,
    workflowRuns,
    getWorkflowAgentActivity,
    saveWorkflowScript,
    tasks,
    getBackgroundTaskOutput,
    stopBackgroundTask,
    slashCommands,
    hasSlashCommand,
    agentDefinitions,
    skills,
    hooks,
    permissionMode,
    setPermissionMode,
    planView,
    setPlanView,
    handlePlanCommand,
    exportTranscript,
    exportDialog,
    copyExportToClipboard,
    saveExportToFile,
    closeExportDialog,
    isConfirmationVisible,
    hasPendingConfirmations: confirmationQueue.length > 0,
    confirmingTool,
    showConfirmation,
    hideConfirmation,
    handleConfirmationDecision,
    handleConfirmationCancel,
    backgroundCurrentTask,
    remountKey,
    forceRemount,
    handleRewindSelect,
    getRewindCheckpoints,

    getGatewayConfig,
    getModelConfig,
    workingDirectory,
    workspaceRoot,
    version,
    workdir,
    reloadPlugins,
    notifyPluginChange,
    hint,
  };

  return (
    <ChatContext.Provider value={contextValue}>{children}</ChatContext.Provider>
  );
};
