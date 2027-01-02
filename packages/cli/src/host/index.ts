/**
 * 宿主面入口（desktop 主进程 / 外部宿主使用）。
 *
 * 只导出窄模块：常量、协议类型、消息窗口工具、错误处理、无闪窗 execFile
 * 与 daemon 客户端。用户设置的读写走 daemon RPC
 * （`getUserSettings` / `updateUserSettings`），宿主不需要也不应该把
 * settings.json 读写实现拉进来。不要从这里（或宿主代码里）导入 CLI 桶入口
 * `@lewis617/lewis`：那会把整套 agent 运行时与可选原生依赖拉进宿主进程。
 */
export * from "../core/constants/index.js";
export * from "../core/types/messageWindow.js";
export * from "../core/types/transcriptOutline.js";
export * from "../core/types/transcriptExport.js";
export * from "../core/utils/authoritativeCli.js";
export * from "../core/utils/errorUtils.js";
export * from "../core/utils/execFileHidden.js";
export * from "../core/utils/managedNode.js";
export * from "../core/utils/messageWindow.js";
export * from "../daemon/runtime.js";
export * from "../daemon/socketPath.js";
export * from "../stdio/protocol.js";
export * from "./client/daemonClient.js";
export * from "./client/daemonIdentity.js";

// 宿主协议用到的纯类型。全部是 `export type`：编译后从宿主 JS bundle
// 中完全擦除，不会把 core 运行时（builtin / UI / agent runtime）带进来。
export type {
  Message,
  MessageBlock,
  TextBlock,
  NoticeBlock,
  ToolBlock,
  ImageBlock,
  CompactBlock,
  ReasoningBlock,
  TaskNotificationBlock,
  NoticeLevel,
  NoticeScope,
  UserImage,
  Task,
  TaskStatus,
  AskUserQuestion,
  AskUserQuestionInput,
  AskUserQuestionOption,
  BackgroundTaskSummary,
  SerializableWorkflowRun,
  WorkflowAgentState,
  QueuedMessage,
  McpServerStatus,
  McpServerConfig,
  PermissionMode,
  PermissionDecision,
  ToolPermissionContext,
  SessionMetadata,
  SessionData,
  Scope,
  UserPreferenceSettings,
  UserPreferenceSettingsView,
  UserPreferenceKey,
  UserPreferenceSource,
  ViewMode,
  PluginReloadResult,
  ConfiguredModel,
  BtwHistoryTurn,
  BtwAskOptions,
  SlashCommandInfo,
  SubagentConfiguration,
  SkillMetadata,
  ContextBreakdown,
  ContextCategory,
  ContextUsage,
  TranscriptOutlineEntry,
  FileHunk,
  EditToolParameters,
  WriteToolParameters,
  ToolBlockUpdateCallbackParams,
} from "../core/types/index.js";
export type { HostSurface } from "../stdio/hostSlashCommands.js";
export type { SessionUsage } from "../core/agent.js";
