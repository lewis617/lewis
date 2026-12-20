/**
 * StdioAgent — lewis desktop host-side typed wrapper around a daemon transport
 * that mirrors the engine Agent API.
 *
 * Ported/trimmed for the lewis daemon: every session-scoped request carries
 * this.sessionId on the JSON-RPC envelope so the daemon routes it to the right
 * session.
 */

import type {
  Message,
  NoticeLevel,
  NoticeScope,
  Task,
  BackgroundTaskSummary,
  SerializableWorkflowRun,
  QueuedMessage,
  McpServerStatus,
  PermissionMode,
  PermissionDecision,
  ToolPermissionContext,
  ToolBlockUpdateCallbackParams,
  SlashCommandInfo,
  HostSurface,
  SubagentConfiguration,
  SkillMetadata,
  ContextBreakdown,
  ContextUsage,
  SessionUsage,
  ConfiguredModel,
  ServerNotificationMethod,
  MessageWindow,
  MessageWindowResult,
  MessageThreadSummary,
  TranscriptOutlineEntry,
  TranscriptExportArchive,
  UserImage,
  InitializeParams,
  InitializeResult,
  BtwAskOptions,
  BtwHistoryTurn,
} from "@lewis617/lewis/host";
import type { RpcClient } from "./transport";
import type { NotificationRouter } from "./notificationRouter";

export interface UpdateConfigParams {
  apiKey?: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
  model?: string;
  fastModel?: string;
}

export interface StdioAgentCallbacks {
  onUserMessageAdded?: (message: Message) => void;
  onAssistantMessageAdded?: (message: Message) => void;
  onAssistantMessageDiscarded?: (messageId: string) => void;
  onAssistantContentUpdated?: (params: {
    messageId: string;
    chunk: string;
    stage: "streaming" | "end";
  }) => void;
  onAssistantReasoningUpdated?: (params: {
    messageId: string;
    chunk: string;
    stage: "streaming" | "end";
  }) => void;
  onToolBlockUpdated?: (params: ToolBlockUpdateCallbackParams) => void;
  onNoticeAdded?: (notice: {
    level: NoticeLevel;
    content: string;
    scope?: NoticeScope;
  }) => void;
  onCompactBlockAdded?: (content: string, message?: Message) => void;
  onCompactionStateChange?: (isCompacting: boolean) => void;
  onCompactionContentUpdate?: (content: string) => void;
  onPlanFileUpdated?: (content: string) => void;
  onLoadingChange?: (loading: boolean) => void;
  onContextUsage?: (usage: ContextUsage) => void;
  onCommandRunningChange?: (running: boolean) => void;
  onQueuedMessagesChange?: (messages: QueuedMessage[]) => void;
  onTasksChange?: (tasks: Task[]) => void;
  onBackgroundTasksChange?: (tasks: BackgroundTaskSummary[]) => void;
  onSessionIdChange?: (sessionId: string) => void;
  onPermissionModeChange?: (mode: PermissionMode) => void;
  onMcpServersChange?: (servers: McpServerStatus[]) => void;
  onWorkdirChange?: (workdir: string) => void;
  onWorkspaceRootChange?: (workspaceRoot: string) => void;
  onNotificationMessageAdded?: (params: {
    taskId: string;
    taskType: string;
    status: string;
    summary: string;
    message?: Message;
  }) => void;
  onPermissionRequest?: (
    requestId: string,
    context: ToolPermissionContext,
  ) => void;
  onPermissionResolved?: (requestId: string) => void;
  onBtwContent?: (params: {
    question: string;
    content: string;
    type: "thinking" | "content";
    requestId?: string;
  }) => void;
}

function isRetryableDestroyRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("is being reconfigured");
}

export class StdioAgent {
  // ── Cached state (synchronous access) ──
  public sessionId: string | undefined;
  public currentWorkdir: string | undefined;
  /**
   * Initialize-time cwd — the session's stable root. Unlike
   * `currentWorkdir` it is never overwritten by the workdirChange
   * notification (bash cd), so @file search and the /status workdir stay
   * anchored to the project root.
   *
   * Re-attaching a session that is still running elsewhere (a daemon session
   * left behind by another client or an earlier window) is the case the
   * distinction exists for: the process there may have `cd`'d away long ago, so
   * the reply carries the root separately instead of reusing its live cwd.
   */
  public sessionCwd: string | undefined;
  /**
   * The working tree the session works in right now: starts at `sessionCwd`
   * and follows the session's own relocations (EnterWorktree / ExitWorktree),
   * never a Bash `cd`. Surfaces that show "the project the user is looking at"
   * — diff panel, file-panel tree root, `@` file search — read this; durable
   * identity (sidebar grouping, project-scoped config, session files) keeps
   * reading `sessionCwd`.
   */
  public workspaceRoot: string | undefined;
  /**
   * The main repository root when `sessionCwd` is a linked git worktree, else
   * undefined. Grouping a worktree conversation under the repo it was forked
   * from must not depend on the host having an index entry for it — a session
   * picked off disk (`/resume`) has none.
   */
  public sessionRepoRoot: string | undefined;
  /**
   * The worktree this session was created in, as the engine derived it from the
   * session root. Hosts that keep their own worktree record (the desktop index)
   * use this as the fallback for a session they never created — a `/resume`
   * pick off disk — so deleting that session still removes its worktree.
   */
  public sessionWorktree: InitializeResult["worktree"] | undefined;
  public latestTotalTokens = 0;
  /**
   * Context-usage percentage reported with the most recent getMessages pull.
   * A host whose webview was re-created long after the last token change gets
   * no contextUsage notification, so it replays this on webviewReady instead.
   */
  public contextUsagePercent: number | undefined;
  public permissionMode: PermissionMode | undefined;
  /**
   * Totals for the thread behind this list (message count, first user body,
   * newest timestamp), refreshed on every `getMessages()` pull — the pulled
   * list itself cannot answer any of them, and it is discarded after the call.
   */
  public threadSummary: MessageThreadSummary | undefined;
  public queuedMessages: QueuedMessage[] = [];
  public tasks: Task[] = [];
  public backgroundTasks: BackgroundTaskSummary[] = [];
  public isStreaming = false;
  public isCommandRunning = false;
  public isCompacting = false;

  private client: RpcClient;
  private router: NotificationRouter;
  private callbacks: StdioAgentCallbacks;

  constructor(
    client: RpcClient,
    router: NotificationRouter,
    callbacks: StdioAgentCallbacks,
  ) {
    this.client = client;
    this.router = router;
    this.callbacks = callbacks;
  }

  // ── Lifecycle ─────────────────────────────────────────────────

  async initialize(params: InitializeParams): Promise<InitializeResult> {
    const result = (await this.client.request(
      "initialize",
      params,
    )) as InitializeResult;
    this.sessionId = result.sessionId;
    this.currentWorkdir = result.currentWorkdir;
    // The reply's own root wins: a re-attached live session reports its current
    // (possibly cd-drifted) cwd as `currentWorkdir`, and only `sessionCwd`
    // can say which project the conversation belongs to.
    this.sessionCwd = result.sessionCwd ?? result.currentWorkdir;
    // Older daemons do not send `workspaceRoot`; the session root is then the
    // best available answer (same value they would report, minus worktree
    // relocations).
    this.workspaceRoot = result.workspaceRoot ?? this.sessionCwd;
    this.sessionRepoRoot = result.repoRoot;
    this.sessionWorktree = result.worktree;
    this.permissionMode = result.permissionMode;
    this.latestTotalTokens = result.latestTotalTokens;
    // A fresh session has no usage yet; don't let a previous session's
    // percentage survive into this agent.
    this.contextUsagePercent = undefined;
    // Register with the router so subsequent notifications are routed here
    this.router.register(this.sessionId, this);
    return result;
  }

  /**
   * Tear the session's agent down in the engine.
   *
   * "Best effort" only covers a peer that is already gone — then the agent (and
   * everything it spawned) died with it. A refusal from a *live* engine is a
   * different thing: `AgentBridge.destroy` refuses while a config-reload rebuild
   * owns the session, and every caller of this method has already dropped its
   * own reference to the agent (pool entry, router entry, sidebar index), so
   * accepting the refusal leaves a live agent — and its MCP process tree —
   * unreachable until the process exits (issue #2758; spec ecosystem/mcp.md
   * 边界情况「销毁请求被拒必须有兜底」). Retry across the rebuild window, then
   * throw so the host can log the leak instead of hiding it.
   */
  async destroy(): Promise<void> {
    if (this.sessionId) {
      this.router.unregister(this.sessionId);
    }
    // NOTE: do NOT dispose the shared client — other sessions may still use it
    const deadline = Date.now() + 10_000;
    let delay = 250;
    for (;;) {
      try {
        await this.client.request("destroy", undefined, this.sessionId);
        return;
      } catch (error) {
        if (!isRetryableDestroyRefusal(error)) {
          // Process may have already exited; best-effort
          return;
        }
        if (Date.now() > deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 2000);
      }
    }
  }

  async restoreSession(sessionId: string): Promise<void> {
    await this.client.request("restoreSession", { sessionId }, this.sessionId);
  }

  /**
   * Set this session's custom title (spec session-management.md「会话自定义标题
   * （重命名）」). The title is appended to the session's own JSONL file as a
   * reserved `custom-title` entry, so every host reading that file sees it.
   */
  async renameSession(title: string): Promise<void> {
    await this.client.request(
      "renameSession",
      {
        sessionId: this.sessionId,
        // The session file lives under the session root; a cwd drifted by `cd`
        // inside a turn must not address it (see sessionCwd).
        workdir: this.sessionCwd ?? this.currentWorkdir,
        title,
      },
      this.sessionId,
    );
  }

  async updateConfig(
    params: UpdateConfigParams,
  ): Promise<{ sessionId: string }> {
    const oldSessionId = this.sessionId;
    const result = (await this.client.request(
      "updateConfig",
      params,
      this.sessionId,
    )) as { sessionId: string };
    // If sessionId changed, re-register with the router
    if (oldSessionId && result.sessionId !== oldSessionId) {
      this.router.unregister(oldSessionId);
      this.sessionId = result.sessionId;
      this.router.register(this.sessionId, this);
      // Sync the host session state: the bridge may have downgraded to a
      // fresh session (session file missing on recreate). Without this the
      // host keeps the destroyed sessionId and every later request fails
      // with "Session not found".
      this.callbacks.onSessionIdChange?.(this.sessionId);
    }
    return result;
  }

  // ── Messages ──────────────────────────────────────────────────

  async sendMessage(
    text: string,
    images?: UserImage[],
    force?: boolean,
  ): Promise<void> {
    await this.client.request(
      "sendMessage",
      { text, images, force },
      this.sessionId,
    );
  }

  async bang(command: string): Promise<void> {
    await this.client.request("bang", { command }, this.sessionId);
  }

  /**
   * Interrupt the running turn. Queued input survives unless the caller asks
   * for it to be dropped too — hosts use `{ clearQueue: true, resumeQueue:
   * false }` for "this conversation is being replaced" paths (clear chat,
   * restore session, config rebuild), not for a plain Stop.
   */
  async abortMessage(options?: {
    clearQueue?: boolean;
    resumeQueue?: boolean;
  }): Promise<void> {
    await this.client.request("abortMessage", options, this.sessionId);
  }

  async clearMessages(): Promise<void> {
    await this.client.request("clearMessages", undefined, this.sessionId);
  }

  async compact(customInstructions?: string): Promise<void> {
    await this.client.request(
      "compact",
      { customInstructions },
      this.sessionId,
    );
  }

  /**
   * 「从这条消息 Fork」（spec ui/message-actions.md）：复制转录到该消息**所在
   * 那一轮结束**为止；不给切点就是从末尾派生，与 CLI 的 `/branch` 同一个操作。
   *
   * `mode` 决定派生之后当前这条会话怎么办（见 `Agent.branchSession`）：桌面端
   * 不传，由宿主按自己的会话承载能力决定；只有一条会话槽位的宿主显式传
   * `"interrupt"`。
   *
   * 返回新会话的 id 与标题；空对话、或 `"switch"` 档正在跑一轮时是 null。
   */
  async branchSession(
    upToMessageId?: string,
    mode?: "switch" | "interrupt" | "detach",
    /**
     * 派生会话的**会话起点**（`SessionWorkdir`）：宿主为它另建了一棵 worktree
     * 时传这个新目录，缺省则沿用本会话的会话起点（spec
     * `commands/branch-command.md`「派生不继承源会话的 worktree 归属」）。
     */
    workdir?: string,
  ): Promise<{ sessionId: string; title: string } | null> {
    return (await this.client.request(
      "branchSession",
      workdir === undefined
        ? { upToMessageId, mode }
        : { upToMessageId, mode, workdir },
      this.sessionId,
    )) as { sessionId: string; title: string } | null;
  }

  async rewindToMessage(messageId: string): Promise<{ inputContent: string }> {
    return (await this.client.request(
      "rewindToMessage",
      { messageId },
      this.sessionId,
    )) as { inputContent: string };
  }

  async askBtw(question: string, options?: BtwAskOptions): Promise<string> {
    const params: {
      question: string;
      history?: BtwHistoryTurn[];
      requestId?: string;
      segmentId?: string;
    } = { question };
    if (options?.history && options.history.length > 0) {
      params.history = options.history;
    }
    if (options?.requestId) params.requestId = options.requestId;
    if (options?.segmentId) params.segmentId = options.segmentId;
    return (await this.client.request(
      "askBtw",
      params,
      this.sessionId,
    )) as string;
  }

  /**
   * 丢弃一段侧聊（spec commands/btw-command.md「侧聊分段与上下文冻结」场景 6）：
   * 引擎侧释放该段冻结的父对话前缀，并中止仍在途的那一轮。关闭面板时调用；迟到
   * 的回包由界面按 `requestId` 丢弃。
   */
  async closeBtw(segmentId: string): Promise<void> {
    await this.client.request("closeBtw", { segmentId }, this.sessionId);
  }

  async removeQueuedMessage(index: number): Promise<void> {
    await this.client.request("deleteQueuedMessage", { index }, this.sessionId);
  }

  async updateQueuedMessageById(
    id: string,
    patch: {
      content?: string;
      images?: UserImage[];
      type?: "message" | "bang";
    },
  ): Promise<boolean> {
    const result = (await this.client.request(
      "updateQueuedMessage",
      { id, text: patch.content, images: patch.images },
      this.sessionId,
    )) as { ok: boolean };
    return result?.ok ?? false;
  }

  async removeQueuedMessageById(id: string): Promise<void> {
    await this.client.request(
      "deleteQueuedMessageById",
      { id },
      this.sessionId,
    );
  }

  /**
   * 取整份列表（= 最近一次压缩 + 它之后的消息）。**不留缓存**：这份数组只在
   * 调用方手里活一次（宿主推给渲染进程、导出读完即走），这之后宿主对消息内容
   * 零状态（spec ui/message-rendering-system.md「宿主不保留消息内容，用的时候
   * 现取」）。
   *
   * 顺带刷新两项**状态**（不是消息内容，宿主可以留着）：`threadSummary`
   * （标题与统计）与 `contextUsagePercent`（用量环）。
   */
  async getMessages(): Promise<Message[]>;
  /**
   * 带参数取数（`since` 重连补差 / `before` + `limit` 按页往回翻）。回包是分页结
   * 果（`messages` / `hasMore` / `anchorLost`），上面那两项状态照样刷新——首屏那
   * 一页也走这条路，宿主拿标题与用量环只靠它。
   */
  async getMessages(window: MessageWindow): Promise<MessageWindowResult>;
  async getMessages(
    window?: MessageWindow,
  ): Promise<Message[] | MessageWindowResult> {
    const result = (await this.client.request(
      "getMessages",
      window,
      this.sessionId,
    )) as MessageWindowResult;
    if (result.threadSummary) {
      this.threadSummary = result.threadSummary;
    }
    // Assigned even when absent: a fresh session's first pull carries no usage,
    // and the host replays whatever is here on webviewReady — keeping the last
    // session's number would paint the ring with someone else's usage.
    this.contextUsagePercent = result.contextUsagePercent;
    return window ? result : result.messages;
  }

  /**
   * 会话消息大纲的索引（spec ui/transcript-outline.md 场景 16）：整份转录里每条
   * 带文本用户消息的 id 与文本首段，按出现顺序。
   *
   * 与 `getMessages` 不同，它不刷新 `threadSummary` / `contextUsagePercent`——那两
   * 项状态属于消息取数，索引只回答「有哪些问句」。
   */
  async getTranscriptOutline(): Promise<TranscriptOutlineEntry[]> {
    return (await this.client.request(
      "getTranscriptOutline",
      undefined,
      this.sessionId,
    )) as TranscriptOutlineEntry[];
  }

  /**
   * `/export` for a host that writes an archive: the CLI child reads **its own**
   * session transcript (a remote session's lives on the remote disk, which the
   * desktop main process cannot open) and answers with the readable version,
   * the manifest and the raw transcript bytes.
   *
   * Unlike `Agent.exportTranscript()` (which returns the parsed thread for the
   * CLI's own text renderer), this crosses the wire — hence `Archive` in the
   * name: the caller gets the packed pieces, not the message list.
   */
  async exportTranscriptArchive(params: {
    appVersion?: string;
    platform?: string;
  }): Promise<TranscriptExportArchive> {
    return (await this.client.request(
      "exportTranscript",
      params,
      this.sessionId,
    )) as TranscriptExportArchive;
  }

  async listRewindCheckpoints(): Promise<{
    checkpoints: Array<{ id: string; content: string }>;
  }> {
    return (await this.client.request(
      "listRewindCheckpoints",
      undefined,
      this.sessionId,
    )) as { checkpoints: Array<{ id: string; content: string }> };
  }

  async getConfiguredModels(): Promise<{
    models: ConfiguredModel[];
    currentModel: string | undefined;
  }> {
    return (await this.client.request(
      "getConfiguredModels",
      undefined,
      this.sessionId,
    )) as { models: ConfiguredModel[]; currentModel: string | undefined };
  }

  async setModel(model: string): Promise<void> {
    await this.client.request("setModel", { model }, this.sessionId);
  }

  // ── Permissions ───────────────────────────────────────────────

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    await this.client.request("setPermissionMode", { mode }, this.sessionId);
  }

  /** Returns cached permission mode (updated via notification). */
  getPermissionMode(): PermissionMode | undefined {
    return this.permissionMode;
  }

  /**
   * Reads the session's current plan file (path + contents). Used by the
   * /plan command to display the plan when already in plan mode; the CLI side
   * awaits the path if it is still being generated after setPermissionMode.
   */
  async getPlanFile(): Promise<{
    path: string | null;
    content: string | null;
  }> {
    return (await this.client.request(
      "getPlanFile",
      undefined,
      this.sessionId,
    )) as { path: string | null; content: string | null };
  }

  sendPermissionResponse(
    requestId: string,
    decision: PermissionDecision,
  ): void {
    this.client.notify(
      "permissionResponse",
      { requestId, decision },
      this.sessionId,
    );
  }

  async getBackgroundTaskOutput(taskId: string): Promise<{
    stdout: string;
    stderr: string;
    status: string;
    outputPath?: string;
    type: string;
    exitCode?: number;
  } | null> {
    const result = (await this.client.request(
      "getBackgroundTaskOutput",
      { taskId },
      this.sessionId,
    )) as {
      output: {
        stdout: string;
        stderr: string;
        status: string;
        outputPath?: string;
        type: string;
        exitCode?: number;
      } | null;
    };
    return result.output;
  }

  async stopBackgroundTask(taskId: string): Promise<boolean> {
    const result = (await this.client.request(
      "stopBackgroundTask",
      { taskId },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  async backgroundCurrentTask(): Promise<void> {
    await this.client.request(
      "backgroundCurrentTask",
      undefined,
      this.sessionId,
    );
  }

  async getWorkflowRuns(): Promise<SerializableWorkflowRun[]> {
    const result = (await this.client.request(
      "getWorkflowRuns",
      undefined,
      this.sessionId,
    )) as { runs: SerializableWorkflowRun[] };
    return result?.runs ?? [];
  }

  async stopWorkflowRun(runId: string): Promise<boolean> {
    const result = (await this.client.request(
      "stopWorkflowRun",
      { runId },
      this.sessionId,
    )) as { success: boolean };
    return result?.success ?? false;
  }

  /**
   * Tail of one agent's activity log (spec `multi-agent/workflow.md`
   * 「查看单个 agent 的执行详情」). Missing run/index/file answers with an empty
   * tail instead of an error.
   */
  async getWorkflowAgentActivity(
    runId: string,
    agentIndex: number,
  ): Promise<{ activity: string }> {
    const result = (await this.client.request(
      "getWorkflowAgentActivity",
      { runId, agentIndex },
      this.sessionId,
    )) as { activity?: string };
    return { activity: result?.activity ?? "" };
  }

  // ── Additional directories ────────────────────────────────────

  /**
   * Directories this session may read/write outside its workdir — the
   * `permissions.additionalDirectories` entries plus any granted for the
   * session only, deduplicated. Exactly what the system prompt lists and what
   * the Safe Zone check uses.
   */
  async getAdditionalDirectories(): Promise<string[]> {
    const result = (await this.client.request(
      "getAdditionalDirectories",
      undefined,
      this.sessionId,
    )) as { directories: string[] };
    return result.directories;
  }

  // ── MCP ───────────────────────────────────────────────────────

  async getMcpServers(): Promise<McpServerStatus[]> {
    const result = (await this.client.request(
      "getMcpServers",
      undefined,
      this.sessionId,
    )) as { servers: McpServerStatus[] };
    return result.servers;
  }

  async connectMcpServer(serverName: string): Promise<boolean> {
    const result = (await this.client.request(
      "connectMcpServer",
      { serverName },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  async disconnectMcpServer(serverName: string): Promise<boolean> {
    const result = (await this.client.request(
      "disconnectMcpServer",
      { serverName },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  /**
   * Finish an MCP authorization with a pasted callback URL / code (see
   * `Agent.completeMcpAuthorization`).
   */
  async completeMcpAuthorization(
    serverName: string,
    value: string,
  ): Promise<{ ok: boolean; error?: string }> {
    return (await this.client.request(
      "completeMcpAuthorization",
      { serverName, value },
      this.sessionId,
    )) as { ok: boolean; error?: string };
  }

  /** Re-authenticate an MCP server (drop the refused token, then dial). */
  async reauthorizeMcpServer(serverName: string): Promise<boolean> {
    const result = (await this.client.request(
      "reauthorizeMcpServer",
      { serverName },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  /** Clear this machine's authentication for one MCP server. */
  async clearMcpAuthorization(serverName: string): Promise<{
    ok: boolean;
    revoked: boolean;
    kept: number;
    note?: string;
    error?: string;
  }> {
    return (await this.client.request(
      "clearMcpAuthorization",
      { serverName },
      this.sessionId,
    )) as {
      ok: boolean;
      revoked: boolean;
      kept: number;
      note?: string;
      error?: string;
    };
  }

  async getMcpConfigPaths(): Promise<{
    userPath: string | null;
    projectPath: string | null;
  }> {
    const result = (await this.client.request(
      "getMcpConfigPaths",
      undefined,
      this.sessionId,
    )) as { userPath: string | null; projectPath: string | null };
    return result;
  }

  async removeMcpServer(
    scope: "user" | "project",
    serverName: string,
  ): Promise<boolean> {
    const result = (await this.client.request(
      "removeMcpServer",
      { scope, serverName },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  async deleteSkill(name: string): Promise<boolean> {
    const result = (await this.client.request(
      "deleteSkill",
      { name },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  async deleteSubagent(name: string): Promise<boolean> {
    const result = (await this.client.request(
      "deleteSubagent",
      { name },
      this.sessionId,
    )) as { success: boolean };
    return result.success;
  }

  async getHooksByScope(scope: "user" | "project" | "plugin"): Promise<{
    hooks: Partial<Record<string, unknown[]>>;
    configPath: string | null;
  }> {
    const result = (await this.client.request(
      "getHooksByScope",
      { scope },
      this.sessionId,
    )) as {
      hooks: Partial<Record<string, unknown[]>>;
      configPath: string | null;
    };
    return result;
  }

  async deleteHook(scope: "user" | "project", hookName: string): Promise<void> {
    await this.client.request(
      "deleteHook",
      { scope, hookName },
      this.sessionId,
    );
  }

  // ── Commands ──────────────────────────────────────────────────

  /**
   * The slash-command popup's rows. Pass `surface` (which front end is asking)
   * to also get that host's local commands — the machine keeps the one table
   * and filters it per request (spec ui/slash-commands.md 「弹窗里的宿主命令只有
   * 一份表」). Omitting it returns the agent's own commands only.
   */
  async getSlashCommands(surface?: HostSurface): Promise<SlashCommandInfo[]> {
    const result = (await this.client.request(
      "getSlashCommands",
      surface ? { surface } : undefined,
      this.sessionId,
    )) as { commands: SlashCommandInfo[] };
    return result.commands;
  }

  async getSubagentConfigurations(): Promise<SubagentConfiguration[]> {
    const result = (await this.client.request(
      "getSubagentConfigurations",
      undefined,
      this.sessionId,
    )) as { configurations: SubagentConfiguration[] };
    return result.configurations;
  }

  async getSkillMetadata(): Promise<SkillMetadata[]> {
    const result = (await this.client.request(
      "getSkillMetadata",
      undefined,
      this.sessionId,
    )) as { skills: SkillMetadata[] };
    return result.skills;
  }

  /**
   * `/context` 的报告数据（spec `commands/context-command.md`）。宿主的上下文
   * 面板与 CLI 的 `/context` 读同一份，避免两端各算一遍口径不一致。
   */
  async getContextBreakdown(): Promise<ContextBreakdown> {
    return (await this.client.request(
      "getContextBreakdown",
      undefined,
      this.sessionId,
    )) as ContextBreakdown;
  }

  /**
   * 会话用量快照：只读，字段原样过线。
   *
   * 字段原样过线——宿主与 webview 都不改名、不做单位换算（`startedAt` 是毫秒，
   * `context.percent` 已经是百分数）。要换算就该在 SDK 里换算，否则两端会各自
   * 猜一遍口径。
   */
  async getSessionUsage(): Promise<SessionUsage> {
    return (await this.client.request(
      "getSessionUsage",
      undefined,
      this.sessionId,
    )) as SessionUsage;
  }

  // ── Notification dispatch (called by NotificationRouter) ──────

  handleNotification(method: ServerNotificationMethod, params: unknown): void {
    switch (method) {
      case "userMessageAdded": {
        const p = params as { message: Message };
        if (p.message) this.callbacks.onUserMessageAdded?.(p.message);
        break;
      }
      case "assistantMessageAdded": {
        const p = params as { message: Message };
        if (p.message) this.callbacks.onAssistantMessageAdded?.(p.message);
        break;
      }
      case "assistantMessageDiscarded": {
        const p = params as { messageId: string };
        if (p.messageId) {
          this.callbacks.onAssistantMessageDiscarded?.(p.messageId);
        }
        break;
      }
      case "assistantContentUpdated":
        this.callbacks.onAssistantContentUpdated?.(
          params as {
            messageId: string;
            chunk: string;
            stage: "streaming" | "end";
          },
        );
        break;
      case "assistantReasoningUpdated":
        this.callbacks.onAssistantReasoningUpdated?.(
          params as {
            messageId: string;
            chunk: string;
            stage: "streaming" | "end";
          },
        );
        break;
      case "toolBlockUpdated":
        this.callbacks.onToolBlockUpdated?.(
          params as ToolBlockUpdateCallbackParams,
        );
        break;
      case "noticeAdded": {
        const p = params as {
          level: NoticeLevel;
          content: string;
          scope?: NoticeScope;
        };
        this.callbacks.onNoticeAdded?.({
          level: p.level,
          content: p.content,
          ...(p.scope === undefined ? {} : { scope: p.scope }),
        });
        break;
      }
      case "compactBlockAdded": {
        const p = params as { content: string; message?: Message };
        this.callbacks.onCompactBlockAdded?.(p.content, p.message);
        break;
      }
      case "compactionStateChange": {
        const p = params as { isCompacting: boolean };
        this.isCompacting = p.isCompacting;
        this.callbacks.onCompactionStateChange?.(p.isCompacting);
        break;
      }
      case "compactionContentUpdate": {
        const p = params as { content: string };
        this.callbacks.onCompactionContentUpdate?.(p.content);
        break;
      }
      case "planFileUpdated": {
        const p = params as { content: string };
        this.callbacks.onPlanFileUpdated?.(p.content);
        break;
      }
      case "loadingChange": {
        const p = params as {
          loading: boolean;
          latestTotalTokens: number;
        };
        if (p.latestTotalTokens !== undefined) {
          this.latestTotalTokens = p.latestTotalTokens;
        }
        this.isStreaming = p.loading;
        this.callbacks.onLoadingChange?.(p.loading);
        break;
      }
      case "contextUsage": {
        // 整份转交，不在这一层拆字段：环与卡片要的是同一个对象（percent 与
        // tokens/window 同源），拆开再拼就给了两条链路各自演化回去的机会。
        this.callbacks.onContextUsage?.(params as ContextUsage);
        break;
      }
      case "commandRunningChange": {
        const p = params as { running: boolean };
        this.isCommandRunning = p.running;
        this.callbacks.onCommandRunningChange?.(p.running);
        break;
      }
      case "queuedMessagesChange": {
        const p = params as { messages: QueuedMessage[] };
        this.queuedMessages = p.messages;
        this.callbacks.onQueuedMessagesChange?.(p.messages);
        break;
      }
      case "tasksChange": {
        const p = params as { tasks: Task[] };
        this.tasks = p.tasks;
        this.callbacks.onTasksChange?.(p.tasks);
        break;
      }
      case "backgroundTasksChange": {
        const p = params as { tasks: BackgroundTaskSummary[] };
        this.backgroundTasks = p.tasks;
        this.callbacks.onBackgroundTasksChange?.(p.tasks);
        break;
      }
      case "sessionIdChange": {
        const p = params as { sessionId: string };
        this.sessionId = p.sessionId;
        this.callbacks.onSessionIdChange?.(p.sessionId);
        break;
      }
      case "permissionModeChange": {
        const p = params as { mode: PermissionMode };
        this.permissionMode = p.mode;
        this.callbacks.onPermissionModeChange?.(p.mode);
        break;
      }
      case "mcpServersChange": {
        const p = params as { servers: McpServerStatus[] };
        this.callbacks.onMcpServersChange?.(p.servers);
        break;
      }
      case "workdirChange": {
        const p = params as { workdir: string };
        this.currentWorkdir = p.workdir;
        this.callbacks.onWorkdirChange?.(p.workdir);
        break;
      }
      case "workspaceRootChange": {
        const p = params as { workspaceRoot: string };
        this.workspaceRoot = p.workspaceRoot;
        this.callbacks.onWorkspaceRootChange?.(p.workspaceRoot);
        break;
      }
      case "notificationMessageAdded":
        this.callbacks.onNotificationMessageAdded?.(
          params as {
            taskId: string;
            taskType: string;
            status: string;
            summary: string;
            message?: Message;
          },
        );
        break;
      case "permissionRequest": {
        const p = params as {
          requestId: string;
          context: ToolPermissionContext;
        };
        this.callbacks.onPermissionRequest?.(p.requestId, p.context);
        break;
      }
      case "permissionResolved": {
        const p = params as { requestId: string };
        this.callbacks.onPermissionResolved?.(p.requestId);
        break;
      }
      case "btwContent": {
        const p = params as {
          question: string;
          content: string;
          type: "thinking" | "content";
          requestId?: string;
        };
        if (p) this.callbacks.onBtwContent?.(p);
        break;
      }
    }
  }
}
