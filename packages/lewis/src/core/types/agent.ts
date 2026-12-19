import type { ClientOptions } from "openai";
import type { QueuedMessage } from "../managers/messageQueue.js";
import type {
  Message,
  Logger,
  PermissionMode,
  PermissionCallback,
  ILspManager,
  PluginConfig,
  BackgroundTask,
  McpServerConfig,
  ConfiguredModel,
  SkillSource,
} from "./index.js";
import type { MessageManagerCallbacks } from "../managers/messageManager.js";
import type { BackgroundTaskManagerCallbacks } from "../managers/backgroundTaskManager.js";
import type { McpManagerCallbacks } from "../managers/mcpManager.js";
import type { PartialHookConfiguration } from "./configuration.js";
import type { TelemetryConfig } from "./telemetry.js";
import type { HostEntrypoint } from "../constants/telemetry.js";
import type { ToolPlugin } from "../tools/types.js";

/**
 * Configuration options for Agent instances
 *
 * IMPORTANT: This interface is used by both Agent constructor and Agent.create()
 * Any changes to this interface must be compatible with both methods.
 */
export interface AgentOptions {
  // Optional configuration with environment fallbacks
  apiKey?: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
  /** Per-subagent-type headers, merged into defaultHeaders for matching subagents */
  subagentHeaders?: Record<string, Record<string, string>>;
  fetchOptions?: ClientOptions["fetchOptions"];
  fetch?: ClientOptions["fetch"];
  model?: string;
  fastModel?: string;
  /** Vision-capable model used by the builtin vision subagent (resolved from LEWIS_VISION_MODEL env var). */
  visionModel?: string;
  /**
   * The model's context window in tokens — the total budget shared by input
   * and output of a single request, not an input-only ceiling. It is the base
   * the auto-compaction threshold derives from (window − summary output
   * reservation − safety buffer) and the denominator of the usage percentage
   * shown in the UI. Nothing validates requests against it directly.
   */
  contextWindow?: number;
  maxTokens?: number;
  /**
   * Preferred language for agent communication, injected verbatim into the
   * system prompt (`# Language\nAlways respond in <value>`). When unset, the
   * resolve chain falls back to `DEFAULT_LANGUAGE` (`zh-CN`).
   */
  language?: string;
  /**
   * Per-session override for auto-memory extraction (程序化会话级覆盖).
   * Takes precedence over settings.json merged config and
   * LEWIS_DISABLE_AUTO_MEMORY env; undefined defers to them. 用户级
   * `~/.lewis/settings.json` 的开关经由实时重载在下一轮生效。
   */
  autoMemoryEnabled?: boolean;
  /**
   * Per-session override for auto-memory extraction frequency (turns). 同
   * `autoMemoryEnabled`：用户级设置的值不经这一层。
   */
  autoMemoryFrequency?: number;

  // Existing options (preserved)
  callbacks?: AgentCallbacks;
  restoreSessionId?: string;
  continueLastSession?: boolean;
  logger?: Logger;
  /**Add optional initial messages parameter for testing convenience */
  messages?: Message[];
  /**Working directory - if not specified, use process.cwd() */
  workdir?: string;
  /**Optional custom system prompt - if provided, replaces default system prompt */
  systemPrompt?: string;
  /**Permission mode - defaults to "default" */
  permissionMode?: PermissionMode;
  /**Custom permission callback */
  canUseTool?: PermissionCallback;
  /**Whether to use streaming mode for AI responses - defaults to true */
  stream?: boolean;
  /**Optional custom LSP manager - if not provided, a standalone one will be created */
  lspManager?: ILspManager;
  /**Optional local plugins to load */
  plugins?: PluginConfig[];
  /**
   * Optional list of tool names to enable.
   * - undefined: Enable all built-in tools and plugins (default).
   * - []: Disable all tools.
   * - string[]: Enable only the tools with the specified names.
   */
  tools?: string[];
  /**
   * 主 agent 最多发起的模型请求次数（`-p --max-turns`）。到限时回合循环自己停下，
   * `Agent.turnLimitReached` 变成 true，print 层把这次运行报成 `error_max_turns`。
   * 只管主 agent 的循环：子代理各自的上限来自它的定义，父值不透传。
   * undefined = 不限制（默认）。
   */
  maxTurns?: number;
  /**
   * 是否把会话写进转录（`-p --no-session-persistence` 取反）。false 时主转录、
   * 子代理转录、会话元信息一个字节都不落盘，统计仍来自内存。默认 true。
   */
  persistSession?: boolean;
  /**Optional worktree name */
  worktreeName?: string;
  /**Whether this is a newly created worktree */
  isNewWorktree?: boolean;
  /**Whether to watch for skill changes - defaults to true */
  watchSkills?: boolean;
  /**
   * Which skill sources this session loads: `user` (`~/.lewis/skills`,
   * `~/.claude/skills`, `~/.agents/skills`) and `project` (`<workdir>` plus
   * every `additionalDirectories` entry). Builtin skills always load and plugin
   * skills follow `--plugin-dir`, so neither is part of this switch.
   * - undefined: both sources on (default).
   * - []: both off.
   */
  skillsSources?: SkillSource[];
  /**
   * 本次会话只保留这些技能（`--skills`，评测用的白名单）：清单、报错体与
   * `Skill` 调用都只认名单里的名字，插件技能写带前缀的 `plugin:name`。
   * - undefined：不限定（默认）。
   * - []：一个都不留。
   *
   * 与 `skillsSources` 正交：先按来源发现，再按名单过滤，**名单压过来源**。
   */
  skillsAllowlist?: string[];
  /**
   * Optional list of tool names to always allow.
   * These rules follow the standard permission rule syntax: `ToolName` or `ToolName(pattern)`.
   */
  allowedTools?: string[];
  /**
   * Optional list of tool names to always disallow.
   * These rules follow the standard permission rule syntax: `ToolName` or `ToolName(pattern)`.
   */
  disallowedTools?: string[];
  /**
   * Optional MCP server configs to connect at startup.
   * Overrides .mcp.json for specified server names.
   */
  mcpServers?: Record<string, McpServerConfig>;
  /** Custom tools provided by the SDK user, registered alongside built-in tools */
  customTools?: ToolPlugin[];
  /**
   * Optional hook configuration to inject at creation time.
   * File-based hooks (from config.json/.lewisrc.json) merge on top of these.
   */
  hooks?: PartialHookConfiguration;
  /**
   * Telemetry overrides for this agent. Mainly the in-process door for dynamic
   * OTLP headers: a host that holds a rotating credential (a per-device token it
   * refreshes itself) passes a `headersProvider`, which no JSON config could
   * carry. The environment (`settings.json`'s `env` block or the OS environment)
   * wins per key over these.
   */
  telemetry?: Partial<TelemetryConfig>;
  /**
   * Which host entrypoint this session belongs to → the `app.entrypoint`
   * attribute.
   *
   * Declared by whoever creates the session. Left unset, records simply carry
   * no entrypoint: we never guess one from the process, because a long-lived
   * daemon hosts sessions created over stdio by other clients as well.
   */
  entrypoint?: HostEntrypoint;
  /**
   * Which surfaces this session actually draws mod trees on. Feeds `$.session.surfaces()`
   * and `$.ui.open()`'s `isPlaced`.
   *
   * Declared, not derived, because the same entrypoint can both draw and not
   * draw: the interactive CLI draws (`["terminal"]`), `lewis -p` does not — both
   * report `entrypoint: "cli"`. Left unset, it is `[]`.
   */
  renderSurfaces?: readonly import("./mods.js").ModRenderSurface[];
  [key: string]: unknown;
}

export interface AgentCallbacks
  extends MessageManagerCallbacks,
    BackgroundTaskManagerCallbacks,
    McpManagerCallbacks {
  onBackgroundTasksChange?: (tasks: BackgroundTask[]) => void;
  onTasksChange?: (tasks: import("./tasks.js").Task[]) => void;
  onPermissionModeChange?: (mode: PermissionMode) => void;
  onModelChange?: (model: string) => void;
  onConfiguredModelsChange?: (models: ConfiguredModel[]) => void;
  onLoadingChange?: (loading: boolean) => void;
  onCommandRunningChange?: (running: boolean) => void;
  /**
   * A plugin mod's panel produced a new snapshot. Full tree, not a delta; `revision` is
   * monotonic and consumers drop anything older than what they already show.
   */
  onModPanelUpdate?: (
    payload: import("./mods.js").ModPanelUpdatePayload,
  ) => void;
  /**
   * A plugin mod set / cleared its line under the composer (`$.ui.status`;). `text: null`
   * clears it. Hosts without such a line leave it unwired.
   */
  onModStatus?: (payload: import("./mods.js").ModStatusPayload) => void;
  /** A plugin mod asked for a transient notice (`$.ui.toast`). */
  onModToast?: (payload: import("./mods.js").ModToastPayload) => void;
  /**
   * A plugin mod wants to repaint one `Raster` without re-running `ui.render`
   * (`$.ui.blit`).
   *
   * Only a session with a surface drawing ever gets here — ModManager answers
   * `{ deny }` itself when nothing is drawing, before the callback is reached,
   * so `lewis -p` leaves it unwired. Reply with `Agent.resolveModBlit(blitId,
   * result)`; `{}` means the frame landed, `{ deny }` is a normal answer.
   */
  onModBlit?: (payload: import("./mods.js").ModRasterBlitRequest) => void;
  onQueuedMessagesChange?: (messages: QueuedMessage[]) => void;
  /** Streaming content from the compaction fork, as a delta of newly produced
   * text (consumers append it, including reasoning deltas). */
  onCompactionContentUpdate?: (content: string) => void;
}
