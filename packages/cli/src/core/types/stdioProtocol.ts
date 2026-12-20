/**
 * The lewis daemon JSON-RPC method namespace.
 *
 * This file is the **single** declaration of it, and it is load-bearing rather
 * than documentation: `AgentBridge.handleRequest` / `NotificationEmitter` are
 * typed with these unions, so the two ends of the wire cannot drift apart
 * silently.
 *
 * Both directions are compiler-enforced:
 * - a method the bridge implements but the union lacks → the `case` does not
 *   typecheck against the switch's subject (and the `never` check in the
 *   bridge's `default:` branch fails too);
 * - a union member the bridge forgot to implement → the same `never` check
 *   fails;
 * - a typo at a call site → does not compile.
 *
 * JSON-RPC `method` arrives as an untrusted string at the transport boundary;
 * the cast happens exactly there and nowhere else.
 */

// ── Client → Server request methods ─────────────────────────────

export type RequestMethod =
  | "initialize"
  | "destroy"
  | "restoreSession"
  | "listSessions"
  | "listAllSessions"
  | "renameSession"
  | "relocateSessionTranscript"
  | "getSessionInfo"
  | "sendMessage"
  | "bang"
  | "askBtw"
  | "closeBtw"
  | "abortMessage"
  | "clearMessages"
  | "rewindToMessage"
  | "branchSession"
  | "listRewindCheckpoints"
  | "deleteQueuedMessage"
  | "updateQueuedMessage"
  | "deleteQueuedMessageById"
  | "getMessages"
  | "getTranscriptOutline"
  | "exportTranscript"
  | "setPermissionMode"
  | "getPermissionMode"
  | "getViewMode"
  | "getPlanFile"
  | "getImagePreview"
  | "getTextPreview"
  | "getAdditionalDirectories"
  | "getMcpServers"
  | "connectMcpServer"
  | "disconnectMcpServer"
  | "removeMcpServer"
  | "completeMcpAuthorization"
  | "reauthorizeMcpServer"
  | "clearMcpAuthorization"
  | "getMcpConfigPaths"
  | "getSlashCommands"
  | "getSubagentConfigurations"
  | "getSkillMetadata"
  | "getContextBreakdown"
  | "getSessionUsage"
  | "deleteSkill"
  | "deleteSubagent"
  | "getHooksByScope"
  | "deleteHook"
  | "searchFiles"
  | "getPromptHistory"
  | "searchPromptHistory"
  | "updateConfig"
  | "getConfiguredModels"
  | "setModel"
  // User preferences (global — read/write user-level ~/.lewis/settings.json)
  | "getUserSettings"
  | "updateUserSettings"
  // Permissions (daemon attach: re-surface pending approvals after reconnect)
  | "listPendingPermissions"
  // Daemon (global — list in-memory session registry, no session required)
  | "listDaemonSessions"
  // Daemon identity (global — version + build hash of the running CLI bundle).
  // Answered only by the daemon transport, which registers `daemonInfo`.
  | "getDaemonInfo"
  // Daemon-only graceful exit; answered only when the transport registered
  // `onShutdownRequest`.
  | "shutdown"
  // Memory files (user ~/.lewis/AGENTS.md, project <workdir>/AGENTS.md, local AGENTS.local.md)
  | "getAgentsContent"
  | "setAgentsContent"
  // Plugins / marketplaces (global — no session required; normal plugins only)
  | "listPlugins"
  | "installPlugin"
  | "uninstallPlugin"
  | "enablePlugin"
  | "disablePlugin"
  | "getProjectSettings"
  | "getHooksConfig"
  | "getMcpConfig"
  | "setBuiltinPluginEnabled"
  | "updatePlugin"
  | "reloadPlugins"
  | "listMarketplaces"
  | "refreshMarketplaces"
  | "addMarketplace"
  | "removeMarketplace"
  | "updateMarketplace"
  | "compact"
  | "getBackgroundTaskOutput"
  | "stopBackgroundTask"
  | "backgroundCurrentTask"
  | "getWorkflowRuns"
  | "getWorkflowAgentActivity"
  | "stopWorkflowRun"
  // Git / worktree (global — no session required)
  | "listGitBranches"
  | "createWorktree"
  | "getWorktreeChanges"
  | "getSessionWorktreeChanges"
  | "removeWorktree"
  // Filesystem (global — no session required)
  | "listDirectories"
  | "listDirectoryEntries"
  | "getRecentWorkdirs"
  | "rememberRecentWorkdir"
  | "forgetRecentWorkdir"
  | "getWorkspaceDiff";

// ── Client → Server notification methods ────────────────────────

export type ClientNotificationMethod = "permissionResponse";

// ── Shared protocol payload types ───────────────────────────────

/** Identity reported by a daemon via `getDaemonInfo`. */
export interface DaemonInfo {
  /** package.json version of the CLI that launched the daemon. */
  version: string;
  /** sha256 of dist/bundle/lewis.mjs the daemon is running, when bundled. */
  buildId?: string;
  /** OS process id — lets a client kill a daemon that ignores shutdown. */
  pid?: number;
}

export interface InitializeParams {
  workdir?: string;
  restoreSessionId?: string;
  apiKey?: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
  model?: string;
  fastModel?: string;
  permissionMode?: import("./permissions.js").PermissionMode;
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  pluginDirs?: string[];
  mcpServers?: Record<string, import("./mcp.js").McpServerConfig>;
  worktreeName?: string;
  isNewWorktree?: boolean;
  /** Which host the session belongs to (cli / desktop / vscode / jetbrains). */
  entrypoint?: string;
}

export interface InitializeResult {
  sessionId: string;
  currentWorkdir: string;
  sessionCwd: string;
  workspaceRoot: string;
  repoRoot?: string;
  worktree?: {
    path: string;
    branch?: string;
    repoRoot: string;
    hookBased: boolean;
  };
  permissionMode: import("./permissions.js").PermissionMode;
  latestTotalTokens: number;
}

/**
 * Context-window usage snapshot. `percent` is always present; `tokens` /
 * `window` are optional for backward compatibility with hosts that only render
 * the percentage.
 */
export interface ContextUsage {
  percent: number;
  tokens?: number;
  window?: number;
}

/** One step of the first-start progress caption (host-side or CLI-side). */
export type StartupStage =
  | "connecting"
  | "checkingEnvironment"
  | "downloadingRuntime"
  | "installingRuntime"
  | "syncingCli"
  | "downloadingToolDeps"
  | "startingSession";

// ── Server → Client notification methods ────────────────────────

export type ServerNotificationMethod =
  /** A message was appended to the conversation. */
  | "userMessageAdded"
  | "assistantMessageAdded"
  /** A half-streamed assistant message was discarded: `{ messageId }`. */
  | "assistantMessageDiscarded"
  /** A pure-delta text chunk: `{ messageId, chunk, stage }`. */
  | "assistantContentUpdated"
  /** A pure-delta reasoning chunk: `{ messageId, chunk, stage }`. */
  | "assistantReasoningUpdated"
  /** A tool block changed: streaming frames omit `parameters` and cut images. */
  | "toolBlockUpdated"
  /** A human-facing notice was appended: `{ level, content, scope? }`. */
  | "noticeAdded"
  /** Turn/streaming state: `{ loading, latestTotalTokens? }`. */
  | "loadingChange"
  /** Slash-command / foreground command state: `{ running }`. */
  | "commandRunningChange"
  /** Outbound message queue changed: `{ messages }`. */
  | "queuedMessagesChange"
  /** Todo/task list changed: `{ tasks }`. */
  | "tasksChange"
  /** The bound session's id moved: `{ sessionId }`. */
  | "sessionIdChange"
  /** Permission mode changed: `{ mode }`. */
  | "permissionModeChange"
  /** MCP server statuses changed: `{ servers }`. */
  | "mcpServersChange"
  /** The live working directory changed: `{ workdir }`. */
  | "workdirChange"
  /** The session's workspace root changed: `{ workspaceRoot }`. */
  | "workspaceRootChange"
  /** A machine notification block was appended to the conversation. */
  | "notificationMessageAdded"
  /** An approval request awaits a client answer. */
  | "permissionRequest"
  /** A pending approval is no longer pending: `{ requestId }`. */
  | "permissionResolved"
  /** A compact boundary block was added to the conversation. */
  | "compactBlockAdded"
  /** Conversation compaction started or ended: `{ isCompacting }`. */
  | "compactionStateChange"
  /** Streaming text from the compaction fork. */
  | "compactionContentUpdate"
  /** The session's plan file was updated: `{ content }`. */
  | "planFileUpdated"
  /** Background tasks changed: `{ tasks }` (serializable summaries). */
  | "backgroundTasksChange"
  /** Streaming side-chat output. */
  | "btwContent"
  /** Context-window usage snapshot. */
  | "contextUsage"
  /** Startup progress caption (global, no sessionId). */
  | "startupStage"
  /** A one-shot process-level notice (global, no sessionId). */
  | "hostNotice"
  /** Content-free catch-up signal on `restoreSession` re-attach. */
  | "messagesChange";
