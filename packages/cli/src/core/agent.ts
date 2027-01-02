import { ForegroundTaskManager } from "./managers/foregroundTaskManager.js";
import { MessageManager } from "./managers/messageManager.js";
import { AIManager } from "./managers/aiManager.js";
import { ToolManager } from "./managers/toolManager.js";
import { SubagentManager } from "./managers/subagentManager.js";
import { McpManager } from "./managers/mcpManager.js";
import { LspManager } from "./managers/lspManager.js";
import { BashModeManager } from "./managers/bashModeManager.js";
import { CronManager } from "./managers/cronManager.js";
import { BackgroundTaskManager } from "./managers/backgroundTaskManager.js";
import { ShellProcessReaper } from "./managers/shellProcessReaper.js";
import { MessageQueue, type QueuedMessage } from "./managers/messageQueue.js";
import { SlashCommandManager } from "./managers/slashCommandManager.js";
import { PluginManager } from "./managers/pluginManager.js";
import { wrapInSystemReminder } from "./prompts/planModeReminders.js";
import { buildSessionStartContextDraft } from "./utils/hookAdditionalContext.js";
import { HookManager } from "./managers/hookManager.js";
import { ReversionManager } from "./managers/reversionManager.js";
import { PermissionManager } from "./managers/permissionManager.js";
import { PlanManager } from "./managers/planManager.js";
import {
  SlashCommand,
  CustomSlashCommand,
  ILspManager,
  AgentOptions,
  ConfiguredModel,
} from "./types/index.js";
import type {
  Message,
  Logger,
  McpServerConfig,
  McpServerStatus,
  GatewayConfig,
  ModelConfig,
  Usage,
  PermissionMode,
  ForegroundTask,
  SkillMetadata,
  PluginReloadResult,
  UserImage,
} from "./types/index.js";
import type { HookEvent, HookEventConfig } from "./types/hooks.js";
import type { ContextBreakdown } from "./types/contextBreakdown.js";
import type { TranscriptExport } from "./services/transcriptExport.js";
import type { Task } from "./types/tasks.js";
import type { BackgroundTask } from "./types/processes.js";
import { MemoryRuleManager } from "./managers/MemoryRuleManager.js";
import { LiveConfigManager } from "./managers/liveConfigManager.js";
import { configValidator } from "./utils/configValidator.js";
import { SkillManager } from "./managers/skillManager.js";
import { TaskManager } from "./services/taskManager.js";
import type { WorktreeSession } from "./utils/worktreeSession.js";
import type { RewindCheckpoint } from "./utils/rewindCheckpoints.js";
import { InitializationService } from "./services/initializationService.js";
import {
  InteractionService,
  type InteractionContext,
} from "./services/interactionService.js";
import { ConfigurationService } from "./services/configurationService.js";
import {
  branchSessionTranscript,
  deriveBranchTitle,
  generateSessionId,
  getFirstMessageContent,
  listSessions,
  setSessionCustomTitle,
} from "./services/session.js";
import { Container } from "./utils/container.js";
import { setupAgentContainer } from "./utils/containerSetup.js";
import {
  initializeTelemetry,
  flushTelemetry,
} from "./telemetry/instrumentation.js";
import {
  recordSession,
} from "./telemetry/metrics.js";
import type { RecordContext } from "./telemetry/metrics.js";
import {
  flushSessionActivity,
  recordUserActivity,
} from "./telemetry/activity.js";
import { entrypointOf } from "./telemetry/attributes.js";
import { AUTO_MEMORY_DRAIN_TIMEOUT_MS } from "./services/autoMemoryService.js";
import { contextUsagePercent } from "./utils/tokenCalculation.js";
import {
  SessionConsumers,
  isSessionConsumerKind,
  type SessionConsumerKind,
} from "./services/sessionConsumers.js";
import type {
  MessageWindow,
  MessageWindowResult,
} from "./types/messageWindow.js";
import type { TranscriptOutlineEntry } from "./types/transcriptOutline.js";
import type { BtwHistoryTurn } from "./types/btw.js";


/** Snapshot of this session's token usage. */
export interface SessionUsage {
  startedAt: number;
  context: { tokens: number; window: number; percent: number };
  tokens: {
    prompt: number;
    completion: number;
    cacheRead: number;
    cacheCreation: number;
  };
  rateLimits: unknown[];
  model?: string;
}

export class Agent {
  private messageManager: MessageManager;
  private aiManager: AIManager;

  private bashModeManager: BashModeManager | null = null;
  private backgroundTaskManager: BackgroundTaskManager;
  private shellProcessReaper: ShellProcessReaper;
  private logger?: Logger; // Add optional logger property
  private toolManager: ToolManager; // Add tool registry instance
  private mcpManager: McpManager; // Add MCP manager instance
  private lspManager: ILspManager; // Add LSP manager instance
  private permissionManager: PermissionManager; // Add permission manager instance
  private planManager: PlanManager; // Add plan manager instance
  private subagentManager: SubagentManager; // Add subagent manager instance
  private slashCommandManager: SlashCommandManager; // Add slash command manager instance
  private pluginManager: PluginManager; // Add plugin manager instance
  private skillManager: SkillManager; // Add skill manager instance
  private cronManager: CronManager; // Add cron manager instance
  private hookManager: HookManager; // Add hooks manager instance
  private reversionManager: ReversionManager;
  private messageQueue: MessageQueue; // Unified queue for messages, bang commands, and notifications
  private dispatchPromise: Promise<void> | null = null; // Track current dispatch for teardown
  private isAborting = false; // Transient guard: prevents tryDispatch from firing during abortMessage (reset when the abort completes)
  private isDestroyed = false; // Terminal guard: set in destroy(), never reset — no dispatch may ever start after destroy
  private abortedDispatchPending = false; // An interrupt hit an in-flight dispatch: that dispatch's .finally re-check resumes user input only (never a notification, which would start a turn the user just stopped)
  private asyncWorkRegistry: import("./utils/asyncWorkRegistry.js").AsyncWorkRegistry; // Registry of live async work that destroy() drains before returning
  private memoryRuleManager: MemoryRuleManager; // Add memory rule manager instance
  private liveConfigManager: LiveConfigManager; // Add live configuration manager
  private taskManager: TaskManager;
  private foregroundTaskManager: ForegroundTaskManager;
  private container: Container;
  /** Unregister module-level listeners registered during container setup; invoked at the end of destroy(). */
  private teardown: () => void = () => {};
  private configurationService: ConfigurationService; // Add configuration service
  /**
   * The directory tools run in *right now* — it moves: a `cd` in Bash, and
   * EnterWorktree, both rewrite it (the container's `CurrentWorkdir` mirrors
   * it). Never use it as a session identity; that is `SessionWorkdir` (see
   * containerSetup).
   */
  private workdir: string;
  private systemPrompt?: string; // Custom system prompt
  private stream: boolean; // Streaming mode flag
  private sessionStartTime: number = Date.now();

  // Configuration options storage for dynamic resolution
  private options: AgentOptions;

  // Dynamic configuration getter methods
  public getGatewayConfig(): GatewayConfig {
    return {
      ...this.configurationService.resolveGatewayConfig(),
      sessionId: this.messageManager.getSessionId(),
    };
  }

  public getModelConfig(): ModelConfig {
    return this.configurationService.resolveModelConfig(
      undefined,
      undefined,
      this.getPermissionMode(),
    );
  }

  public getContextWindow(): number {
    return this.configurationService.resolveContextWindow();
  }

  public getMaxOutputTokens(): number {
    return this.configurationService.resolveMaxOutputTokens();
  }

  public getLanguage(): string | undefined {
    return this.configurationService.resolveLanguage();
  }

  /**
   * Re-read the merged configuration (user/project/local settings.json + remote
   * managed settings) and apply it to this session **without rebuilding it**:
   * hooks / permissions / env follow immediately, the settings.json-derived
   * values the running turn reads are re-pinned at the next turn start.
   *
   * THE save path calls this explicitly after writing the user-level
   * settings.json: that file is commonly *created* by that very write, so the
   * file watcher — armed at session start on a path that did not exist yet —
   * must not be the only trigger. Idempotent with the watcher (a concurrent reload is
   * de-duplicated).
   */
  public async reloadConfiguration(): Promise<void> {
    await this.liveConfigManager.reload();
  }

  /**
   * Re-read every plugin from disk and swap its contribution into this running
   * session in place — the `/reload-plugins` command. Commands, skills,
   * agents, hooks, MCP servers and LSP servers all follow; the session itself
   * (sessionId, transcript, in-flight work) is untouched, so this is not a
   * rebuild. Every live session in the process must call this to see the new
   * state; sessions created afterwards pick it up from disk on their own.
   *
   * Busts the prompt cache for the tool-schema prefix (the skill and agent
   * lists are inlined) — deliberately accepted, see
   */
  public async reloadPlugins(): Promise<PluginReloadResult> {
    const result = await this.pluginManager.reloadAllPlugins();
    // Plugin skills arrive after SkillManager.initialize(), so their slash
    // commands have to be re-derived explicitly (same as at startup).
    this.slashCommandManager.registerSkillCommands(
      this.skillManager.getAvailableSkills(),
    );
    return result;
  }

  /**
   * Set the active model for the agent session
   * @param model - The ID of the model to use
   */
  public async setModel(model: string): Promise<void> {
    await this.configurationService.setModel(model);
    this.options.callbacks?.onModelChange?.(model);
  }

  /**
   * Get all configured models from settings.json and defaults
   * @returns Model ids with the capability flags the model picker renders
   */
  public getConfiguredModels(): ConfiguredModel[] {
    return this.configurationService.getConfiguredModels();
  }

  /**
   * Agent constructor - handles configuration resolution and validation
   *
   * IMPORTANT: This constructor is private. Use Agent.create() instead for proper
   * async initialization. Keep this constructor's signature exactly the same as
   * Agent.create() to maintain API consistency.
   *
   * @param options - Configuration options for the Agent instance
   */
  private constructor(options: AgentOptions) {
    const { logger, workdir, systemPrompt, stream = true } = options;

    // Set working directory early as we need it for loading configuration
    this.workdir = workdir || process.cwd();

    // Initialize configuration service
    this.configurationService = new ConfigurationService();
    this.configurationService.setOptions(options);

    this.logger = logger; // Save the passed logger
    this.systemPrompt = systemPrompt; // Save custom system prompt
    this.stream = stream; // Save streaming mode flag

    // Store options for dynamic configuration resolution
    this.options = options;

    const { container, teardown } = setupAgentContainer({
      options,
      workdir: this.workdir,
      configurationService: this.configurationService,
      systemPrompt: this.systemPrompt,
      stream: this.stream,
      onTasksChange: (tasks) => {
        this.options.callbacks?.onTasksChange?.(tasks);
      },
      onBackgroundTasksChange: (tasks) => {
        this.options.callbacks?.onBackgroundTasksChange?.(tasks);
      },
      onPermissionModeChange: (mode) => {
        this.options.callbacks?.onPermissionModeChange?.(mode);
      },
      handlePlanModeTransition: (mode) => {
        this.planManager.handlePlanModeTransition(mode);
      },
      setPermissionMode: (mode) => {
        this.setPermissionMode(mode);
      },
      addPermissionRule: (rule) => this.addPermissionRule(rule),
      addUsage: (usage) => this.messageManager.addUsage(usage),
    });
    this.container = container;
    this.teardown = teardown;

    // Retrieve managers from container
    this.foregroundTaskManager = this.container.get("ForegroundTaskManager")!;
    this.memoryRuleManager = this.container.get("MemoryRuleManager")!;
    this.messageManager = this.container.get("MessageManager")!;
    this.taskManager = this.container.get("TaskManager")!;
    this.backgroundTaskManager = this.container.get("BackgroundTaskManager")!;
    this.shellProcessReaper = this.container.get("ShellProcessReaper")!;
    this.mcpManager = this.container.get("McpManager")!;
    this.lspManager = this.container.get("LspManager")!;
    this.permissionManager = this.container.get("PermissionManager")!;
    this.planManager = this.container.get("PlanManager")!;
    this.hookManager = this.container.get("HookManager")!;
    this.skillManager = this.container.get("SkillManager")!;
    this.reversionManager = this.container.get("ReversionManager")!;
    this.toolManager = this.container.get("ToolManager")!;
    this.liveConfigManager = this.container.get("LiveConfigManager")!;
    this.subagentManager = this.container.get("SubagentManager")!;
    this.aiManager = this.container.get("AIManager")!;
    this.slashCommandManager = this.container.get("SlashCommandManager")!;
    this.pluginManager = this.container.get("PluginManager")!;
    this.bashModeManager = this.container.get("BashModeManager")!;
    this.cronManager = this.container.get("CronManager")!;
    this.messageQueue = this.container.get("MessageQueue")!;
    this.asyncWorkRegistry = this.container.get("AsyncWorkRegistry")!;

    // Wire up CWD change callback from AIManager to sync Agent's workdir
    this.aiManager.setOnCwdChange((newCwd) => {
      this.workdir = newCwd;
      this.container.register("CurrentWorkdir", newCwd);
      this.options.callbacks?.onWorkdirChange?.(newCwd);
    });

    // Workspace relocations (EnterWorktree / ExitWorktree) are a different
    // event from a `cd`: the conversation moved to another working tree, so the
    // surfaces that show "the project the user is looking at" must follow.
    this.aiManager.setOnWorkspaceRootChange((newRoot) => {
      this.options.callbacks?.onWorkspaceRootChange?.(newRoot);
    });

    // Wire up message queue to process when agent becomes idle.
    // Both user messages and background task notifications enqueue here,
    // unified through a single dispatch path (tryDispatch).
    this.messageQueue.onMessageEnqueued = () => this.tryDispatch();

    // Entries leaving or re-entering the queue without going through one of
    // the per-call emitters above — a mid-turn fold taking a batch out, or
    // putting it back when the turn was aborted first — still have to reach
    // the hosts' queued list.
    this.messageQueue.onQueueChanged = () => {
      this.options.callbacks?.onQueuedMessagesChange?.(this.queuedMessages);
    };

    // Wire up AI loading changes to process queue when AI becomes idle
    this.aiManager.onLoadingChange = (loading: boolean) => {
      if (!loading) this.tryDispatch();
    };

    // Wire up bang manager callback for command running changes
    this.bashModeManager.onCommandRunningChange = (running: boolean) => {
      this.options.callbacks?.onCommandRunningChange?.(running);
      if (!running) this.tryDispatch();
    };

    // Set initial permission mode if provided
    if (options.permissionMode) {
      this.setPermissionMode(options.permissionMode);
    }
  }

  // Public getter methods
  public get sessionId(): string {
    return this.messageManager.getSessionId();
  }

  /**
   * Standard attribution of this session's telemetry records: which session,
   * where, and (when the host declared one) which entrypoint created it.
   *
   * `workdir` is the session's starting directory, not `this.workdir`: the
   * latter follows the shell (`cd` in Bash, EnterWorktree), and the repository
   * a session is filed under must not change because a command moved the
   * shell.
   */
  private get telemetryContext(): RecordContext {
    return {
      sessionId: this.messageManager.getSessionId(),
      workdir: this.container.get<string>("SessionWorkdir") ?? this.workdir,
      entrypoint: entrypointOf(this.container),
    };
  }

  /**
   * 宿主读路径：整份会话消息（各 UI 宿主都从这里取）。
   *
   * 宿主只读 `ToolBlock.result`，而它由双写保证：每个 `end` 块都带着模型当时
   * 读到的那份全文（`data` 是另一份剥过大块载荷的骨架，供卡片与脚本用）。
   */
  public get messages(): Message[] {
    return this.messageManager.getMessages();
  }

  public get usages(): Usage[] {
    return this.messageManager.getUsages();
  }

  public get sessionFilePath(): string {
    return this.messageManager.getTranscriptPath();
  }

  public get latestTotalTokens(): number {
    return this.messageManager.getLatestTotalTokens();
  }

  /**
   * Snapshot of this session's token usage.
   *
   * Read-only, O(usages): context.tokens is the total from the latest response
   * that carried usage, context.percent is measured against the auto-compact
   * threshold, and tokens.* are session-wide totals.
   *
   * rateLimits is always empty: Lewis has no server-side quota windows.
   */
  public getSessionUsage(): SessionUsage {
    const tokens = this.latestTotalTokens;
    const window = this.getContextWindow();
    const totals = { prompt: 0, completion: 0, cacheRead: 0, cacheCreation: 0 };
    for (const usage of this.usages) {
      totals.prompt += usage.prompt_tokens;
      totals.completion += usage.completion_tokens;
      totals.cacheRead += usage.cache_read_input_tokens ?? 0;
      totals.cacheCreation += usage.cache_creation_input_tokens ?? 0;
    }
    const usage: SessionUsage = {
      startedAt: this.sessionStartTime,
      context: {
        tokens,
        window,
        percent: contextUsagePercent(tokens, window, this.getMaxOutputTokens()),
      },
      tokens: totals,
      rateLimits: [],
    };
    const model = this.getModelConfig().model;
    if (model !== undefined) usage.model = model;
    return usage;
  }

  /**
   * `/context` 的报告数据：按来源拆开的
   * 上下文构成、窗口、压缩阈值与实测总量。只读、不发模型请求。
   */
  public async getContextBreakdown(): Promise<ContextBreakdown> {
    return await this.aiManager.getContextBreakdown();
  }

  /**
   * User-set conversation title, or undefined when the session has none
   * (`custom-title` in the transcript). Exposed so a host can label a *live* session without
   * reading the transcript off disk — some hosts build their session list from
   * in-memory sessions only.
   */
  public get customTitle(): string | undefined {
    return this.messageManager.getCustomTitle();
  }

  /**
   * Where the session's tools run *right now* — it moves: a `cd` in Bash and
   * EnterWorktree both rewrite it. Never use it as a session identity; that is
   * the container's `SessionWorkdir` (see containerSetup).
   */
  public get currentWorkdir(): string {
    return this.workdir;
  }

  /**
   * Where the session was opened — the directory that answers "which project
   * does this conversation belong to". Unlike `currentWorkdir` it does not
   * follow a Bash `cd`; it only changes when a *different* session is restored
   * into this agent (`switchSessionWorkdir`).
   */
  public get sessionWorkdir(): string {
    return this.container.get<string>("SessionWorkdir") ?? this.workdir;
  }

  /**
   * The working tree this conversation works in right now: it starts at the
   * session's opening directory and follows the session's own relocations
   * (EnterWorktree / ExitWorktree) — but not a Bash `cd`. Surfaces showing "the
   * project the user is looking at" (diff panel, file tree, `@` search) read
   * this; durable identity keeps reading `sessionWorkdir`.
   */
  public get workspaceRoot(): string {
    return this.container.get<string>("WorkspaceRoot") ?? this.workdir;
  }

  /**
   * Move the shell's working directory (EnterWorktree / ExitWorktree, or a
   * host re-pointing the session). Deliberately does not touch
   * `SessionWorkdir`: the repository a session belongs to does not change
   * because a command moved the shell. It does not touch `WorkspaceRoot`
   * either — relocating the *workspace* is a separate intent that the worktree
   * tools express through `AIManager.setWorkspaceRoot`.
   *
   * @param newCwd - The new working directory
   */
  public setCurrentWorkdir(newCwd: string): void {
    this.workdir = newCwd;
    this.container.register("CurrentWorkdir", newCwd);
    this.options.callbacks?.onWorkdirChange?.(newCwd);
  }

  /**
   * Set this session's worktree session state (used by CLI -w startup to inject the
   * session created before the agent existed). Delegates to AIManager so the state is
   * stored in this agent's own DI container.
   */
  public setWorktreeSession(session: WorktreeSession | null): void {
    this.aiManager.setWorktreeSession(session);
  }

  /** Get project memory content */
  public get projectMemory(): string {
    const memoryService =
      this.container.get<import("./services/memory.js").MemoryService>(
        "MemoryService",
      );
    return memoryService?.cachedProjectMemory ?? "";
  }

  /** Get user memory content */
  public get userMemory(): string {
    const memoryService =
      this.container.get<import("./services/memory.js").MemoryService>(
        "MemoryService",
      );
    return memoryService?.cachedUserMemory ?? "";
  }

  /** Get combined memory content (project + user + modular rules) */
  public async getCombinedMemory(): Promise<string> {
    return this.messageManager.getCombinedMemory();
  }

  /** Persist the user-level memory file (~/.lewis/AGENTS.md). */
  public async writeUserMemoryContent(content: string): Promise<void> {
    const memoryService =
      this.container.get<import("./services/memory.js").MemoryService>(
        "MemoryService",
      );
    await memoryService?.writeUserMemoryContent(content);
  }

  /** Persist the project-level memory file (<workdir>/AGENTS.md). */
  public async writeProjectMemoryContent(
    workdir: string,
    content: string,
  ): Promise<void> {
    const memoryService =
      this.container.get<import("./services/memory.js").MemoryService>(
        "MemoryService",
      );
    await memoryService?.writeProjectMemoryContent(workdir, content);
  }

  /**
   * Persist the project-level personal memory file
   * (<workdir>/AGENTS.local.md — never CLAUDE.local.md).
   */
  public async writeLocalMemoryContent(
    workdir: string,
    content: string,
  ): Promise<void> {
    const memoryService =
      this.container.get<import("./services/memory.js").MemoryService>(
        "MemoryService",
      );
    await memoryService?.writeLocalMemoryContent(workdir, content);
  }

  /** Get AI loading status */
  public get isLoading(): boolean {
    return this.aiManager.isLoading;
  }

  /**
   * 本会话的回合循环是否撞上 `maxTurns`（`-p --max-turns`）停下。到限是正常
   * 收尾不是崩溃，所以循环不抛错、只留这条事实给信封层区分。
   */
  public get turnLimitReached(): boolean {
    return this.aiManager.getTurnLimitReached();
  }

  /** Get message compaction status */
  public get isCompacting(): boolean {
    return this.aiManager.getIsCompacting();
  }

  /** Get bash command execution status */
  public get isCommandRunning(): boolean {
    return this.bashModeManager?.isCommandRunning ?? false;
  }

  /** Get queued user-facing messages (excludes background notifications) */
  public get queuedMessages(): QueuedMessage[] {
    return this.messageQueue
      .getQueue()
      .filter((m) => m.type !== "notification");
  }

  /**
   * The foreground task list (the todo list). File-backed — the manager owns
   * the session directory and keeps no in-memory copy — so this is async,
   * unlike the state getters above. Readers that want the current value of a
   * live session (the remote hosts' `getSessionInfo`) await it.
   */
  public async getTasks(): Promise<Task[]> {
    return this.taskManager.listTasks();
  }

  /**
   * Remove a queued message by index
   * @param index - The index of the message to remove
   * @returns true if the message was removed, false if the index was out of bounds
   */
  public removeQueuedMessage(index: number): boolean {
    const removed = this.messageQueue.removeAt(index);
    if (removed) {
      this.options.callbacks?.onQueuedMessagesChange?.(this.queuedMessages);
    }
    return removed;
  }

  /**
   * Recall the last editable queued message (for inline editing)
   * @returns The recalled message, or null if no editable message exists
   */
  public recallQueuedMessage(): QueuedMessage | null {
    const msg = this.messageQueue.popLastEditable();
    if (msg) {
      this.options.callbacks?.onQueuedMessagesChange?.(this.queuedMessages);
    }
    return msg;
  }

  /**
   * Remove a queued message by its ID
   * @param id - The ID of the message to remove
   * @returns true if the message was removed, false if not found
   */
  public removeQueuedMessageById(id: string): boolean {
    const removed = this.messageQueue.removeById(id);
    if (removed) {
      this.options.callbacks?.onQueuedMessagesChange?.(this.queuedMessages);
    }
    return removed;
  }

  /**
   * Update a queued message's content by its ID (does not change queue order)
   * @param id - The ID of the message to update
   * @param patch - The fields to update
   * @returns true if the message was updated, false if not found
   */
  public updateQueuedMessageById(
    id: string,
    patch: {
      content?: string;
      images?: UserImage[];
      type?: "message" | "bang";
    },
  ): boolean {
    const updated = this.messageQueue.updateById(id, patch);
    if (updated) {
      this.options.callbacks?.onQueuedMessagesChange?.(this.queuedMessages);
    }
    return updated;
  }

  /**
   * Terminal-lifecycle guard for public APIs. destroy() is terminal: after it
   * returns, no new work may start on this agent. Silent drops hid misuse until
   * a ghost async side effect surfaced later (issue #1808); throwing surfaces
   * the contract violation immediately at the call site.
   */
  private assertNotDestroyed(): void {
    if (this.isDestroyed) {
      throw new Error("Agent destroyed");
    }
  }

  /**
   * Unified dispatch trigger — checks state machine before processing.
   * Handles user messages, bang commands, and background task notifications
   * through a single serialized path. Called from onMessageEnqueued,
   * onLoadingChange(false), and onCommandRunningChange(false).
   */
  private tryDispatch(): void {
    if (this.isDestroyed) return; // Terminal: agent destroyed, never dispatch again
    if (this.isAborting) return; // Suppress dispatch during abort; the abort's own tail resumes the queue (see abortMessage)
    if (this.messageQueue.state !== "idle") return;
    if (!this.messageQueue.hasPending()) return;
    if (this.aiManager.isLoading || this.isCommandRunning) return;

    this.messageQueue.transitionTo("dispatching");
    this.dispatchPromise = this.asyncWorkRegistry.track(
      this.processQueuedMessage()
        .catch((error) => {
          this.logger?.error("Failed to process queued message:", error);
        })
        .finally(() => {
          this.messageQueue.transitionTo("idle");
          this.dispatchPromise = null;
          if (this.abortedDispatchPending) {
            // This dispatch was interrupted: resume the user's own input only.
            // A pending background-task notification waits for the next real
            // input instead of starting a turn the user just stopped.
            this.abortedDispatchPending = false;
            if (this.hasPendingUserInput()) {
              this.tryDispatch();
            }
            return;
          }
          this.tryDispatch(); // Re-check after processing
        }),
    );
  }

  /**
   * Process the next queued item when the agent becomes idle.
   * Handles three item types: user messages, bang commands, and notifications.
   */
  private async processQueuedMessage(): Promise<void> {
    const next = this.messageQueue.dequeue();
    if (!next) return;

    this.messageQueue.transitionTo("running");
    this.options.callbacks?.onQueuedMessagesChange?.(this.queuedMessages);

    if (next.type === "bang") {
      await this.bashModeManager?.executeCommand(next.content);
      await this.messageManager.saveSession();
    } else if (next.type === "notification") {
      // Drain all pending notifications and batch them into a single AI turn.
      // The parse/inject step is shared with the in-turn and turn-end drains
      // (AIManager.injectTaskNotifications) so all three paths agree on how a
      // notification becomes a message — including a workflow's `result`,
      // which is the whole point of its notification: the summary only carries
      // counts, so dropping it left the model with a headline and no findings.
      const allNotifications = [
        next.content,
        ...this.messageQueue.drainNotifications(),
      ];
      // 空闲期被唤醒：这一批通知开启的是新的一段（见 `Message.startsTurn`）。
      await this.aiManager.injectTaskNotifications(allNotifications, true);
      await this.aiManager.sendAIMessage({ recursionDepth: 0 });
    } else {
      await this.sendMessage(next.content, next.images);
    }
  }

  /** Get background bash shell output */
  public getBackgroundShellOutput(
    id: string,
    filter?: string,
  ): {
    stdout: string;
    stderr: string;
    status: string;
    outputPath?: string;
    type: string;
    exitCode?: number;
  } | null {
    return this.backgroundTaskManager.getOutput(id, filter);
  }

  /** Kill background bash shell */
  public killBackgroundShell(id: string): boolean {
    return this.backgroundTaskManager.stopTask(id);
  }

  /** Get background task output */
  public getBackgroundTaskOutput(
    id: string,
    filter?: string,
  ): {
    stdout: string;
    stderr: string;
    status: string;
    outputPath?: string;
    type: string;
    exitCode?: number;
  } | null {
    return this.backgroundTaskManager.getOutput(id, filter);
  }

  /**
   * Every background task this session holds right now — the same set
   * `onBackgroundTasksChange` reports, read instead of pushed.
   *
   * The callback only fires on a *change*, so a reader that attached after the
   * tasks started (a host may have been running for hours) would otherwise see
   * an empty list on `/tasks` until the next task appeared or finished. Reading is the only way to learn what already exists; the hosts do
   * it on their snapshot paths, exactly as they do for the todo list.
   */
  public getBackgroundTasks(): BackgroundTask[] {
    return this.backgroundTaskManager.getAllTasks();
  }

  /** Stop background task */
  public stopBackgroundTask(id: string): boolean {
    return this.backgroundTaskManager.stopTask(id);
  }

  /**
   * Get all workflow runs, shaped for a UI.
   *
   * `result` is cut down to a snippet once it outgrows the completion
   * notification's budget: no interface renders it, while it is 99.7% of the
   * payload and the hosts re-push this list on every progress event. A value that fits is
   * handed over untouched; the full value always stays in `run-state.json` and
   * in the completion notification.
   */
  public async getWorkflowRuns(): Promise<
    import("./workflow/types.js").WorkflowRun[]
  > {
    if (!this.container.has("WorkflowManager")) return [];
    return this.container
      .get<
        import("./managers/workflowManager.js").WorkflowManager
      >("WorkflowManager")!
      .listUiRuns();
  }

  /** Get a specific workflow run by ID, shaped for a UI (see `getWorkflowRuns`) */
  public getWorkflowRun(
    runId: string,
  ): import("./workflow/types.js").WorkflowRun | undefined {
    if (!this.container.has("WorkflowManager")) return undefined;
    return this.container
      .get<
        import("./managers/workflowManager.js").WorkflowManager
      >("WorkflowManager")!
      .getUiRun(runId);
  }

  /**
   * Tail of one agent's activity log — what the workflow detail view tails
   * while that agent runs.
   *
   * An unknown run, an index that never started or a replayed (cached) agent all
   * answer with an empty tail rather than an error: the panel degrades to "no
   * activity" instead of blanking.
   */
  public getWorkflowAgentActivity(
    runId: string,
    agentIndex: number,
  ): { activity: string } {
    if (!this.container.has("WorkflowManager")) return { activity: "" };
    return this.container
      .get<
        import("./managers/workflowManager.js").WorkflowManager
      >("WorkflowManager")!
      .getAgentActivity(runId, agentIndex);
  }

  /** Stop a workflow run */
  public stopWorkflowRun(runId: string): void {
    if (!this.container.has("WorkflowManager")) return;
    this.container
      .get<
        import("./managers/workflowManager.js").WorkflowManager
      >("WorkflowManager")!
      .stopRun(runId);
  }

  /**
   * Save one of this session's run scripts into the script library, so later
   * sessions (same project, or any project for the `user` scope) can call it
   * with `Workflow({name})`. Saving is a human action only — the model has no
   * save entry point.
   */
  public async saveWorkflowScript(
    runId: string,
    options: {
      name: string;
      scope: import("./workflow/workflowRegistry.js").WorkflowLibraryScope;
      overwrite?: boolean;
    },
  ): Promise<{ name: string; path: string }> {
    if (!this.container.has("WorkflowManager")) {
      throw new Error("Workflow manager not available");
    }
    return this.container
      .get<
        import("./managers/workflowManager.js").WorkflowManager
      >("WorkflowManager")!
      .saveWorkflowScript(runId, options);
  }

  /**
   * Static async factory method for creating Agent instances
   *
   * IMPORTANT: Keep this method's signature exactly the same as the constructor
   * to maintain consistency and avoid confusion for users of the API.
   *
   * @param options - Same AgentOptions interface used by constructor
   * @returns Promise<Agent> - Fully initialized Agent instance
   */
  /**
   * Create a new Agent instance with async initialization
   *
   * This is the recommended way to create Agent instances. The constructor is private
   * to ensure proper async initialization of all components.
   *
   * @param options - Configuration options for the Agent instance
   * @param options.apiKey - API key for the AI service (or set LEWIS_API_KEY env var)
   * @param options.baseURL - Base URL for the AI service (or set LEWIS_BASE_URL env var)
   * @param options.defaultHeaders - Optional HTTP headers to pass to the AI service
   * @param options.fetchOptions - Optional fetch options to pass to the AI service
   * @param options.fetch - Optional custom fetch implementation
   * @param options.callbacks - Optional callbacks for various Agent events
   * @param options.restoreSessionId - Optional session ID to restore from
   * @param options.continueLastSession - Whether to continue the last session automatically
   * @param options.logger - Optional custom logger implementation
   * @param options.messages - Optional initial messages for testing convenience
   * @param options.workdir - Working directory (defaults to process.cwd())
   * @param options.systemPrompt - Optional custom system prompt
   * @param options.mcpServers - Optional MCP server configs to connect at startup
   * @returns Promise that resolves to initialized Agent instance
   *
   * @example
   * ```typescript
   * // Basic usage
   * const agent = await Agent.create({
   *   apiKey: 'your-api-key',
   *   baseURL: 'https://api.example.com'
   * });
   * ```
   */
  static async create(options: AgentOptions): Promise<Agent> {
    // Create Agent instance
    const instance = new Agent(options);
    await instance.initialize({
      restoreSessionId: options.restoreSessionId,
      continueLastSession: options.continueLastSession,
      messages: options.messages,
    });
    return instance;
  }

  /**
   * Resolve and validate configuration from constructor args, environment variables,
   * and loaded settings.json.
   *
   * This is called during initialization after settings.json has been loaded.
   */
  private resolveAndValidateConfig(): void {
    // Resolve configuration from constructor args and environment variables (including settings.json)
    const gatewayConfig = this.getGatewayConfig();
    const contextWindow = this.getContextWindow();

    // Validate resolved configuration
    configValidator.validateGatewayConfig(gatewayConfig);
    configValidator.validateContextWindow(contextWindow);
  }

  /** Private initialization method, handles async initialization logic */
  private async initialize(options?: {
    restoreSessionId?: string;
    continueLastSession?: boolean;
    messages?: Message[];
  }): Promise<void> {
    await InitializationService.initialize(
      {
        skillManager: this.skillManager,
        subagentManager: this.subagentManager,
        container: this.container,
        toolManager: this.toolManager,
        pluginManager: this.pluginManager,
        options: this.options,
        slashCommandManager: this.slashCommandManager,
        logger: this.logger,
        mcpManager: this.mcpManager,
        workdir: this.workdir,
        lspManager: this.lspManager,
        configurationService: this.configurationService,
        hookManager: this.hookManager,
        messageManager: this.messageManager,
        memoryRuleManager: this.memoryRuleManager,
        liveConfigManager: this.liveConfigManager,
        taskManager: this.taskManager,
        resolveAndValidateConfig: () => this.resolveAndValidateConfig(),
      },
      options,
    );

    // Freeze the session-level bypass authorization now that settings.json (and
    // thus `permissions.defaultMode`) has been loaded. Later mode switches and
    // config reloads must not change it — it records what the user authorized
    // when the session started.
    this.permissionManager.captureBypassAuthorization();

    // Initialize OpenTelemetry (before the first event is logged, so the
    // providers are in place when the session announces itself)
    const telemetrySettings = this.configurationService.getTelemetrySettings();
    try {
      await initializeTelemetry(telemetrySettings);
    } catch (error) {
      this.logger?.warn("Telemetry initialization failed:", error);
    }

    // The session count is a metric, not an event: Claude Code's customer leg
    // has no `session_start` either. The two fields that event carried go with
    // it — `model` is on every `api_error` / `tool_result` record already, and
    // the workdir is a host path, which is the one thing telemetry never gets.
    try {
      recordSession(this.telemetryContext);
    } catch {
      // Telemetry not initialized for this host — nothing to record.
    }

  }

  /**
   * Restore a session by ID, switching to the target session without destroying the Agent instance
   * @param sessionId - The ID of the session to restore
   * @param options.workdir - The directory the target session lives in. Pass it
   *   when the target was recorded under a different project directory (e.g.
   *   another worktree of the same repo); the session transcript, project rules
   *   and memory are then re-pointed at it.
   */
  public async restoreSession(
    sessionId: string,
    options?: { workdir?: string },
  ): Promise<void> {
    const previousSessionId = this.messageManager.getSessionId();
    await InteractionService.restoreSession(
      this.interactionContext(),
      sessionId,
      options,
    );

    // The agent now points at another session: close whatever the previous one
    // still had open and drop its bucket, so a long-lived agent that hops
    // between sessions does not leave one per session behind.
    if (previousSessionId && previousSessionId !== sessionId) {
      flushSessionActivity(previousSessionId);
    }
  }

  /**
   * Set this session's user-visible title.
   *
   * The title is appended to the session's own JSONL file as a `custom-title`
   * entry (see `setSessionCustomTitle`), so every reader of session files —
   * this process, a later run, the session list — shows the same label. A blank
   * title is a no-op.
   */
  public async renameSession(title: string): Promise<void> {
    const applied = await setSessionCustomTitle(
      this.sessionId,
      this.workdir,
      title,
      // The session may have been restored from another project directory:
      // rename the file it actually lives in, not one re-derived from workdir.
      this.messageManager.getTranscriptPath(),
    );
    // Keep the in-memory value in step: it is what gets written back at the
    // next flush point if the entry has since slid out of the tail window.
    if (applied) {
      this.messageManager.setCustomTitle(applied);
    }
  }

  /**
   * 派生当前对话：复制成一条新会话并切过去（`/branch`）。
   *
   * 复制从**转录文件**取，不从内存里的上下文取：内存里只剩最后一个压缩边界之后
   * 的消息，而派生会话要能 `/rewind` 回压缩之前。原会话文件逐字节不变，派生出来
   * 的就是一条普通会话——其余每个命令在它上面的行为与普通会话一致。
   *
   * @param name - 新会话的标题。不给时是 `<原标题> (Branch)`，被占用就递增成
   *        `(Branch 2)`、`(Branch 3)`…
   * @param options.upToMessageId - 「从这条消息 Fork」的切点：只复制到这条消息**所在那一轮结束**为止。
   *        不给就从末尾派生，即 CLI 的 `/branch`。
   * @param options.workdir - 派生会话落在哪个目录。缺省是本会话的会话起点；宿主
   *        为它另建了一棵 worktree 时由宿主指定 ——派生会话的转录头与随后的
   *        restore 都按它走，于是归属记在新树上，源会话那棵一字不动。
   * @param options.mode - 派生之后当前这条会话怎么办。`"switch"`（默认）：复制完切过去，本会话正在跑一轮时
   *        放弃并返回 null（`/clear`、`/rewind` 同一口径，也是 `/branch` 的既有
   *        行为）。`"interrupt"`：同样是切过去，但正在跑一轮时先把这一轮中断——
   *        只有一条会话槽位的宿主（VS Code、JetBrains、前台 CLI）只能
   *        这么办。`"detach"`：只复制转录、把新 id 交回去，当前会话一个字都不动
   *        （daemon 这类能同时持有两条会话的宿主自己另开一路承载，原对话那一轮
   *        照常跑完）。
   * @returns 新会话的 id 与标题；空对话、或 `"switch"` 档正在跑一轮时返回 null。
   */
  public async branchSession(
    name?: string,
    options?: {
      upToMessageId?: string;
      mode?: "switch" | "interrupt" | "detach";
      workdir?: string;
    },
  ): Promise<{ sessionId: string; title: string } | null> {
    const mode = options?.mode ?? "switch";
    if (this.messageManager.getMessages().length === 0) {
      return null;
    }
    if (mode !== "detach" && this.aiManager.isLoading) {
      // `"switch"`：与 `/clear`、`/rewind` 同一口径，不在回复中途把会话换走。
      if (mode === "switch") {
        return null;
      }
      // `"interrupt"`：宿主只有一条会话槽位，Fork 只能先把这一轮收掉。待发队列
      // 一并清掉、不续跑——那些消息属于原对话，不该被带进派生会话。
      this.abortMessage({ clearQueue: true });
      // 让中断信号先走完它的收尾（流式块 finalize、会话保存）再复制、再换会话，
      // 否则那些收尾会落到刚恢复出来的新会话上。与回合内让路同一个写法。
      await new Promise((resolve) => setImmediate(resolve));
    }

    // 复制之前，到目前为止产生的一切都得在盘上。
    await this.messageManager.saveSession();

    const sourceSessionId = this.sessionId;
    // 会话起点（SessionWorkdir），不是「会动的」那个目录：派生会话要落在同一条
    // 会话所属的项目里，而不是 agent 最后一次 `cd` 到的地方。宿主另建了工作树时
    // 以它为准（见 `options.workdir`）。
    const workdir = options?.workdir ?? this.sessionWorkdir;

    const requestedName = (name ?? "").trim();
    const title =
      requestedName ||
      deriveBranchTitle(
        this.messageManager.getCustomTitle() ??
          (await getFirstMessageContent(sourceSessionId, workdir)),
        (await listSessions(workdir)).map(
          (session) => session.customTitle ?? session.firstMessage ?? "",
        ),
      );

    const newSessionId = generateSessionId();
    await branchSessionTranscript(
      sourceSessionId,
      newSessionId,
      workdir,
      title,
      // 会话可能从别的项目目录恢复进来：抄它真正所在的那个文件。
      this.messageManager.getTranscriptPath(),
      options?.upToMessageId,
    );

    // `"detach"`：只交出新 id，当前 agent 不换绑——承载新会话是宿主的事（daemon
    // 在注册表里另开一条），原对话照旧跑它的那一轮。
    if (mode === "detach") {
      return { sessionId: newSessionId, title };
    }

    // 走 restore 才让新会话是一等公民：SessionStart（source: resume）照常触发，
    // 各个 manager 也从这里起跟着新 id 走。
    await this.restoreSession(newSessionId, { workdir });
    return { sessionId: newSessionId, title };
  }

  /**
   * 往本会话的上下文里追加一条**用户看不见**的提醒（模型下一轮能看到）。
   *
   * 与 SessionStart 的 `additionalContext` 走同一条通道（`addMetaMessageIfAbsent`
   * + `wrapInSystemReminder`）：同一段文本只出现一次，所以宿主重复下发也安全。
   * 用作派生会话的现场说明 ——这些话属于事实注入，不是给人看的提示。
   *
   * @returns 是否真的追加了一条（同一段文本已在上下文里时为 false）。
   */
  public addSystemReminder(text: string): boolean {
    return this.messageManager.addMetaMessageIfAbsent(
      wrapInSystemReminder(text),
    );
  }

  /** Shared wiring for the InteractionService entry points. */
  private interactionContext(): InteractionContext {
    return {
      messageManager: this.messageManager,
      slashCommandManager: this.slashCommandManager,
      hookManager: this.hookManager,
      workdir: this.workdir,
      configurationService: this.configurationService,
      logger: this.logger,
      aiManager: this.aiManager,
      subagentManager: this.subagentManager,
      taskManager: this.taskManager,
      options: this.options,
      abortMessage: () => this.abortMessage(),
      switchWorkdir: (workdir) => this.switchSessionWorkdir(workdir),
    };
  }

  /**
   * Re-point every directory-derived piece of session state at `workdir`
   * (used when restoring a session recorded in another directory).
   *
   * The memory cache needs no explicit clearing: moving to a session always
   * changes the session id, and the resulting `onSessionIdChange` already
   * clears it. Project rules do — they are discovered once at startup and
   * resolved relative to the workdir.
   */
  private async switchSessionWorkdir(workdir: string): Promise<void> {
    this.setCurrentWorkdir(workdir);
    // Restoring a session is a session switch, not the shell moving: the id
    // changes with it, so the telemetry identity follows too (a `cd` in Bash
    // and EnterWorktree leave this alone).
    this.container.register("SessionWorkdir", workdir);
    // The incoming session's workspace starts where that session lives; the
    // outgoing session's worktree (if any) must not leak into it.
    this.container.register("WorkspaceRoot", workdir);
    this.messageManager.setCurrentWorkdir(workdir);
    await this.memoryRuleManager.setWorkdir(workdir);
  }

  public abortAIMessage(): void {
    this.aiManager.abortAIMessage();
  }

  /** Execute a bash-mode command (`!command`) */
  public async bang(command: string): Promise<void> {
    this.assertNotDestroyed();

    // If the agent is busy, enqueue the bang command
    if (this.aiManager.isLoading || this.isCommandRunning) {
      this.messageQueue.enqueue({ type: "bang", content: command });
      this.options.callbacks?.onQueuedMessagesChange?.(this.queuedMessages);
      return;
    }

    await this.bashModeManager?.executeCommand(command);
    await this.messageManager.saveSession();
  }

  public async clearMessages(): Promise<void> {
    // /clear is ignored while the agent is running, instead of aborting the
    // AI mid-turn (which used to inject a late "Request was aborted" error into
    // the newly cleared session).
    if (this.aiManager.isLoading) {
      return;
    }

    this.aiManager.abortAIMessage();
    // The REPL context belongs to this conversation: clearing it means the variables,
    // the timers and any background script go with it. Released *before* the session
    // id is replaced, because that id is the key the context is filed under.
    this.aiManager.releaseReplContext();

    // Capture old session info before clearing
    const oldSessionId = this.messageManager.getSessionId();
    const transcriptPath = this.messageManager.getTranscriptPath();

    // Run SessionEnd hooks (cleanup before clear)
    try {
      await this.hookManager.executeSessionEndHooks(
        "clear",
        oldSessionId,
        transcriptPath,
      );
    } catch (error) {
      this.logger?.warn(
        `SessionEnd hooks on clear failed: ${(error as Error).message}`,
      );
    }

    // Clear messages and generate new session
    this.messageManager.clearMessages();
    await this.taskManager.syncWithSession();

    // Run SessionStart hooks (restore context for new session)
    try {
      const newSessionId = this.messageManager.getSessionId();
      const sessionStartResult =
        await this.hookManager.executeSessionStartHooks(
          "clear",
          newSessionId,
          this.messageManager.getTranscriptPath(),
          this.messageManager,
        );

      // Inject additionalContext as a context attachment
      if (sessionStartResult.additionalContext) {
        const draft = buildSessionStartContextDraft(
          sessionStartResult.additionalContext,
        );
        this.messageManager.addAttachmentMessageIfAbsent(
          draft.kind,
          draft.payload,
          draft.rendered,
        );
      }

      // Inject initialUserMessage as a meta user message
      if (sessionStartResult.initialUserMessage) {
        this.messageManager.addUserMessage({
          content: sessionStartResult.initialUserMessage,
          isMeta: true,
        });
      }
    } catch (error) {
      this.logger?.warn(
        `SessionStart hooks on clear failed: ${(error as Error).message}`,
      );
    }


    await this.messageManager.saveSession();
  }

  /**
   * Compact conversation history to reduce context usage
   * @param customInstructions - Optional custom instructions for compaction
   */
  public async compact(customInstructions?: string): Promise<void> {
    // /compact is ignored while the agent is running, instead of aborting the
    // AI mid-turn before compacting.
    if (this.aiManager.isLoading) {
      return;
    }

    this.aiManager.abortAIMessage();

    await this.aiManager.compactConversation({
      customInstructions,
    });

    await this.messageManager.saveSession();
  }

  /**
   * Unified interrupt method: aborts the running turn (AI, bash, slash command)
   * and nothing else.
   *
   * Queued user input survives an interrupt. The tail of this
   * method resumes that queue — `isAborting` swallowed the dispatch that
   * `abortAIMessage` → `setIsLoading(false)` would otherwise have triggered.
   *
   * @param options.clearQueue - Also drop the queued user input. Only for a
   * caller that is replacing the conversation itself (a restore that loads a
   * different transcript) — a plain Stop never sets it, because those items were
   * typed into a conversation that still exists.
   */
  public abortMessage(options?: { clearQueue?: boolean }): void {
    const clearQueue = options?.clearQueue ?? false;
    // Guard: prevent tryDispatch (triggered by abortAIMessage → setIsLoading(false))
    // from dispatching the queue in the middle of the interrupt.
    this.isAborting = true;
    try {
      if (this.dispatchPromise) {
        // This dispatch unwinds after the interrupt: remember it so its
        // .finally re-check resumes user input without turning a pending
        // notification into a fresh turn.
        this.abortedDispatchPending = true;
      }
      if (clearQueue && (this.aiManager.isLoading || this.isCommandRunning)) {
        // Clearing first prevents processQueuedMessage from dequeuing when
        // abortAIMessage triggers onLoadingChange(false). Notifications are
        // preserved so background task results aren't lost.
        this.messageQueue.clear();
        this.options.callbacks?.onQueuedMessagesChange?.(this.queuedMessages);
      }
      this.messageQueue.transitionTo("idle"); // Reset state on abort
      this.abortAIMessage(); // This will abort tools including Agent tool (subagents)
      this.abortBashCommand();
      this.abortSlashCommand();
    } finally {
      this.isAborting = false;
    }

    // Keep going with the queue, but only for user input: an interrupt must not
    // turn a pending background-task notification into a fresh AI turn of its
    // own — a notification waits for the next real input.
    if (this.hasPendingUserInput()) {
      this.tryDispatch();
    }
  }

  /** Whether the queue holds user input (message / bang) as opposed to only background-task notifications. */
  private hasPendingUserInput(): boolean {
    return this.messageQueue.getQueue().some((m) => m.type !== "notification");
  }

  /** Interrupt bash command execution */
  public abortBashCommand(): void {
    this.bashModeManager?.abortCommand();
  }

  /** Interrupt slash command execution */
  public abortSlashCommand(): void {
    this.slashCommandManager.abortCurrentCommand();
  }

  /**
   * Register a foreground task that can be backgrounded
   */
  public registerForegroundTask(task: ForegroundTask): void {
    this.foregroundTaskManager.registerForegroundTask(task);
  }

  /**
   * Unregister a foreground task
   */
  public unregisterForegroundTask(id: string): void {
    this.foregroundTaskManager.unregisterForegroundTask(id);
  }

  /**
   * Background the current foreground task
   */
  public async backgroundCurrentTask(): Promise<void> {
    await this.foregroundTaskManager.backgroundCurrentTask();
  }

  /**
   * Wait for an in-flight auto-memory extraction, with a soft budget.
   *
   * Opt-in, and only for a caller that is about to exit the process: `--print`
   * drains once before `destroy()` so the last turn's memories survive. Asks
   * the fork to settle up to `timeoutMs` (default 60s); past that it gives up
   * and the caller carries on, because a model request must never hold an exit
   * hostage. Every exit path whose process keeps living — the interactive CLI,
   * the daemon — skips this: the fork finishes on its own and `destroy()`
   * does not wait.
   */
  public async drainAutoMemory(
    timeoutMs: number = AUTO_MEMORY_DRAIN_TIMEOUT_MS,
  ): Promise<void> {
    const autoMemoryService =
      this.container.get<
        import("./services/autoMemoryService.js").AutoMemoryService
      >("AutoMemoryService");
    if (!autoMemoryService) return;
    await autoMemoryService.drain(timeoutMs);
  }

  /** Destroy managers, clean up resources */
  public async destroy(): Promise<void> {
    // Terminal guard: suppress any dispatch triggered during teardown (e.g. the
    // onLoadingChange(false) fired by abortAIMessage() below, or the dispatch
    // .finally re-check). Without this, leftover queued messages would be
    // dispatched fire-and-forget and outlive the agent. Never reset: destroy()
    // is terminal, no dispatch should ever start afterwards.
    this.isDestroyed = true;

    // The agent's REPL context dies with it: its variables, its timers and any
    // script still running in the background. This is also the path a subagent's
    // context takes, which is what the "a subagent gets its own context, released
    // when it ends" rule rests on.
    this.aiManager.releaseReplContext();

    // Flush telemetry, and only flush it: the providers are process-scoped, and
    // tearing them down here would silence the other agents sharing this process
    // (a host process can serve several sessions).
    //
    // There is no `session_end` event to go with it. Claude Code's customer leg
    // has none — a session's length and its token total are metrics there, and
    // the exit reason is a question only a local log can answer.

    // Record whatever active time is still open for this session before its
    // metrics are flushed, and drop its activity state so a resident daemon
    // does not accumulate one bucket per session ever opened.
    flushSessionActivity(this.messageManager.getSessionId());
    await flushTelemetry();

    // Clear message queue callback first to prevent any late triggers from
    // starting async work during teardown
    this.messageQueue.onMessageEnqueued = undefined;
    this.messageQueue.onQueueChanged = undefined;

    // Await any pending dispatch to prevent race conditions
    // with test teardown (e.g., V8 coverage stream cleanup)
    if (this.dispatchPromise) {
      await this.dispatchPromise.catch(() => {});
    }

    // Fire SessionEnd hooks (fire-and-forget, don't block shutdown)
    try {
      const sessionId = this.messageManager.getSessionId();
      const transcriptPath = this.messageManager.getTranscriptPath();
      await this.hookManager.executeSessionEndHooks(
        "stop",
        sessionId,
        transcriptPath,
      );
    } catch (error) {
      this.logger?.warn(`SessionEnd hooks failed: ${(error as Error).message}`);
    }

    // Flush the transcript, but never let a failed flush abort the teardown:
    // the callers (AgentBridge, the TUI) drop their own reference to this Agent
    // before/as they call destroy(), so anything beyond
    // this point that throws leaves a live Agent — and its MCP process tree —
    // unreachable, to be reaped only by process exit (issue #2758).
    try {
      await this.messageManager.saveSession();
      // Flush point: the transcript is about to be left behind for other
      // processes to list, so re-append the metadata entries at EOF. Must come
      // after saveSession (which returns early when nothing is unsaved).
      await this.messageManager.reAppendSessionMetadata();
    } catch (error) {
      this.logger?.warn(
        `Session transcript flush failed during destroy (teardown continues): ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    this.abortAIMessage(); // This will abort tools including Agent tool (subagents)
    this.abortBashCommand();
    this.abortSlashCommand();
    this.cronManager.stop();
    // Cleanup background task manager
    this.backgroundTaskManager.cleanup();
    // 会话销毁即回收：shell 退出时只入账、不动手（`nohup npm run dev &` 是正当
    // 用法），真正终止发生在这里 —— SIGTERM 一组一组发，宽限期后补 SIGKILL，
    // 将来若要对某类命令「退出时即放手」（CC 的 `atExit: "leave"`），出口在这个
    // 调用点：入账时带标记、这里跳过，而不是在 exit 钩子里分流。
    this.shellProcessReaper.reap();
    // Cleanup MCP connections
    await this.mcpManager.cleanup();
    // Cleanup LSP connections
    if (this.lspManager instanceof LspManager) {
      await this.lspManager.cleanup();
    }
    // Cleanup subagent manager
    this.subagentManager.cleanup();
    await this.subagentManager.destroy?.();
    // No drain of the auto-memory extraction fork here: destroy() is called by
    // hosts that keep running (interactive CLI, daemon) as
    // well as by ones about to exit, and a model request has no bound worth
    // putting on a teardown. A caller that is exiting and would lose the last
    // turn's memories calls `drainAutoMemory()` *before* destroy — that is what
    // `--print` does.

    // Cleanup skill manager
    await this.skillManager.destroy();
    // Cleanup live configuration reload
    try {
      await this.liveConfigManager.shutdown();
    } catch (error) {
      this.logger?.error(
        "Error shutting down live configuration reload:",
        error,
      );
    }
    // Drain live async work (dispatch, background subagents, fork subagents):
    // abort steps above make them settle; wait for them so no async side
    // effect outlives the agent. Timeout fallback keeps destroy bounded.
    const drained = await this.asyncWorkRegistry.drain();
    if (!drained) {
      this.logger?.error(
        `Async work did not drain: ${this.asyncWorkRegistry.size} live work item(s) remain after destroy`,
      );
    }

    // Unregister module-level listeners so the agent's object graph becomes
    // collectable.
    this.teardown();
    // Drop the reaper too: it holds an entry in the module-level exit-sweep set,
    // and a daemon must not accumulate one stranded ledger per session ever
    // opened. Entries are already gone (reap() above), so this only unlinks.
    this.shellProcessReaper.dispose();
    // Break the DI container's internal references (services/factories) so no
    // per-agent manager is retained through it after destroy.
    this.container.clear();
  }

  /**
   * Ask a side question without interrupting the main agent.
   *
   * Runs a single-turn fork of the conversation that reuses the main loop's
   * system prompt, tools, and memory injection (prompt-cache friendly) and
   * never executes tools. The abort signal lets the UI cancel a pending
   * question (loading dismiss); aborts propagate as thrown errors.
   *
   * @param question - The side question to ask
   * @param abortSignal - Optional signal to abort the pending request
   * @returns Promise that resolves to the AI's answer
   */
  public async askBtw(
    question: string,
    abortSignal?: AbortSignal,
    onContent?: (content: string) => void,
    onReasoning?: (content: string) => void,
    history?: BtwHistoryTurn[],
    segmentId?: string,
  ): Promise<string> {
    this.assertNotDestroyed();
    const result = await this.aiManager.runBtwFork(
      question,
      abortSignal,
      onContent,
      onReasoning,
      history,
      segmentId,
    );
    return result.content ?? result.error ?? "No response received";
  }

  /**
   * Discard one side-chat segment: release its frozen parent-conversation prefix and
   * abort the question that is still in flight.
   */
  public closeBtw(segmentId: string): void {
    this.aiManager.releaseBtwSegment(segmentId);
  }

  /**
   * Send a message to the AI agent with optional images
   *
   * @param content - The text content of the message to send
   * @param images - Optional array of images to include with the message
   * @param images[].path - File path to the image or base64 encoded image data
   * @param images[].mimeType - MIME type of the image (e.g., 'image/png', 'image/jpeg')
   * @returns Promise that resolves when the message has been processed
   *
   * @example
   * ```typescript
   * // Send a text message
   * await agent.sendMessage("Hello, how are you?");
   *
   * // Send a message with images using file paths
   * await agent.sendMessage("What do you see in these images?", [
   *   { path: "/path/to/image.png", mimeType: "image/png" },
   *   { path: "/path/to/photo.jpg", mimeType: "image/jpeg" }
   * ]);
   *
   * // Send a message with base64 encoded image
   * await agent.sendMessage("Analyze this image", [
   *   { path: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAA...", mimeType: "image/png" }
   * ]);
   * ```
   */
  public async sendMessage(
    content: string,
    images?: UserImage[],
  ): Promise<void> {
    this.assertNotDestroyed();

    // A message is the user's interaction with this session — the SDK-level
    // equivalent of typing at the prompt. Recorded before the busy check so a
    // queued message counts too; consecutive messages under five seconds apart
    // are what `lewis.active_time{type=user}` measures.
    recordUserActivity(this.telemetryContext);

    // If the agent is busy, enqueue the message — unless it's an immediate
    // slash command (e.g., /clear, /compact) that should execute
    // right away even while AI is processing
    if (this.aiManager.isLoading || this.isCommandRunning) {
      const trimmed = content.trim();
      const isImmediate =
        trimmed.startsWith("/") &&
        trimmed !== "/" &&
        this.slashCommandManager.isImmediateCommand(trimmed);

      if (!isImmediate) {
        this.messageQueue.enqueue({
          content,
          images,
        });
        this.options.callbacks?.onQueuedMessagesChange?.(this.queuedMessages);
        return;
      }
      // Immediate slash command: fall through to InteractionService
    }

    await InteractionService.sendMessage(
      this.interactionContext(),
      content,
      images,
    );
  }

  // ========== Additional Directories ==========

  /**
   * Get the effective additional directories for this session (config +
   * session-level union), matching what is listed in the system prompt.
   */
  public getAdditionalDirectories(): string[] {
    return this.permissionManager.getEffectiveAdditionalDirectories();
  }

  // ========== MCP Management Methods ==========

  /** Get all MCP server status */
  public getMcpServers(): McpServerStatus[] {
    return this.mcpManager.getAllServers();
  }

  /**
   * Connect MCP server (a user action — the only path allowed to override a
   * previous explicit disconnect; see `McpManager.connectServer`).
   */
  public async connectMcpServer(serverName: string): Promise<boolean> {
    // The dial answers an outcome (it also carries *why* it failed, for
    // telemetry); this public surface only ever promised a boolean.
    return (await this.mcpManager.connectServer(serverName, true)).ok;
  }

  /** Disconnect MCP server */
  public async disconnectMcpServer(serverName: string): Promise<boolean> {
    return await this.mcpManager.disconnectServer(serverName);
  }

  /**
   * Stop an MCP server and dial it again — the panel's `Reconnect`.
   *
   * Not the same as `connectMcpServer` on a live server: that one answers `true`
   * without doing anything, because "already connected" is a success. Here the
   * old connection (and the process tree it spawned) is closed first, which is
   * the whole point of the action.
   */
  public async reconnectMcpServer(serverName: string): Promise<boolean> {
    return (await this.mcpManager.reconnectServer(serverName)).ok;
  }

  /**
   * Replace host-provided MCP server declarations on a live agent.
   *
   * A client re-attaching to a session that is already running in this process
   * sends fresh `mcpServers` in `initialize`; the live agent keeps its manager,
   * so the new declarations are applied in place: changed servers are torn
   * down and re-dialed (in the background), unchanged ones keep their
   * connection.
   */
  public async applyHostMcpServers(
    servers: Record<string, McpServerConfig>,
  ): Promise<void> {
    await this.mcpManager.applyHostServers(servers);
  }

  /**
   * Switch an MCP server on or off for good.
   *
   * Writes `disabled` into the config file the server came from, so the answer
   * outlives this session: a disabled server is not dialed by anything, which
   * is what makes it usable as a per-project switch rather than a temporary
   * disconnect. Switching one back on dials it immediately.
   */
  public async setMcpServerEnabled(
    serverName: string,
    enabled: boolean,
  ): Promise<{ ok: boolean; error?: string }> {
    return await this.mcpManager.setServerEnabled(serverName, enabled);
  }

  /**
   * Finish an MCP authorization with the value the user pasted (the whole
   * redirect URL from the browser's address bar, or just the code).
   *
   * Exposed to every host because the panel is where the authorization was
   * started: a browser that cannot reach this machine's loopback port is not an
   * exotic case (remote session, browser on another computer, a proxy that drops
   * the redirect), and without this the 「去授权」 button is a dead end for exactly
   * those users.
   */
  public async completeMcpAuthorization(
    serverName: string,
    value: string,
  ): Promise<{ ok: boolean; error?: string }> {
    return await this.mcpManager.completeAuthorization(serverName, value);
  }

  /**
   * Re-authenticate an MCP server: drop the stored token the server is refusing,
   * then dial so a fresh authorization URL comes out.
   *
   * Distinct from `connectMcpServer` on purpose: a redial alone keeps the token
   * on disk, the SDK refreshes it and answers "authorized" without a browser, and
   * the user is back at the same 401 with no URL to open.
   */
  public async reauthorizeMcpServer(serverName: string): Promise<boolean> {
    return await this.mcpManager.reauthorizeServer(serverName);
  }

  /**
   * Clear this machine's authentication for one MCP server.
   *
   * Revokes on the authorization server when it advertises a revocation endpoint
   * (RFC 7009) and deletes the local credentials either way. `revoked` is what
   * lets the caller phrase the outcome honestly: only `true` may be reported as
   * 「已撤销」.
   */
  public async clearMcpAuthorization(serverName: string): Promise<{
    ok: boolean;
    revoked: boolean;
    kept: number;
    note?: string;
    error?: string;
  }> {
    return await this.mcpManager.clearAuthorization(serverName);
  }

  /**
   * Remove an MCP server from a persisted config file (user ~/.lewis/mcp.json
   * or project <workdir>/.mcp.json), then disconnect and drop it from memory.
   */
  public async removeMcpServer(
    scope: "user" | "project",
    serverName: string,
  ): Promise<boolean> {
    return await this.mcpManager.removeServerFromConfig(scope, serverName);
  }

  /** The user-level MCP config path (~/.lewis/mcp.json) */
  public getUserMcpConfigPath(): string {
    return this.mcpManager.getUserConfigPath();
  }

  /** The project-level MCP config path (<workdir>/.mcp.json) */
  public getProjectMcpConfigPath(): string {
    return this.mcpManager.getProjectConfigPath();
  }

  // ========== Slash Command Management Methods ==========

  /**
   * Get all available slash commands.
   */
  public async getSlashCommands(): Promise<SlashCommand[]> {
    return this.slashCommandManager.getCommands();
  }

  /** Check if slash command exists */
  public hasSlashCommand(commandId: string): boolean {
    return this.slashCommandManager.hasCommand(commandId);
  }

  /** Reload custom commands */
  public async reloadCustomCommands(): Promise<void> {
    await this.skillManager.initialize();
    this.slashCommandManager.reloadCustomCommands();
    this.slashCommandManager.registerSkillCommands(
      this.skillManager.getAvailableSkills(),
    );
  }

  /** Get custom command details */
  public getCustomCommand(commandId: string): CustomSlashCommand | undefined {
    return this.slashCommandManager.getCustomCommand(commandId);
  }

  /** Get all custom commands */
  public getCustomCommands(): CustomSlashCommand[] {
    return this.slashCommandManager.getCustomCommands();
  }

  /**
   * Register a custom slash command
   */
  public registerSlashCommand(command: SlashCommand): void {
    this.slashCommandManager.registerCommand(command);
  }

  /**
   * Get the current permission mode
   */
  public getPermissionMode(): PermissionMode {
    return this.toolManager.getPermissionMode();
  }

  /**
   * Get the names of tools currently visible to the AI model (filtered by
   * permission mode, denied rules, etc.)
   */
  public getAvailableToolNames(): string[] {
    return this.toolManager.getToolsConfig().map((t) => t.function.name);
  }
  /**
   * Set the permission mode
   * @param mode - The new permission mode
   */
  public setPermissionMode(mode: PermissionMode): void {
    this.logger?.debug("Setting permission mode", { mode });
    this.toolManager.setPermissionMode(mode);

    this.planManager.handlePlanModeTransition(mode);

    this.options.callbacks?.onPermissionModeChange?.(mode);
  }

  /**
   * Truncate history to a specific index and revert file changes.
   * @param index - The index of the user message to truncate to.
   */
  public async truncateHistory(index: number): Promise<void> {
    await this.messageManager.truncateHistory(index, this.reversionManager);
    // After truncating history, the task list might have changed, so refresh it.
    // We explicitly load tasks and trigger the callback to ensure UI updates immediately and in order.
    const tasks = await this.taskManager.listTasks();
    this.options.callbacks?.onTasksChange?.(tasks);
  }

  /**
   * 导出当前会话的完整转录（`/export` 的 SDK 半边）：整条线程 + 供命令反馈用的统计。
   *
   * 渲染成文字由宿主做（CLI 用 Ink 组件渲染再剥 ANSI，与 Claude Code 同路）。
   */
  public async exportTranscript(): Promise<TranscriptExport> {
    const { loadTranscriptForExport } = await import(
      "./services/transcriptExport.js"
    );
    return loadTranscriptForExport(this.sessionFilePath);
  }

  /**
   * `/rewind` 的检查点表（`{id, content, index}`）：扫转录当场投影，不留整份
   * 线程。`index` 与 `truncateHistory(index)` 的下标同义。
   */
  public getRewindCheckpoints(): Promise<RewindCheckpoint[]> {
    return this.messageManager.getRewindCheckpoints();
  }

  /** Get the full message thread including parent sessions */
  public async getFullMessageThread(): Promise<{
    messages: Message[];
    sessionIds: string[];
  }> {
    return this.messageManager.getFullMessageThread();
  }

  /** 按 id 找回滚目标（位置 + 文本），供「回滚到这条消息」用。 */
  public findRewindTarget(
    messageId: string,
  ): Promise<{ index: number; content: string } | undefined> {
    return this.messageManager.findRewindTarget(messageId);
  }

  /** Answer a `getMessages` request: the whole list, or one page of it. */
  public async getMessagePage(
    window: MessageWindow,
  ): Promise<MessageWindowResult> {
    return this.messageManager.getMessagePage(window);
  }

  /** 会话消息大纲的索引：整份转录里每条带文本用户消息的 id 与文本首段。 */
  public getTranscriptOutline(): Promise<TranscriptOutlineEntry[]> {
    return this.messageManager.getTranscriptOutline();
  }

  /** 这一刻有谁在看这条会话（基础集 + 附加集）。 */
  public sessionConsumers(): readonly SessionConsumerKind[] {
    return this.sessionConsumersState.current();
  }

  /** 覆盖运行期附加消费者；没变化时不触发回调。 */
  public setAttachedConsumers(kinds: readonly string[]): void {
    const valid = kinds.filter(isSessionConsumerKind);
    if (this.sessionConsumersState.setAttached(valid)) {
      this.options.callbacks?.onSessionConsumersChange?.(
        this.sessionConsumers(),
      );
    }
  }

  private get sessionConsumersState(): SessionConsumers {
    return this.container.get<SessionConsumers>("SessionConsumers")!;
  }

  /** Totals for the session list (the list starts at the last compaction). */
  public getThreadSummary(): {
    messageCount: number;
    firstUserText?: string;
    lastActiveAt?: string;
  } {
    return this.messageManager.getThreadSummary();
  }

  /**
   * Get the current plan file path (for testing and UI)
   */
  public getPlanFilePath(): string | undefined {
    return this.permissionManager.getPlanFilePath();
  }

  /**
   * Resolve once the plan file path has been generated and set after entering
   * plan mode. Resolves `undefined` when no generation is in flight.
   * Used by the CLI /plan command and the stdio getPlanFile RPC to avoid
   * querying the model before the path is known (the plan mode reminder needs
   * the path to be set).
   */
  public awaitPlanFilePath(): Promise<string | undefined> {
    return this.planManager.awaitPlanFilePath();
  }

  /**
   * Get all currently allowed rules (user-defined and default)
   */
  public getAllowedRules(): string[] {
    return [
      ...this.permissionManager.getAllowedRules(),
      ...this.permissionManager.getDefaultAllowedRules(),
    ];
  }

  /**
   * Get only user-defined allowed rules
   */
  public getUserAllowedRules(): string[] {
    return this.permissionManager.getAllowedRules();
  }

  /**
   * Check permission for a tool call (for testing)
   */
  public async checkPermission(
    context: import("./types/permissions.js").ToolPermissionContext,
  ): Promise<import("./types/permissions.js").PermissionDecision> {
    return this.permissionManager.checkPermission(context);
  }

  /**
   * Add a persistent permission rule
   * @param rule - The rule to add (e.g., "Bash(ls)")
   */
  public async addPermissionRule(rule: string): Promise<void> {
    await this.permissionManager.addPermissionRule(rule);
  }

  /**
   * Get subagent instance by ID
   * @param subagentId - The ID of the subagent instance
   * @returns The subagent instance or null if not found
   */
  public getSubagentInstance(
    subagentId: string,
  ): import("./managers/subagentManager.js").SubagentInstance | null {
    return this.subagentManager.getInstance(subagentId);
  }

  /**
   * Get all subagent configurations visible in this session (built-in,
   * user, project, and plugin agents).
   * @returns The list of subagent configurations
   */
  public getSubagentConfigurations(): import("./utils/subagentParser.js").SubagentConfiguration[] {
    return this.subagentManager.getConfigurations();
  }

  /**
   * Get all skill metadata visible in this session (builtin, personal,
   * project, and plugin skills).
   * @returns The list of skill metadata
   */
  public getSkillMetadata(): SkillMetadata[] {
    return this.skillManager.getAvailableSkills();
  }

  /**
   * Delete a user/personal or project skill by removing its directory.
   * Builtin and plugin skills are read-only and cannot be deleted.
   * @param name - The skill name as shown in skill metadata
   * @returns true if the skill was deleted
   */
  public async deleteSkill(name: string): Promise<boolean> {
    return await this.skillManager.deleteSkill(name);
  }

  /**
   * Delete a user-level or project-level subagent by removing its markdown
   * file. Builtin and plugin agents are read-only and cannot be deleted.
   * @param name - The subagent name as shown in configurations
   * @returns true if the subagent was deleted
   */
  public async deleteSubagent(name: string): Promise<boolean> {
    return await this.subagentManager.deleteSubagent(name);
  }

  /**
   * Get hook configurations at a specific scope (user or project settings.json;
   * plugin hooks come from the hook manager's plugin-registered set).
   */
  public async getHooksByScope(
    scope: "user" | "project" | "plugin",
  ): Promise<Partial<Record<HookEvent, HookEventConfig[]>>> {
    if (scope === "plugin") {
      return this.hookManager.getPluginHooks();
    }
    return await this.configurationService.getHooksByScope(this.workdir, scope);
  }

  /**
   * Absolute path of the settings.json holding hooks at `scope` — user
   * `~/.lewis/settings.json` or project `<workdir>/.lewis/settings.json`. Hosts
   * pass it to the GUI so editors / file panels can open the file (they cannot
   * expand `~`).
   */
  public getHookConfigPath(scope: "user" | "project"): string {
    return this.configurationService.getHookConfigPath(this.workdir, scope);
  }

  /**
   * Delete a hook at a specific scope, identified by hookName of the form
   * `Event:Matcher`.
   */
  public async deleteHook(
    scope: "user" | "project",
    hookName: string,
  ): Promise<void> {
    await this.configurationService.deleteHook(this.workdir, scope, hookName);
  }

  /**
   * Get currently active subagent instances (status active/initializing).
   * @returns The list of active subagent instances
   */
  public getActiveSubagentInstances(): import("./managers/subagentManager.js").SubagentInstance[] {
    return this.subagentManager.getActiveInstances();
  }

  /**
   * Get the current task list ID
   */
  public get taskListId(): string {
    return this.taskManager.getTaskListId();
  }

  /**
   * Check if there are any running background tasks or active subagents
   */
  public get hasRunningBackgroundWork(): boolean {
    const runningTasks = this.backgroundTaskManager
      .getAllTasks()
      .some((t) => t.status === "running");
    const activeSubagents =
      this.subagentManager.getActiveInstances().length > 0;
    return runningTasks || activeSubagents;
  }

  /**
   * Check if there are pending items (messages, bang commands, or background
   * task notifications) in the message queue. Background task completion
   * notifications are enqueued before the main agent's dispatch consumes them,
   * so callers waiting for the agent to fully settle must also wait on this.
   */
  public get hasPendingMessages(): boolean {
    return this.messageQueue.hasPending();
  }
}
