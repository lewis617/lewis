/**
 * Configuration Management Types
 *
 * Types for centralized configuration loading and validation services.
 * These support the refactored configuration architecture that separates
 * configuration management from hook execution.
 */

import type { HookEvent, HookEventConfig } from "./hooks.js";
import type { PermissionMode } from "./permissions.js";
import type { ModelConfig } from "./config.js";
import type { MarketplaceSource } from "./marketplace.js";

export type Scope = "user" | "project" | "local";

export interface MarketplaceConfig {
  source: MarketplaceSource;
}

/**
 * 沙箱的网络白名单（对齐 Claude Code 的 `sandbox.network`）。
 *
 * 沙箱内的命令默认不能出网：允许域名走宿主上的 HTTP/SOCKS5 代理裁决，
 * 清空代理环境变量直连也出不去（Linux 靠独立网络命名空间、macOS 靠
 * Seatbelt 只放通代理端口）。
 */
export interface SandboxNetworkConfiguration {
  /** 允许访问的域名（后缀匹配，如 `api.github.com`）。空 = 全部拒绝。 */
  allowedDomains?: string[];
  /** 显式拒绝的域名，优先级高于允许列表。 */
  deniedDomains?: string[];
  /** macOS 专用：允许连的 Unix socket 路径。Linux 上无法按路径过滤而被忽略。 */
  allowUnixSockets?: string[];
  /** 允许所有 Unix socket（两端都生效，等于关掉这层限制）。 */
  allowAllUnixSockets?: boolean;
  /** 允许绑定/连接本地端口（本地服务器的场景）。 */
  allowLocalBinding?: boolean;
}

/**
 * 沙箱的文件系统规则（对齐 Claude Code 的 `sandbox.filesystem`）。
 *
 * 写是「默认全拒、只放 allowWrite」，读是「默认全放、按 denyRead 收窄」，
 * `allowRead` 在 `denyRead` 区域内重新开口。路径支持 `~`，相对路径按 settings
 * 文件所在目录解析。
 */
export interface SandboxFilesystemConfiguration {
  /** 额外允许写的工作区外路径（工作区与临时目录始终可写，不必列出）。 */
  allowWrite?: string[];
  /** 在可写范围内再拒绝的路径。 */
  denyWrite?: string[];
  /** 拒绝读取的路径（如 `~/.ssh`）。 */
  denyRead?: string[];
  /** 在 `denyRead` 区域内重新允许读取的路径。 */
  allowRead?: string[];
}

/**
 * Bash 命令的 OS 级沙箱配置（`settings.json` 顶层 `sandbox` 段）。
 *
 * 字段命名与 Claude Code 对齐，便于用户迁移既有配置；未配置时行为与没有沙箱
 * 完全一致（总开关默认关）。仅 macOS 与 Linux（含 WSL2）生效，Windows 上
 * 判定为不支持——与 Claude Code 保持一致。
 */
export interface SandboxConfiguration {
  /** 总开关。缺省 false：不沙箱、零行为差异。 */
  enabled?: boolean;
  /**
   * 沙箱不可用（平台不支持、依赖缺失）时是否让命令直接失败。
   * 缺省 false：降级为不沙箱执行并给出警告。
   */
  failIfUnavailable?: boolean;
  /**
   * 沙箱内的 Bash 是否跳过用户确认。缺省 false：沙箱只加边界，不改变弹窗行为。
   * 打开后仍尊重显式的拒绝规则（整条命令与每个子命令）。
   */
  autoAllowBashIfSandboxed?: boolean;
  /**
   * 是否允许模型通过 `dangerouslyDisableSandbox` 请求不沙箱执行。
   * 缺省 true；设为 false 时该参数被完全忽略，命令必须沙箱执行。
   */
  allowUnsandboxedCommands?: boolean;
  /** 不做沙箱的命令模式（如 `npm run test:*`），按 `&&` 拆开的子命令逐个匹配。 */
  excludedCommands?: string[];
  network?: SandboxNetworkConfiguration;
  filesystem?: SandboxFilesystemConfiguration;
  /** 按命令模式忽略的违规（不写进工具结果）。 */
  ignoreViolations?: Record<string, string[]>;
}

/**
 * 视图档位（settings.json 顶层 `viewMode`）：`focus` 是聚焦视图，`verbose` 是
 * 完整转录，只有这两档。读入时只认这两个值，其余一律当作「没设置」，而**没设置
 * 就是聚焦视图**（见 utils/userSettings.ts 的 `asViewMode` 与 constants/viewMode.ts
 * 的 `isFocusViewMode`：判定按「是不是显式 `verbose`」，不是 `=== "focus"`）。
 */
export type ViewMode = "focus" | "verbose";

/**
 * 终端系统通知的通道（settings.json 顶层 \`preferredNotifChannel\`）。
 *
 * 键名与五个取值都照 Claude Code 的同名设置，便于用户迁移、也少发明概念：
 * \`auto\`（缺省）按环境认终端；\`iterm2\` 只写 OSC 9；\`iterm2_with_bell\` 是
 * OSC 9 之后再响一次铃；\`terminal_bell\` 只响铃；\`notifications_disabled\` 什么
 * 都不发。未设置或无法识别的值都按 \`auto\` 生效（判定的唯一入口是
 * constants/notifChannel.ts 的 \`asPreferredNotifChannel\`）。
 */
export type PreferredNotifChannel =
  | "auto"
  | "iterm2"
  | "iterm2_with_bell"
  | "terminal_bell"
  | "notifications_disabled";

/**
 * Root configuration structure for all Lewis Agent settings including hooks and environment variables
 */
export interface LewisConfiguration {
  hooks?: Partial<Record<HookEvent, HookEventConfig[]>>;
  env?: Record<string, string>; // Environment variables key-value pairs
  /** New field for persistent permissions */
  permissions?: {
    allow?: string[];
    deny?: string[];
    /**
     * Rules that must reach the user even when something else would auto-allow
     * the call (an `allow` rule, the permission mode, or a tool's own
     * session-scoped shortcut). Evaluated after `deny` and before `allow`,
     * aligned with Claude Code's settings schema.
     */
    ask?: string[];
    /**
     * Default permission mode for restricted tools. Settings key aligns with
     * Claude Code's `permissions.defaultMode`; the runtime permission context
     * and CLI `--permission-mode` keep the "permission mode" naming.
     */
    defaultMode?: PermissionMode;
    /**
     * List of directories that are considered part of the Safe Zone.
     * File operations within these directories can be auto-accepted.
     */
    additionalDirectories?: string[];
  };
  /** 插件启用记录（true 装载、false 不装载），按 user → project → local 三层合并。 */
  enabledPlugins?: Record<string, boolean>;
  /** Preferred language for agent communication */
  language?: string;
  /** Whether auto-memory is enabled */
  autoMemoryEnabled?: boolean;
  /** Frequency of auto-memory extraction turns */
  autoMemoryFrequency?: number;
  /** Persisted model selection (written by the model picker's `setModel`) */
  model?: string;
  /**
   * Model used for lightweight tasks (subagent summaries, WebFetch content
   * processing). Takes precedence over the
   * `LEWIS_FAST_MODEL` env variable, like `model` does over `LEWIS_MODEL`.
   */
  fastModel?: string;
  /** Model-specific configuration overrides */
  models?: Record<string, Partial<ModelConfig>>;
  /** Scoped marketplace declarations */
  marketplaces?: Record<string, MarketplaceConfig>;
  /**
   * Command whose stdout is a JSON object of OTLP export headers, re-run on a
   * refresh interval so a rotating credential never has to be written into
   * config or shipped in a build (aligned with Claude Code's `otelHeadersHelper`
   * — same name, same top-level position).
   *
   * A top-level key rather than an `env` entry for the same reason Claude Code
   * keeps it out of `env`: this one names a command that runs on this machine,
   * so it must not travel with the ordinary telemetry variables. Only the user
   * layer (`~/.lewis/settings.json`) may set it — a checked-out repo must not be
   * able to name a command that runs here (see `loadMergedLewisConfig`).
   */
  otelHeadersHelper?: string;
  /**
   * Command whose stdout is an API key / bearer token, re-run on a TTL so a
   * rotating credential never has to be written into config or shipped in a
   * build (aligned with Claude Code's `apiKeyHelper` — same name, same
   * top-level position). The token is sent as `Authorization: Bearer <token>`
   * (and `x-api-key` for the Messages protocol), refreshed in the background
   * when the TTL expires, and re-fetched once on a 401.
   *
   * Like `otelHeadersHelper`, this names a command that runs on this machine,
   * so only the user layer (`~/.lewis/settings.json`) may set it — a
   * checked-out repository must not be able to point it at something.
   */
  apiKeyHelper?: string;
  /** Worktree configuration */
  worktree?: {
    /** Base ref for new worktrees: "fresh" (origin/<default-branch>, default) | "head" (local HEAD) */
    baseRef?: "fresh" | "head";
  };
  /**
   * Whether the REPL tool is enabled — the carrier of the on-demand tool pool.
   * Unset follows the code default constant (REPL_DEFAULT_ENABLED). `false`
   * declares every pooled tool flat again, so turning it off loses no capability.
   */
  enableRepl?: boolean;
  /**
   * Whether the seven core tools (`Read` / `Glob` / `Grep` / `Bash` /
   * `PowerShell` / `Write` / `Edit`) are pooled into the REPL as well, instead of
   * being declared directly. Unset follows the code default constant
   * (REPL_CORE_TOOLS_DEFAULT_ENABLED = on), and it has no effect while
   * `enableRepl` is off — the master switch decides whether a pool exists at all.
   */
  enableReplCoreTools?: boolean;
  /**
   * Default transcript view mode on startup — `"focus"` folds the process
   * between assistant text blocks into one line each, `"verbose"` shows the
   * full transcript, and unset follows `"focus"` (the default).
   *
   * This is the **persistent default**; the `/focus` command writes a
   * session-scoped overlay that is not persisted (same two layers as Claude
   * Code, whose settings key reads "Default transcript view mode on
   * startup"). Both `"focus"` and `"verbose"` are recognized; any other value
   * reads as unset, i.e. `"focus"` (see `asViewMode` in utils/userSettings.ts
   * and `isFocusViewMode` in constants/viewMode.ts).
   */
  viewMode?: ViewMode;
  /**
   * 终端系统通知的通道（CLI 的终端体验开关，命名照 Claude Code 的同名设置）。
   * 缺省 \`auto\`：按环境认终端 —— iTerm2 / WezTerm 走 OSC 9，Windows Terminal /
   * Konsole / VTE 走 OSC 777，其余回退 BEL。只在交互 TUI 生效（\`-p\` 与
   * \`--daemon\` 一律不发），且只读用户级 \`~/.lewis/settings.json\`（与
   * \`prefersReducedMotion\` 同一层，不吃项目级覆盖）。
   */
  preferredNotifChannel?: PreferredNotifChannel;
  /**
   * 终端标签页 / 窗口标题是否跟随 `/rename` 设置的会话标题（默认 `true`，
   * 键名照 Claude Code 的同名设置）。设为 `false` 时忽略会话的自定义标题，只用
   * 首条用户消息（会话主题）或产品名。只在交互 TUI 生效（`-p` / `--daemon`
   * 不写标题），且只读用户级 `~/.lewis/settings.json`（与 `prefersReducedMotion`
   * 同一层）。
   */
  terminalTitleFromRename?: boolean;
  /**
   * Retired spelling of `enableRepl`, still accepted in local settings files so
   * a settings file written before the rename keeps working.
   */
  enableExec?: boolean;
  /**
   * Whether to send the lean (condensed) prompt set: the static system prompt
   * collapses to the base prompt plus the harness notes, and every built-in
   * tool that declares `leanPrompt` sends that text instead of its full
   * description. Text only — the tool set, parameter schemas, permission
   * decisions and every runtime behaviour stay identical.
   * Unset follows the code default constant (LEAN_PROMPT_DEFAULT_ENABLED).
   */
  leanPrompt?: boolean;
  /**
   * Built-in tool names that must stay declared flat instead of being loaded on
   * demand (the "do not defer" override, aligned with Claude Code's
   * `non_deferrable_builtins`). Unioned with the structural floor
   * (`STRUCTURAL_NON_DEFERRABLE`) before the deferral judgment runs.
   *
   * Exists so a tool that turns out to be needed every turn can be pulled back out
   * of the pool by configuration, without a release.
   */
  nonDeferrableBuiltins?: string[];
  /**
   * Session transcript retention in days (aligned with Claude Code's
   * cleanupPeriodDays). Session jsonl files in ~/.lewis/projects older than
   * this many days are cleaned up in the background at startup.
   * Default: 30. 0 disables cleanup entirely.
   */
  cleanupPeriodDays?: number;
  /**
   * OS 级 Bash 沙箱（文件系统 + 网络）。未配置时与没有沙箱完全一致。
   *
   * 判定可用性只取决于平台与本地依赖（macOS `sandbox-exec` / Linux
   * `bwrap`+`socat`+`rg`），Windows 恒为不支持。
   */
  sandbox?: SandboxConfiguration;
}

/**
 * Legacy alias for backward compatibility - will be deprecated
 */
export interface HookConfiguration extends LewisConfiguration {
  hooks: Partial<Record<HookEvent, HookEventConfig[]>>;
}

/**
 * Partial hook configuration for loading/merging scenarios
 */
export type PartialHookConfiguration = Partial<
  Record<HookEvent, HookEventConfig[]>
>;

/**
 * Direct hook configuration record (for test convenience)
 */
export type HookConfigurationRecord = Record<HookEvent, HookEventConfig[]>;

/**
 * Result of configuration loading operations with detailed status information
 */
export interface ConfigurationLoadResult {
  /** The loaded configuration, or null if loading failed */
  configuration: LewisConfiguration | null;
  /** Whether the loading operation was successful */
  success: boolean;
  /** Error message if loading failed */
  error?: string;
  /** Path of the successfully loaded file */
  sourcePath?: string;
  /** Non-critical warnings during loading */
  warnings: string[];
}

/**
 * Result of configuration validation operations
 */
export interface ValidationResult {
  /** Whether the configuration is valid */
  isValid: boolean;
  /** Critical errors that prevent configuration use */
  errors: string[];
  /** Non-critical warnings about the configuration */
  warnings: string[];
}

/**
 * Configuration file paths organized by category
 */
export interface ConfigurationPaths {
  /** User-specific configuration file paths in priority order */
  userPaths: string[];
  /** Project-specific configuration file paths in priority order */
  projectPaths: string[];
  /** Builtin configuration file paths */
  builtinPaths: string[];
  /** All configuration paths combined */
  allPaths: string[];
  /** Only the paths that actually exist on the filesystem */
  existingPaths: string[];
}

/**
 * Options for configuring the ConfigurationService
 */
export interface ConfigurationServiceOptions {
  /** Working directory for resolving project configurations */
  workdir: string;
  /** Optional logger for configuration operations */
  logger?: Logger;
  /** Whether to enable validation during loading (default: true) */
  enableValidation?: boolean;
}

/**
 * Minimal logger interface for configuration services
 */
interface Logger {
  error: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  debug: (...args: unknown[]) => void;
}

/**
 * 用户偏好设置（设置页读写子集）。
 */
export interface UserPreferenceSettings {
  /** AI 回复语言（settings.json 顶层 \`language\`，如 zh-CN / en-US）。 */
  language?: string;
  /** 上下文长度，单位 K（如 200 = 200K）。 */
  contextLength?: number;
  /** 是否开启自动记忆提取。 */
  autoMemoryEnabled?: boolean;
  /** 自动记忆提取的轮次频率（1–100）。 */
  autoMemoryFrequency?: number;
  /** 是否把核心工具收进 REPL（settings.json 顶层 \`enableReplCoreTools\`）。 */
  enableReplCoreTools?: boolean;
  /** 默认视图（settings.json 顶层 \`viewMode\`）。 */
  viewMode?: ViewMode;
  /** 减少动效（settings.json 顶层 \`prefersReducedMotion\`）。 */
  prefersReducedMotion?: boolean;
  /** 终端通知通道（settings.json 顶层 \`preferredNotifChannel\`）。 */
  preferredNotifChannel?: PreferredNotifChannel;
  /** 终端标题是否跟随 /rename 的会话标题（settings.json 顶层 terminalTitleFromRename，默认 true）。 */
  terminalTitleFromRename?: boolean;
}

/** 用户偏好键（设置页控件）。 */
export type UserPreferenceKey = keyof UserPreferenceSettings;

/** 生效值的来源层。 */
export type UserPreferenceSource = "remote" | "user" | "env" | "default";

/** \`getUserSettings\` / \`updateUserSettings\` 的回包。 */
export interface UserPreferenceSettingsView extends UserPreferenceSettings {
  /** 每个键恒有来源（缺省即 default）。 */
  preferenceSources?: Partial<
    Record<UserPreferenceKey, UserPreferenceSource>
  >;
}

/**
 * 组织下发配置的最小结构（S0 不接企业远端下发通道，仅保留归因参数类型）。
 */
export interface RemoteManagedSettings {
  language?: string;
  autoMemoryEnabled?: boolean;
  autoMemoryFrequency?: number;
  enableReplCoreTools?: boolean;
  viewMode?: ViewMode;
  env?: Record<string, string>;
}
