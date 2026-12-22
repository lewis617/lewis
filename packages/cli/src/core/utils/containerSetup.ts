import { Container } from "./container.js";
import { normalizeEntrypoint } from "../constants/telemetry.js";
import { baseConsumersOf, SessionConsumers } from "../services/sessionConsumers.js";
import { ForegroundTaskManager } from "../managers/foregroundTaskManager.js";
import { ShellProcessReaper } from "../managers/shellProcessReaper.js";
import { BackgroundTaskManager } from "../managers/backgroundTaskManager.js";
import { MessageQueue } from "../managers/messageQueue.js";
import { TaskManager } from "../services/taskManager.js";
import { MessageManager } from "../managers/messageManager.js";
import { AIManager } from "../managers/aiManager.js";
import { TurnBudgetLedger } from "../managers/turnBudgetLedger.js";
import { ToolManager } from "../managers/toolManager.js";
import { McpManager } from "../managers/mcpManager.js";
import { LspManager } from "../managers/lspManager.js";
import { PermissionManager } from "../managers/permissionManager.js";
import { PlanManager } from "../managers/planManager.js";
import { HookManager } from "../managers/hookManager.js";
import { SkillManager } from "../managers/skillManager.js";
import { SlashCommandManager } from "../managers/slashCommandManager.js";
import { PluginManager } from "../managers/pluginManager.js";
import { BashModeManager } from "../managers/bashModeManager.js";
import { CronManager } from "../managers/cronManager.js";
import { WorkflowManager } from "../managers/workflowManager.js";
import { WorkflowRegistry } from "../workflow/workflowRegistry.js";
import { MemoryRuleManager } from "../managers/MemoryRuleManager.js";
import { ReversionManager } from "../managers/reversionManager.js";
import { SubagentManager } from "../managers/subagentManager.js";
import { LiveConfigManager } from "../managers/liveConfigManager.js";
import { ConfigurationService } from "../services/configurationService.js";
import { SandboxManager } from "../sandbox/SandboxManager.js";
import { getRgPath } from "./ripgrep.js";
import { ReversionService } from "../services/reversionService.js";
import { cleanupMetaOnlySessions } from "../services/session.js";
import { runSessionCleanupInBackground } from "./sessionCleanup.js";
import { MemoryService } from "../services/memory.js";
import { AutoMemoryService } from "../services/autoMemoryService.js";
import { USER_MEMORY_FILE } from "./constants.js";
import { getGitMainRepoRoot, readLinkedWorktree } from "./gitUtils.js";
import { toPosixPath } from "./path.js";
import { EDIT_TOOL_NAME, WRITE_TOOL_NAME } from "../constants/tools.js";
import { AsyncWorkRegistry } from "./asyncWorkRegistry.js";
import type { AgentOptions, McpServerConfig } from "../types/index.js";
import type {
  PermissionMode,
  Usage,
  Task,
  BackgroundTask,
  ToolPermissionContext,
} from "../types/index.js";

import { logger } from "./globalLogger.js";

export interface AgentContainerSetupOptions {
  options: AgentOptions;
  workdir: string;
  configurationService: ConfigurationService;
  systemPrompt?: string;
  stream: boolean;

  // Callbacks to Agent methods
  onBackgroundTasksChange: (tasks: BackgroundTask[]) => void;
  onTasksChange: (tasks: Task[]) => void;
  onPermissionModeChange: (mode: PermissionMode) => void;
  handlePlanModeTransition: (mode: PermissionMode) => void;
  setPermissionMode: (mode: PermissionMode) => void;
  addPermissionRule: (rule: string) => Promise<void>;
  addUsage: (usage: Usage) => void;
}

export interface AgentContainerSetupResult {
  container: Container;
  /**
   * Unregister module-level listeners registered during setup (remote settings
   * hot-update, auth change). Must be called when the agent is destroyed;
   * without it the module-level callback arrays pin the agent's object graph
   * (the callback closures capture per-agent managers).
   */
  teardown: () => void;
}

/**
 * Which worktree this session works in, as the pair of container slots the
 * worktree write guard reads (see {@link setupAgentContainer}). `null` when the
 * session is not in a worktree at all.
 *
 * A declared name keeps `git worktree list` as its answer: it is also the only
 * source that covers a hook-based worktree, which has no `.git` of its own.
 */
function resolveWorktreeScope(
  workdir: string,
  declaredName: string | undefined,
): { name: string; repoRoot: string } | null {
  if (declaredName) {
    return { name: declaredName, repoRoot: getGitMainRepoRoot(workdir) };
  }
  return readLinkedWorktree(workdir) ?? null;
}

export function setupAgentContainer(
  setupOptions: AgentContainerSetupOptions,
): AgentContainerSetupResult {
  const {
    options,
    workdir,
    configurationService,
    systemPrompt,
    stream,
    onBackgroundTasksChange,
    onTasksChange,
    onPermissionModeChange,
    handlePlanModeTransition,
    setPermissionMode,
    addPermissionRule,
    addUsage,
  } = setupOptions;

  const callbacks = options.callbacks || {};
  const container = new Container();
  container.register("AgentOptions", options);
  // Three directory tokens, and the difference is deliberate:
  //
  // - `CurrentWorkdir` MOVES. A `cd` in Bash re-registers it, EnterWorktree
  //   swaps in a worktree path, and the cwd-recovery path rewrites it. It is
  //   what tools should run in and what project rules load from.
  // - `WorkspaceRoot` is the session's *workspace*: it starts at the session's
  //   opening directory and only moves when the session itself relocates
  //   (EnterWorktree / ExitWorktree) — never on a Bash `cd`. It answers "which
  //   working tree is this conversation working in right now", which is what
  //   the user-looking-at surfaces need (diff panel, file-panel tree root,
  //   `@` file search). Same three-way split Claude Code makes
  //   (`originalCwd` vs `cwd` vs `projectRoot`).
  // - `SessionWorkdir` NEVER moves (except when a whole different session is
  //   restored into this agent). It answers "which directory was this session
  //   opened in", so anything that must stay stable for the session's lifetime
  //   — telemetry repository identity, audit anchors, transcript/session
  //   location — reads this one.
  //
  // Reaching for `CurrentWorkdir` when you meant "the session's directory" is
  // how the telemetry `vcs.repository.*` attributes ended up following the
  // shell (fixed 2026-10-22). If the value is an identity, it is
  // `SessionWorkdir`; if it is "what the user is looking at", it is
  // `WorkspaceRoot`.
  container.register("CurrentWorkdir", workdir);
  container.register("WorkspaceRoot", workdir);
  container.register("SessionWorkdir", workdir);
  // Normalised here rather than at each record site: the entrypoint is declared
  // once by the session's creator (the CLI, a host over stdio), and every manager
  // reads the same container key. A value outside
  // the known table resolves to undefined — "not declared", never exported.
  container.register("Entrypoint", normalizeEntrypoint(options.entrypoint));
  // 会话消费者：基础集由入口推导，附加集由运行期上报。
  container.register(
    "SessionConsumers",
    new SessionConsumers(
      baseConsumersOf(container.get<import("../constants/telemetry.js").HostEntrypoint | undefined>("Entrypoint")),
    ),
  );
  // 本次运行写不写转录（`-p --no-session-persistence` 的取反）。落成容器 token
  // 而不是只挂在 MessageManager 的选项上，是因为子代理有自己的 MessageManager，
  // 而子代理容器沿父链读同一份事实 —— 主转录与子代理转录必须一起收口。
  container.register("PersistSession", options.persistSession ?? true);
  // Module-level listener teardowns collected during setup and returned to the
  // agent, which invokes them in destroy(). The remote-settings callback
  // strongly captures the per-agent LiveConfigManager: without unsubscribing
  // it in destroy(), the module-level callback array keeps every created
  // agent's object graph alive even after the host drops its references.
  const teardowns: Array<() => void> = [];

  // Worktree scope — the three inputs `PermissionManager`'s write guard reads
  // (worktree name, main repo root, and `CurrentWorkdir` registered above).
  // A creator that *declared* a worktree (`lewis -w`, a host's createWorktree)
  // names it. Nobody else does: the daemon's `create --worktree`, a session
  // re-attached from disk after a restart and a conversation merely re-opened at
  // a worktree path all start from nothing but their workdir — which left every
  // input empty and skipped the guard for exactly the sessions stdio hosts run
  // (#3073). The session's opening directory answers it on its own, because
  // "linked git worktree of <repo>" is written into its `.git` file.
  const worktreeScope = resolveWorktreeScope(workdir, options.worktreeName);
  if (worktreeScope) {
    container.register("WorktreeName", worktreeScope.name);
    container.register("MainRepoRoot", worktreeScope.repoRoot);
  }

  // Per-agent worktree session state (EnterWorktree/ExitWorktree). Stored in the
  // container so it is isolated per session, not shared process-wide.
  container.register("WorktreeSession", null);

  const messageQueue = new MessageQueue();
  container.register("MessageQueue", messageQueue);

  // Registry of live async work that must drain before the agent is destroyed
  // (dispatch, background subagents, fork subagents — the fire-and-forget work
  // sites). destroy() awaits its drain() so no async work can outlive the agent.
  container.register("AsyncWorkRegistry", new AsyncWorkRegistry());

  const foregroundTaskManager = new ForegroundTaskManager(container);
  container.register("ForegroundTaskManager", foregroundTaskManager);

  // Per-agent ledger of the process groups a shell left behind (`nohup … &`,
  // `node server.js &`). Recorded when the shell exits, terminated in destroy()
  // — see `managers/shellProcessReaper.ts`. Per agent, not process-wide: a daemon hosting
  // several sessions must never reap another session's processes.
  const shellProcessReaper = new ShellProcessReaper();
  container.register("ShellProcessReaper", shellProcessReaper);
  container.register("ConfigurationService", configurationService);

  // OS-level sandbox for Bash. Reads the live merged configuration on every
  // judgment (so hot reload lands without extra plumbing) and loads
  // sandbox-runtime lazily — see `src/sandbox/SandboxManager.ts`.
  const sandboxManager = new SandboxManager({
    getConfiguration: () => configurationService.getCurrentConfiguration(),
    workdir,
    getRgPath: () => getRgPath(),
  });
  container.register("SandboxManager", sandboxManager);

  const memoryService = new MemoryService(container);
  container.register("MemoryService", memoryService);

  const autoMemoryService = new AutoMemoryService(container);
  container.register("AutoMemoryService", autoMemoryService);

  const memoryRuleManager = new MemoryRuleManager(container, { workdir });
  container.register("MemoryRuleManager", memoryRuleManager);

  const messageManager = new MessageManager(container, {
    callbacks: {
      ...callbacks,
      onSessionIdChange: (sessionId) => {
        const taskManager = container.get<TaskManager>("TaskManager");
        if (taskManager) {
          taskManager.syncWithSession().catch((error) => {
            logger.error("Failed to sync task list with session:", error);
          });
        }
        memoryService.clearCache();
        callbacks.onSessionIdChange?.(sessionId);
      },
    },
    workdir,
  });
  container.register("MessageManager", messageManager);

  const resolvedTaskListId =
    process.env.LEWIS_TASK_LIST_ID || messageManager.getRootSessionId();

  const taskManager = new TaskManager(container, resolvedTaskListId);
  container.register("TaskManager", taskManager);
  taskManager.on("tasksChange", async () => {
    const tasks = await taskManager.listTasks();
    onTasksChange(tasks);
  });
  taskManager.cleanupOldTaskLists(30).catch((error) => {
    logger.error("Failed to cleanup old task lists:", error);
  });

  const backgroundTaskManager = new BackgroundTaskManager(container, {
    callbacks: {
      ...callbacks,
      onBackgroundTasksChange: (tasks) => {
        onBackgroundTasksChange(tasks);
        callbacks.onBackgroundTasksChange?.(tasks);
      },
    },
    workdir,
  });
  container.register("BackgroundTaskManager", backgroundTaskManager);

  const mcpManager = new McpManager(container, {
    callbacks,
    mcpServers: options.mcpServers as
      | Record<string, McpServerConfig>
      | undefined,
  });
  container.register("McpManager", mcpManager);

  const lspManager = options.lspManager || new LspManager(container);
  container.register("LspManager", lspManager);

  // 技能发现只认配置里的附加目录。用户往 settings.json 的
  // `permissions.additionalDirectories` 里加一条，那个目录下的
  // `.lewis`/`.claude`/`.agents` 技能当场可用，不用重启。越界确认弹窗那种
  // 会话级授权只放宽权限，不额外扫技能（与它只写内存的口径一致）。
  //
  // 这里的构造期读其实是**空读**：`SkillManager` 在 `Agent` 的私有构造函数里建，
  // 那一刻 `configurationService` 还没加载任何配置（`currentConfiguration` 初值
  // null，`loadMergedConfiguration` 要等到 `Agent.create` → initialize 才跑），
  // 拿到的必然是空数组。真正的首次填充是 LiveConfigManager 启动监听时那次
  // reloadConfiguration —— 它把刚加载的配置当参数交给下面的 onReload。
  const configAdditionalDirectories = () =>
    configurationService.getCurrentConfiguration()?.permissions
      ?.additionalDirectories ?? [];

  const permissionManager = new PermissionManager(container, {
    instanceAllowedRules: options.allowedTools,
    instanceDeniedRules: options.disallowedTools,
  });
  if (configurationService.resolveAutoMemoryEnabled()) {
    const autoMemoryDir = memoryService.getAutoMemoryDirectory(workdir);
    permissionManager.addSystemAdditionalDirectory(autoMemoryDir);
    permissionManager.addSystemAdditionalDirectory(USER_MEMORY_FILE);
  }
  container.register("PermissionManager", permissionManager);
  permissionManager.setOnConfiguredPermissionModeChange((mode) => {
    handlePlanModeTransition(mode);
    onPermissionModeChange(mode);
  });

  const planManager = new PlanManager(container);
  container.register("PlanManager", planManager);

  const hookManager = new HookManager(container, workdir);
  if (options.hooks) {
    hookManager.loadConfiguration(options.hooks);
  }
  container.register("HookManager", hookManager);

  const skillManager = new SkillManager(container, {
    workdir,
    watch: options.watchSkills ?? true,
    skillsSources: options.skillsSources,
    additionalDirectories: configAdditionalDirectories(),
    skillsAllowlist: options.skillsAllowlist,
  });
  container.register("SkillManager", skillManager);

  const rootSessionId = messageManager.getRootSessionId();

  const reversionService = new ReversionService(rootSessionId);
  container.register("ReversionService", reversionService);
  reversionService.cleanupOldSessions(30).catch((error) => {
    logger.error("Failed to cleanup old file history:", error);
  });
  // Remove pre-existing meta-only session files (SessionStart hook context
  // with no real messages) that were persisted before lazy materialization.
  cleanupMetaOnlySessions()
    .then((count) => {
      if (count > 0) {
        logger.debug(`Removed ${count} meta-only session file(s)`);
      }
    })
    .catch((error) => {
      logger.error("Failed to cleanup meta-only session files:", error);
    });
  // Global session retention cleanup (cleanupPeriodDays, default 30 days).
  // Once per process; reads settings itself since config isn't loaded yet.
  // It also sweeps stale ephemeral worktrees, which is why it needs the
  // worktree this session was opened in (if any) to leave it alone.
  runSessionCleanupInBackground(workdir, options.worktreeName);
  const reversionManager = new ReversionManager(container);
  container.register("ReversionManager", reversionManager);

  const canUseToolWithPermissionRequest = options.canUseTool
    ? async (context: ToolPermissionContext) => {
        try {
          const results = await hookManager.executeHooks("PermissionRequest", {
            event: "PermissionRequest",
            projectDir: workdir,
            timestamp: new Date(),
            sessionId: messageManager.getSessionId(),
            transcriptPath: messageManager.getTranscriptPath(),
            cwd: workdir,
            toolName: context.toolName,
            toolInput: context.toolInput,
            planFilePath: permissionManager.getPlanFilePath(),
            env: Object.fromEntries(
              Object.entries(configurationService.getMergedEnv()).filter(
                (e) => e[1] !== undefined,
              ),
            ) as Record<string, string>,
          });

          if (results.length > 0) {
            const processResult = hookManager.processHookResults(
              "PermissionRequest",
              results,
              messageManager,
            );

            if (processResult.shouldBlock) {
              return {
                behavior: "deny",
                message:
                  processResult.errorMessage ||
                  "Permission denied by hook execution",
                // A hook decided, not the user: the prompt never appeared, so
                // `checkPermission` must not read this as a rejection.
                source: "hook" as const,
              };
            }
          }
        } catch (error) {
          logger.warn("Failed to execute permission request hooks", {
            toolName: context.toolName,
            error: error instanceof Error ? error.message : String(error),
          });
        }

        const decision = await options.canUseTool!(context);

        if (decision.newPermissionMode) {
          setPermissionMode(decision.newPermissionMode);
        }

        if (decision.newPermissionRule) {
          await addPermissionRule(decision.newPermissionRule);
        }

        if (decision.newAdditionalDirectory) {
          // Session-level only: the user approved this directory from the
          // confirmation dialog (never persisted to settings).
          permissionManager.addInstanceAdditionalDirectory(
            decision.newAdditionalDirectory,
          );
          // The dialog option is "允许本会话编辑 <目录名>/" — it has to cover
          // later edits too, otherwise `default` mode would keep prompting for
          // every Write/Edit in that directory. Forward slashes: minimatch
          // treats the pattern `\` as an escape, while it normalises the input
          // path's separators on Windows.
          const pattern = `${toPosixPath(decision.newAdditionalDirectory)}/**`;
          permissionManager.addInstanceAllowedRule(
            `${EDIT_TOOL_NAME}(${pattern})`,
          );
          permissionManager.addInstanceAllowedRule(
            `${WRITE_TOOL_NAME}(${pattern})`,
          );
        }

        return decision;
      }
    : undefined;

  const toolManager = new ToolManager({
    container,
    tools: options.tools,
    customTools: options.customTools ?? [],
  });
  container.register("ToolManager", toolManager);

  container.register("PermissionMode", options.permissionMode);
  // Register the full permission mode transition (Agent.setPermissionMode) so
  // tools like EnterPlanMode can trigger planManager.handlePlanModeTransition
  // and onPermissionModeChange even in bypass mode (where canUseTool is skipped).
  container.register("PermissionModeTransition", setPermissionMode);
  container.register("CanUseToolCallback", canUseToolWithPermissionRequest);

  const liveConfigManager = new LiveConfigManager(container, {
    workdir,
    onReload: async (config) => {
      const models = configurationService.getConfiguredModels();
      callbacks.onConfiguredModelsChange?.(models);
      // Re-evaluate feature-gated tools (REPL / task tools / shell gate) so
      // toggling a flag applies without a restart.
      toolManager.reloadFeatureGatedTools();
      await skillManager.reloadFeatureGatedSkills().catch((error) => {
        logger.error("Failed to reload feature-gated skills:", error);
      });
      // 附加目录同样要跟着配置走：settings.json 里加/删一条
      // `permissions.additionalDirectories`，那个目录下的项目技能当场可（不）用。
      // 用 reload 传进来的这份新配置，**不要**回读
      // `configurationService.getCurrentConfiguration()`：turn 进行中它返回的是本轮
      // 起点的快照（LiveConfigManager 在 onTurnStart 里 structuredClone 的那份），
      // 回读会把「agent 正跑着、用户顺手改 settings」这条路径的改动当成没变，
      // 而 reload 只在文件变化时触发一次 ⇒ 那个技能要等重启才出现。
      // 列表没变时这一步是空操作。
      await skillManager
        .setAdditionalDirectories(
          config.permissions?.additionalDirectories ?? [],
        )
        .catch((error) => {
          logger.error("Failed to rescan skills after config reload:", error);
        });
    },
  });
  container.register("LiveConfigManager", liveConfigManager);

  // The turn-scoped configuration snapshot is held by LiveConfigManager (it owns
  // the turn boundaries and the live reload) and read by ConfigurationService's
  // resolve chain, so a mid-turn settings.json change applies from the next turn
  // instead of shifting values under the running one.
  configurationService.setTurnSnapshotSource(() =>
    liveConfigManager.getTurnSnapshot(),
  );

  const subagentManager = new SubagentManager(container, {
    workdir,
    onUsageAdded: (usage: Usage) => addUsage(usage),
    stream,
    watch: options.watchAgents ?? true,
  });
  container.register("SubagentManager", subagentManager);

  // Turn-scoped output-token ledger, shared by the main agent loop and every
  // workflow of the same turn. Registered
  // before both AIManager (which counts into it) and WorkflowManager (which reads
  // it) so they resolve the same instance; subagent containers inherit it through
  // the container parent chain, so a workflow agent's tokens count too.
  container.register("TurnBudgetLedger", new TurnBudgetLedger());

  const aiManager = new AIManager(container, {
    callbacks: {
      ...callbacks,
      onUsageAdded: (usage: Usage) => addUsage(usage),
    },
    workdir,
    systemPrompt,
    stream,
    maxTurns: options.maxTurns,
  });
  container.register("AIManager", aiManager);

  const slashCommandManager = new SlashCommandManager(container, { workdir });
  container.register("SlashCommandManager", slashCommandManager);
  slashCommandManager.initialize();

  // Name → script resolution for `Workflow({name})`: plugin workflows and the
  // on-disk library share this one registry. Registered before PluginManager so plugin
  // loads can register into it.
  container.register("WorkflowRegistry", new WorkflowRegistry(workdir));

  const pluginManager = new PluginManager(container, { workdir });
  container.register("PluginManager", pluginManager);

  const bashModeManager = new BashModeManager(container, { workdir });
  container.register("BashModeManager", bashModeManager);

  const cronManager = new CronManager(container, messageManager.getSessionId());
  container.register("CronManager", cronManager);
  cronManager.start();

  const workflowManager = new WorkflowManager(container);
  container.register("WorkflowManager", workflowManager);

  return {
    container,
    teardown: () => {
      for (const unsubscribe of teardowns) {
        unsubscribe();
      }
    },
  };
}
