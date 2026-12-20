import type { ToolContext, ToolPlugin, ToolResult } from "../tools/types.js";
import { reportToolResult } from "../telemetry/toolResults.js";
import type { ToolErrorType } from "../telemetry/toolResults.js";
import type { StandardAttributeContext } from "../telemetry/attributes.js";
import { validateToolInput } from "../tools/inputValidation.js";
import { bashTool } from "../tools/bashTool.js";
import { powershellTool } from "../tools/powershellTool/powershellTool.js";
import { taskStopTool } from "../tools/taskStopTool.js";
import { editTool } from "../tools/editTool.js";
import { writeTool } from "../tools/writeTool.js";
import { exitPlanModeTool } from "../tools/exitPlanMode.js";
import { enterPlanModeTool } from "../tools/enterPlanMode.js";
import { askUserQuestionTool } from "../tools/askUserQuestion.js";
import { cronCreateTool } from "../tools/cronCreateTool.js";
import { cronDeleteTool } from "../tools/cronDeleteTool.js";
import { cronListTool } from "../tools/cronListTool.js";
import { webFetchTool } from "../tools/webFetchTool.js";
import { sendUserFileTool } from "../tools/sendUserFileTool.js";
import { replTool } from "../tools/replTool.js";
import { reportFindingsTool } from "../tools/reportFindingsTool.js";
import { pollTool } from "../tools/pollTool.js";
import { isTaskToolsEnabled } from "../services/taskToolsAvailability.js";
import {
  collectShellToolGateInput,
  isPowerShellToolEnabled,
} from "../utils/shell/shellToolGate.js";
import {
  getNonDeferrableBuiltins,
  isReplEnabled,
  isReplCoreToolsEnabled,
} from "../services/replAvailability.js";
import { isLeanPromptEnabled } from "../services/leanPrompt.js";
import { buildReplPool, toolExpression } from "../repl/catalog.js";
import type { ReplPoolCandidate, ReplPoolEntry } from "../repl/catalog.js";
import {
  EDIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  LSP_TOOL_NAME,
  READ_TOOL_NAME,
  REPL_TOOL_NAME,
  SEND_USER_FILE_TOOL_NAME,
  WRITE_TOOL_NAME,
  isShellToolName,
} from "../constants/tools.js";
// New tools
import { globTool } from "../tools/globTool.js";
import { grepTool } from "../tools/grepTool.js";
import { readTool } from "../tools/readTool.js";
import { lspTool } from "../tools/lspTool.js";
import { agentTool } from "../tools/agentTool.js";
import { skillTool } from "../tools/skillTool.js";
import {
  taskCreateTool,
  taskGetTool,
  taskUpdateTool,
  taskListTool,
} from "../tools/taskManagementTools.js";
import { enterWorktreeTool } from "../tools/enterWorktreeTool.js";
import { exitWorktreeTool } from "../tools/exitWorktreeTool.js";
import { workflowTool } from "../tools/workflowTool.js";
import { McpManager } from "./mcpManager.js";
import { PermissionManager } from "./permissionManager.js";
import { ChatCompletionFunctionTool } from "openai/resources.js";
import type {
  PermissionMode,
  PermissionCallback,
  ILspManager,
} from "../types/index.js";
import type { SubagentManager } from "./subagentManager.js";
import type { SkillManager } from "./skillManager.js";
import { HookBlockedToolError } from "../types/hooks.js";

import { ReversionManager } from "./reversionManager.js";
import * as aiService from "../services/aiService.js";

import { Container } from "../utils/container.js";
import { appendMemoryCapNotice } from "../utils/memoryCapNotices.js";

import { logger } from "../utils/globalLogger.js";
import {
  SEARCH_TOOL_NAMES,
  hasDedicatedSearchTools,
} from "../utils/searchToolsRegistration.js";

/** `Grep` / `Glob` while folded into Bash's shadows (see `foldedSearchTools`). */
const FOLDED_SEARCH: ReadonlySet<string> = new Set(SEARCH_TOOL_NAMES);
/** The unfolded state: nothing is pool-only by the fold. */
const NO_FOLDED_SEARCH: ReadonlySet<string> = new Set();

import type { SubagentConfiguration } from "../utils/subagentParser.js";
import type { SkillMetadata } from "../types/skills.js";
import {
  recordLinesChanged,
  recordToolActivity,
} from "../telemetry/metrics.js";
import type { RecordContext } from "../telemetry/metrics.js";
import { entrypointOf } from "../telemetry/attributes.js";
import { detectShellActivity } from "../telemetry/toolActivity.js";
import { trackCliOperation } from "../telemetry/activity.js";

export interface ToolManagerOptions {
  container: Container;
  /** Optional list of tool names to enable */
  tools?: string[];
  /**
   * Optional list of tool names to disable. Applied after `tools`: an empty
   * `tools` list means "everything", so a blacklist alone yields "all tools
   * except these".
   */
  disallowedTools?: string[];
  /** Custom tools to register alongside built-in tools */
  customTools?: ToolPlugin[];
}

/**
 * The session a tool call belongs to, for the standard attributes of the
 * records it produces. The tool context is the one place every call passes
 * through, so both the flat and the nested (REPL sandbox) path have it; the
 * entrypoint comes from the container instead — it is a property of the session,
 * not of the call, and the context is rebuilt per call.
 *
 * The directory likewise comes from the container's `SessionWorkdir`, not from
 * `context.workdir`: the context carries the directory the tools run in, which
 * follows the shell after a `cd`, while the repository a record is filed under
 * must stay the one the session was opened in.
 */
function recordContextOf(
  context: {
    sessionId?: string;
    workdir?: string;
  },
  container: Container,
): RecordContext {
  return {
    sessionId: context.sessionId,
    workdir: container.get<string>("SessionWorkdir") ?? context.workdir,
    entrypoint: entrypointOf(container),
  };
}

/**
 * Feed an edit tool's line delta into the `lewis.lines.changed` counter.
 *
 * Editing tools report `linesAdded` / `linesRemoved` in `result.data`; every
 * other tool carries neither and contributes nothing. A failed call changed no
 * file, so nothing is recorded.
 */
function recordLinesChangedFromResult(
  result: ToolResult,
  context: { sessionId?: string; workdir?: string },
  container: Container,
): void {
  if (!result.success) return;
  const data = result.data as
    | { linesAdded?: unknown; linesRemoved?: unknown }
    | undefined;
  const added = numberOrUndefined(data?.linesAdded);
  const removed = numberOrUndefined(data?.linesRemoved);
  // Neither counter present == not an editing tool.
  if (added === undefined && removed === undefined) return;
  recordLinesChanged({ added, removed }, recordContextOf(context, container));
}

/** A line count, or `undefined` when the field is absent / not a number. */
function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/**
 * Count the commit / PR-MR a shell call created (see `detectShellActivity`).
 * Recognition is of the command the tool was asked to run, so a call that exited
 * non-zero created nothing and records nothing. The gate reads `data.exitCode`,
 * not `success`: since a non-zero exit stopped making the call a failure, `success` no longer tells created
 * from not-created.
 *
 * "A shell call", not "a Bash call": `git commit` typed into a PowerShell
 * session creates the same commit, and the command line reads the same to
 * `detectShellActivity` whichever shell ran it (both invoke git/gh/glab as
 * external binaries). Gating on the name `Bash` is how those commits used to be
 * dropped, so the gate is the shell-tool set, read from `constants/tools.ts`
 * where a future shell tool is added.
 */
function recordShellActivity(
  name: string,
  args: Record<string, unknown>,
  result: ToolResult,
  context: { sessionId?: string; workdir?: string },
  container: Container,
): void {
  if (!isShellToolName(name)) return;
  // 两道闸门缺一不可：命令没跑起来（找不到 shell、spawn 失败、被权限拒）只有
  // `success: false` 与 `error`、没有 `data`；而命令跑起来了但退出码非零，是
  // `success: true` 加 `data.exitCode` ——它同样什么都没创建。没有 `exitCode` 的档（后台化、被停下前就返回）
  // 照旧计入。
  if (!result.success) return;
  const exitCode = (result.data as { exitCode?: unknown } | undefined)
    ?.exitCode;
  if (typeof exitCode === "number" && exitCode !== 0) return;
  const command = typeof args.command === "string" ? args.command : "";
  if (!command) return;
  recordToolActivity(
    detectShellActivity(command),
    recordContextOf(context, container),
  );
}

/**
 * Tool results whose tool could not run at all (it threw, or it does not exist).
 *
 * Only the `error_type` of the single `tool_result` record depends on it — the
 * catch-all bucket instead of "the model wrote bad arguments".
 */
const crashReported = new WeakSet<object>();

/** The tools that read or write the filesystem — `tool_fs_error` covers them. */
const FILE_TOOL_NAMES = new Set<string>([
  READ_TOOL_NAME,
  WRITE_TOOL_NAME,
  EDIT_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  LSP_TOOL_NAME,
]);

/**
 * Arguments that say what a call was about on their own. Everything else in
 * `tool_input` is either one of these or a detail inside them.
 */
const KEY_ARGUMENTS = [
  "command",
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "prompt",
  "description",
];

/**
 * Which machinery failed, keyed by the result it produced — `error_type`.
 *
 * A `ToolResult` is a body plus a flag, so "the user said no" and "the schema
 * rejected the arguments" look identical from the outside. The classification
 * has to travel beside the result — the same shape as `crashReported`, and for
 * the same reason: only the call site knows, and the record is filed further
 * out.
 */
const failureTypes = new WeakMap<object, ToolErrorType>();

/** Mark a result with the machinery that failed, then hand it back. */
function asFailure(result: ToolResult, errorType: ToolErrorType): ToolResult {
  failureTypes.set(result, errorType);
  return result;
}

/**
 * The technical classification of a failed call.
 *
 * A mark from the call site wins: a hook block on `Bash` is not a shell error,
 * and only the call site can tell those apart. Otherwise the tool's own domain
 * decides, and a call that threw where no domain claims it is `tool_other_error`
 * rather than an ordinary refusal.
 *
 * A refusal is never its own type here: whether a rule, the mode, a hook or the
 * user said no is `decision_source` / `decision_type` on the record, which is
 * where a dashboard counting refusals groups. Claude Code draws the same line.
 */
function toolErrorTypeOf(
  name: string,
  result: ToolResult,
  isMcp: boolean,
): ToolErrorType {
  const marked = failureTypes.get(result);
  if (marked) return marked;
  if (isMcp) return "tool_mcp_call_error";
  if (isShellToolName(name)) return "tool_shell_error";
  if (FILE_TOOL_NAMES.has(name)) return "tool_fs_error";
  return crashReported.has(result) ? "tool_other_error" : "tool_expected_error";
}

/**
 * The few arguments worth reading without opening `tool_input`: what a call was
 * about is a command, a path or a query, and the rest of the input is inside
 * them. Same idea as Claude Code's `tool_parameters`.
 */
function toolParametersOf(
  args: Record<string, unknown>,
): Record<string, string> | undefined {
  const picked: Record<string, string> = {};
  for (const key of KEY_ARGUMENTS) {
    const value = args[key];
    if (typeof value === "string") picked[key] = value;
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

/**
 * The MCP server behind an `mcp__<server>__<tool>` name, for `mcp_server_scope`.
 *
 * Read off the name rather than looked up in the MCP registry: a server that
 * went away between the request and the call still owns the tool, and the
 * record has to say which one.
 */
function mcpServerScopeOf(name: string): string | undefined {
  if (!name.startsWith("mcp__")) return undefined;
  const rest = name.slice("mcp__".length);
  const separator = rest.indexOf("__");
  return separator > 0 ? rest.slice(0, separator) : rest;
}

/**
 * UTF-8 byte length of a call's payload. Size, never content: it answers "did
 * the model paste a whole file in here" without carrying the file.
 */
function byteSizeOf(value: unknown): number {
  try {
    const text =
      typeof value === "string" ? value : (JSON.stringify(value) ?? "");
    return Buffer.byteLength(text, "utf8");
  } catch {
    return 0;
  }
}

/**
 * Tool Manager
 *
 * Manages tool registration and execution with optional permission system integration.
 * Supports both built-in tools and MCP (Model Context Protocol) tools.
 */
class ToolManager {
  private toolsRegistry = new Map<string, ToolPlugin>();
  /**
   * The plugin objects lewis itself registered, by identity rather than by name:
   * a custom tool that shadows a built-in name must not inherit its validation
   * (`register()` replaces the registry entry, the object stays behind here).
   */
  private builtInTools = new WeakSet<ToolPlugin>();
  private tools?: string[];
  private disallowedTools?: string[];
  private customTools?: ToolPlugin[];
  private container: Container;
  /**
   * 外层 `tool_use` id → 这份脚本里已经发出去的调用数。
   *
   * 脚本里的每一次调用共用外层的 `tool_use_id`（replRuntime 原样往下传），
   * 单靠它分不清是第几跳 —— `inner_call_index` 补上这一维，两者合起来才唯一。
   * 只记脚本内的调用：模型直接调的那次 id 本身就唯一，恒为 0 只是噪声。
   */
  private innerCallCounts = new Map<string, number>();

  constructor(options: ToolManagerOptions) {
    this.container = options.container;
    this.tools = options.tools;
    this.disallowedTools = options.disallowedTools;
    this.customTools = options.customTools;
  }

  private get mcpManager(): McpManager {
    return this.container.get<McpManager>("McpManager")!;
  }

  /**
   * Register a new tool
   *
   * `options.builtIn` marks a tool whose `config.function.parameters` is lewis's
   * own contract, and whose calls are therefore checked against it (see
   * `validateToolInput`). Custom tools registered by SDK users are not checked:
   * their schema is theirs to enforce.
   */
  public register(tool: ToolPlugin, options?: { builtIn?: boolean }): void {
    this.toolsRegistry.set(tool.name, tool);
    if (options?.builtIn === true) {
      this.builtInTools.add(tool);
    }
  }

  /**
   * 这个名字是否已经被占了（内置、自定义、MCP 都算）。
   *
   * 注册与重名检查用：`list()` 会过滤掉被权限规则禁掉的工具，拿它判重
   * 会让一个「禁用了但还在表里」的名字被重复注册出来，模型那边看到两条同名的。
   */
  public hasTool(name: string): boolean {
    if (this.toolsRegistry.has(name)) return true;
    return this.mcpManager
      .getMcpToolPlugins()
      .some((tool) => tool.name === name);
  }

  /**
   * 把一个工具从注册表里摘掉（插件重载 / 会话结束）。
   *
   * 名字不在表里不算错。只动注册表：已经开始的那次调用拿着 plugin 引用照样跑
   * 完，不被打断。
   */
  public unregister(name: string): void {
    const tool = this.toolsRegistry.get(name);
    if (!tool) return;
    this.toolsRegistry.delete(name);
    this.builtInTools.delete(tool);
  }

  /**
   * Initialize built-in tools. Can be called with dependencies for tools that require them.
   *
   * This method can be called multiple times safely. When called without dependencies,
   * it registers basic tools (Bash, Read, Write, Glob, etc.). When called with
   * dependencies, it also registers tools that require managers (Agent, Skill).
   *
   * @param deps Optional dependencies for advanced tools
   * @param deps.subagentManager SubagentManager instance for Agent tool
   * @param deps.skillManager SkillManager instance for Skill tool
   *
   * @example
   * ```typescript
   * // Initialize basic tools only
   * toolManager.initializeBuiltInTools();
   *
   * // Initialize all tools including those requiring dependencies
   * toolManager.initializeBuiltInTools({
   *   subagentManager: mySubagentManager,
   *   skillManager: mySkillManager
   * });
   * ```
   */
  public initializeBuiltInTools(): void {
    // One read of the gate for the whole registry: the Bash tool is listed iff
    // its shell exists, the PowerShell tool iff the gate turns it on. Together
    // these cover the third answer — no Git Bash and PowerShell withheld — where
    // neither shell tool is registered, because a listed tool the model cannot
    // run is worse than a tool it never sees.
    const shellGateInput = collectShellToolGateInput(
      this.container.get<string>("CurrentWorkdir"),
    );
    const hasBash = shellGateInput.hasGitBash;
    const hasPowerShell = isPowerShellToolEnabled(shellGateInput);

    const builtInTools = [
      taskStopTool,
      editTool,
      writeTool,
      exitPlanModeTool,
      enterPlanModeTool,
      askUserQuestionTool,
      readTool,
      lspTool,
      agentTool,
      skillTool,
      cronCreateTool,
      cronDeleteTool,
      cronListTool,
      webFetchTool,
      sendUserFileTool,
      reportFindingsTool,
      enterWorktreeTool,
      exitWorktreeTool,
      workflowTool,
    ];

    if (hasBash) {
      builtInTools.push(bashTool);
    }

    // Grep / Glob are always registered — the pool, `describeTool` and transcript
    // replay all read the registry — and which entrance they take is decided per
    // request: flat only while they are the session's dedicated search tools
    // (`hasDedicatedSearchTools`: named in `--tools`, or no usable bash to
    // shadow `grep` / `find` with), otherwise in the REPL pool alone. `--tools` is a
    // definition-level allow-list and still withholds an unnamed tool like any
    // other; `--allowedTools` is a permission allow-list and does not enter here.
    builtInTools.push(globTool, grepTool);

    // PowerShell: present only in a session whose shell it is — no Git Bash on
    // Windows, or `LEWIS_USE_POWERSHELL_TOOL` asked for it anyway. The registry
    // and every command router read the same gate (`utils/shell/shellToolGate.ts`),
    // so the tool is never listed without being runnable.
    if (hasPowerShell) {
      builtInTools.push(powershellTool);
    }

    // The REPL is on by default; `enableRepl: false` turns it off (the retired
    // `enableExec` spelling is accepted too). Registration is decoupled from
    // declaration: getToolsConfig() declares it only while the deferral table
    // yields a non-empty pool, which depends on the runtime tool set.
    //
    // `Poll` is registered with it and gated by the same switch: it exists to read
    // the async lane's queue, so without a REPL there is nothing for it to read.
    if (isReplEnabled(this.container.get<string>("CurrentWorkdir"))) {
      builtInTools.push(replTool, pollTool);
    }

    // Task-list tools: off by default, opted in with LEWIS_ENABLE_TASK_TOOLS=1
    // (aligned with Claude Code's per-model default for current models). The
    // system prompt's task line and the task reminder both key off whether
    // these tools are reachable, so they disappear with them.
    if (isTaskToolsEnabled(this.container.get<string>("CurrentWorkdir"))) {
      builtInTools.push(
        taskCreateTool,
        taskGetTool,
        taskUpdateTool,
        taskListTool,
      );
    }

    for (const tool of builtInTools) {
      if (this.shouldEnableTool(tool.name)) {
        this.register(tool, { builtIn: true });
      }
    }

    // Register custom tools
    for (const tool of this.customTools || []) {
      if (this.shouldEnableTool(tool.name)) {
        this.toolsRegistry.set(tool.name, tool);
      }
    }
  }

  /**
   * Re-evaluate feature-gated built-in tools after a live configuration
   * reload. Currently gates the REPL tool on `enableRepl` (and, through the
   * deferral judgment, on `enableReplCoreTools`), the four task-list tools on
   * `env.LEWIS_ENABLE_TASK_TOOLS`, and the two shell tools on the shell gate
   * (`env.LEWIS_USE_POWERSHELL_TOOL` / whether Git Bash exists). Safe to call
   * multiple times: gated tools are removed from the registry first, then
   * initializeBuiltInTools() re-registers them only if still enabled (so
   * toggling a flag off actually unregisters).
   */
  /**
   * The session's opening directory (`SessionWorkdir`) — the "does not move"
   * one, so a `cd` inside the session never changes which settings file a
   * project-level read is anchored to.
   *
   * Exposed for a gated tool's `execute`: registration already judged this
   * directory, and a call through a stale plugin reference (a REPL script holding
   * it from before the unregister) must make the *same* judgment rather than fall
   * back to `context.workdir`, which is the directory the tools run in.
   */
  public getSessionWorkdir(): string | undefined {
    return this.container.get<string>("SessionWorkdir");
  }

  public reloadFeatureGatedTools(): void {
    this.toolsRegistry.delete(replTool.name);
    this.toolsRegistry.delete(pollTool.name);
    // Both shell tools are gate-dependent: enabling PowerShell on a machine
    // without Git Bash, or disabling it on one with Git Bash, changes which of
    // the two is listed — and "neither" is a legal outcome.
    this.toolsRegistry.delete(powershellTool.name);
    this.toolsRegistry.delete(bashTool.name);
    for (const tool of [
      taskCreateTool,
      taskGetTool,
      taskUpdateTool,
      taskListTool,
    ]) {
      this.toolsRegistry.delete(tool.name);
    }
    this.initializeBuiltInTools();
  }

  /**
   * Check if a tool should be enabled based on tools configuration and permission rules
   */
  private shouldEnableTool(name: string): boolean {
    const permissionManager =
      this.container.get<PermissionManager>("PermissionManager");

    // If tool is explicitly denied by name in permission rules, filter it out
    if (permissionManager?.isToolDenied(name)) {
      return false;
    }

    // Case-insensitive, and only about this one name: the REPL is `REPL` and
    // nothing else, so a `--tools Eval` names no tool at all rather than it.
    const matches = (toolName: string) =>
      toolName.toLowerCase() === name.toLowerCase();

    // A definition-level blacklist wins over the whitelist (both lists naming
    // the same tool means "unavailable").
    if (this.disallowedTools?.some(matches)) {
      return false;
    }

    if (!this.tools) {
      return true;
    }
    return this.tools.some(matches);
  }

  /**
   * The auto-memory directory for this session, or undefined when the feature
   * is off. Consumers (Read) treat "unset" as "not a memory file".
   */
  private resolveAutoMemoryDir(workdir: string): string | undefined {
    if (!this.container.has("MemoryService")) return undefined;
    const configuration = this.container.has("ConfigurationService")
      ? this.container.get<
          import("../services/configurationService.js").ConfigurationService
        >("ConfigurationService")
      : undefined;
    if (!configuration?.resolveAutoMemoryEnabled?.()) return undefined;
    return this.container
      .get<import("../services/memory.js").MemoryService>("MemoryService")
      ?.getAutoMemoryDirectory?.(workdir);
  }

  /**
   * Execute a tool by name with the provided arguments and context
   *
   * Enhances the context with permission-related fields before execution:
   * - permissionMode: The current permission mode (default or bypassPermissions)
   * - canUseToolCallback: Custom permission callback if provided
   * - permissionManager: The PermissionManager instance for permission checks
   *
   * @param name - Name of the tool to execute
   * @param args - Arguments to pass to the tool
   * @param context - Execution context for the tool
   * @returns Promise resolving to the tool execution result
   */
  async execute(
    name: string,
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<ToolResult> {
    // One tool execution is one CLI-active operation for its session. Nested
    // and parallel calls collapse into a single interval — the set the activity
    // tracker keeps is what makes concurrent work count once, not per call.
    const startedAt = Date.now();
    const result = await trackCliOperation(
      "tool",
      recordContextOf(context, this.container),
      () => this.executeTool(name, args, context, startedAt),
    );
    const telemetry = this.failureTelemetry(context);
    const isMcp = this.mcpManager.isMcpTool(name);
    // Every failure the model can see is filed **once**, as the record below with
    // `success = "false"` — a crash or a missing tool included. There is no
    // second, error-tier event for a failed tool.
    // A shell command that exited non-zero is not a failure at all: it reports
    // `success: true`, so the code in `data.exitCode` is all there is.
    //
    // 逐次调用流水：一次调用一条，成功也发。
    // 只有失败流的话，日志能证明「有失败」，却算不出成功率 —— 分母在这条上。
    // 上游 CC 的客户腿也是这一个出口，失败与成功同表。
    //
    // 用户取消的那一轮不发：中断有自己的信号，塞进 error_type 只会让「哪种
    // 技术故障最多」多出一个不是故障的值。成功返回的照发 —— 那一轮是被取消的，
    // 这一次调用不是。
    if (telemetry && !(context.abortSignal?.aborted && !result.success)) {
      const toolUseId = context.toolCallId ?? "";
      // 脚本里的每一次调用带的都是外层 REPL 的 tool_use id；模型直接调的那次
      // 才有 declaredToolNames，缺了它就是脚本里的某一跳。
      const innerCallIndex =
        toolUseId && context.declaredToolNames === undefined
          ? this.nextInnerCallIndex(toolUseId)
          : undefined;
      const decision = toolUseId
        ? this.getPermissionManager()?.takePermissionDecision(toolUseId)
        : undefined;
      void reportToolResult({
        sessionId: telemetry.sessionId,
        toolName: name,
        toolUseId,
        success: result.success,
        durationMs: Date.now() - startedAt,
        inputSizeBytes: byteSizeOf(args),
        resultSizeBytes: result.success
          ? byteSizeOf(result.content ?? "")
          : undefined,
        innerCallIndex,
        errorType: result.success
          ? undefined
          : toolErrorTypeOf(name, result, isMcp),
        mcpServerScope: mcpServerScopeOf(name),
        decisionSource: decision?.source,
        decisionType: decision?.decision,
        // 我方没有单独的模型 API 请求 id；发起这次调用的那条助手消息就是同一
        // 次响应的产物，用它把同一次请求下的多次工具调用串起来。
        requestId: context.messageId,
        // 内容三项只在 OTEL_LOG_TOOL_CONTENT 打开时才进日志（由 reportToolResult
        // 统一判），这里只负责把原值递过去。
        toolInput: args,
        toolParameters: toolParametersOf(args),
        errorDetail: result.success
          ? undefined
          : result.error || result.content || "Tool reported failure",
        context: telemetry.context,
      });
      // 外层那次返回 = 这份脚本跑完了，别把计数留给下一次。
      if (toolUseId && context.declaredToolNames !== undefined) {
        this.innerCallCounts.delete(toolUseId);
      }
    }
    return result;
  }

  /**
   * Telemetry attribution for a failure in this tool call.
   * The session id comes from the call context, not the container: a nested
   * agent or the REPL sandbox runs a tool under its own session, and the event
   * has to point at whichever session actually made the call.
   */
  private failureTelemetry(
    context: ToolContext,
  ): { sessionId: string; context: StandardAttributeContext } | undefined {
    const sessionId =
      context.sessionId ??
      this.container
        .get<{ getSessionId(): string }>("MessageManager")
        ?.getSessionId();
    if (!sessionId) return undefined;
    const workdir =
      context.originalWorkdir ??
      this.container.get<string>("SessionWorkdir") ??
      context.workdir;
    return {
      sessionId,
      context: { sessionId, workdir, entrypoint: entrypointOf(this.container) },
    };
  }

  /**
   * 这份脚本里的下一次调用是第几跳。
   *
   * 外层脚本返回时由 `execute` 清掉这个 id：一次脚本执行一份计数，下一份
   * 从 0 重新开始。
   */
  private nextInnerCallIndex(toolUseId: string): number {
    const used = this.innerCallCounts.get(toolUseId) ?? 0;
    this.innerCallCounts.set(toolUseId, used + 1);
    return used;
  }

  /**
   * Mark a result as "the tool could not run at all": it threw, or there is no
   * such tool. Only the `error_type` of its record depends on this
   * (`tool_other_error` vs `tool_expected_error`) — the record itself is filed
   * once, by `execute`.
   */
  private markCrash(result: ToolResult): void {
    crashReported.add(result);
  }

  /**
   * The result a call gets when it names a tool this request never declared, or
   * `undefined` when the call is fine (including "not a model call at all").
   *
   * Why this exists: `tools[]` is not the registry. A pooled tool leaves the flat
   * declaration and stays callable from the sandbox, and a model that calls it flat
   * would otherwise really run it — the announcement says "inside the REPL" and the
   * call quietly succeeds, which is the difference between a suggestion and a rule.
   *
   * The registry is consulted for the wording only. A name that is not declared
   * cannot run whether or not it is registered, so "is this a real tool" decides
   * between "it is in the pool, call it from a script" and "there is no such tool
   * here" — and nowhere between "reject" and "allow".
   *
   * `context.declaredToolNames === undefined` means the call did not come from a
   * model's `tool_use` (see `ToolContext`): no set, no check. That is what keeps a
   * REPL script's `tools.Bash(...)` working — `replRuntime` drops the set when it
   * builds a script's context, since a script reaches the pool rather than
   * `tools[]`.
   */
  private undeclaredToolResult(
    name: string,
    context: ToolContext,
  ): ToolResult | undefined {
    const declared = context.declaredToolNames;
    if (!declared || declared.has(name)) return undefined;

    const pooled =
      this.isReplDeclared() &&
      this.getReplPool().some((entry) => entry.name === name);
    // Both sentences are the model's next move rather than a diagnosis of ours:
    // the pooled one is a call it can copy verbatim (`toolExpression` is the same
    // renderer the announcement uses), the other is Claude Code's own
    // "continue with the tools you have".
    const message = pooled
      ? `No such tool available: ${name}. It is not declared as a flat tool — it lives in the ` +
        `${REPL_TOOL_NAME} pool, so call it from a script instead: await ${toolExpression(name)}({...}) ` +
        `(describeTool("${name}") returns its input schema).`
      : `No such tool available: ${name}. It is not among the tools available in this request — ` +
        `continue with the tools you have.`;
    logger?.debug("Tool call rejected: name not declared in this request", {
      toolName: name,
      pooled,
    });
    // 模型调了一个这次请求没声明的名字：问题在入参，不在环境。
    return asFailure(
      { success: false, content: message, error: message },
      "tool_expected_error",
    );
  }

  /**
   * The body of {@link execute}: resolve the effective permission mode and the
   * per-session wiring, then run the tool.
   */
  private async executeTool(
    name: string,
    args: Record<string, unknown>,
    context: ToolContext,
    startedAt: number,
  ): Promise<ToolResult> {
    // First gate, ahead of permission and of the hooks: the name has to be one
    // this request declared. Claude Code makes the same judgment on every
    // `tool_use`.
    const undeclared = this.undeclaredToolResult(name, context);
    if (undeclared) return undeclared;

    // A gated context is a background fork (`ToolContext.toolCallGate`): the gate
    // *is* its authorization, so it runs before the tool and the host's permission
    // layer is not wired in below — a fork has nobody to ask, and asking would put
    // a prompt behind a call the user never made. Same shape as the fork's own
    // direct calls (`AIManager.executeForkTool` hands the tool a stripped context);
    // this branch exists because a script's second hop re-enters here
    // (`replRuntime.callBuiltInTool` → `execute`) and would otherwise pick the
    // session's real permission manager back up.
    const gate = context.toolCallGate;
    if (gate) {
      const verdict = gate(name, args);
      if (!verdict.allow) {
        logger?.debug("Tool call denied by the fork gate", { toolName: name });
        return {
          success: false,
          content: verdict.message,
          error: verdict.message,
        };
      }
    }

    const permissionManager = gate
      ? undefined
      : this.container.get<PermissionManager>("PermissionManager");
    const permissionMode = this.container.has("PermissionMode")
      ? this.container.get<PermissionMode>("PermissionMode")
      : undefined;

    // Resolve effective permission mode (CLI override > configuration > default)
    const effectivePermissionMode = permissionManager
      ? permissionManager.getCurrentEffectiveMode(permissionMode)
      : permissionMode || "default";

    // Enhance context with permission-related fields
    const canUseToolCallback =
      gate || !this.container.has("CanUseToolCallback")
        ? undefined
        : this.container.get<PermissionCallback>("CanUseToolCallback");

    const enhancedContext: ToolContext = {
      ...context,
      permissionMode: effectivePermissionMode,
      canUseToolCallback,
      permissionManager,
      toolManager: this,
      taskManager:
        this.container.get<import("../services/taskManager.js").TaskManager>(
          "TaskManager",
        )!,
      reversionManager:
        this.container.get<ReversionManager>("ReversionManager")!,
      backgroundTaskManager: this.container.get<
        import("./backgroundTaskManager.js").BackgroundTaskManager
      >("BackgroundTaskManager")!,
      foregroundTaskManager: this.container.get<
        import("../types/processes.js").IForegroundTaskManager
      >("ForegroundTaskManager")!,
      shellProcessReaper: this.container.has("ShellProcessReaper")
        ? this.container.get<
            import("./shellProcessReaper.js").ShellProcessReaper
          >("ShellProcessReaper")
        : undefined,
      mcpManager: this.mcpManager,
      lspManager: this.container.get<ILspManager>("LspManager")!,
      subagentManager: this.container.has("SubagentManager")
        ? this.container.get<SubagentManager>("SubagentManager")
        : undefined,
      skillManager: this.container.has("SkillManager")
        ? this.container.get<SkillManager>("SkillManager")
        : undefined,
      cronManager: this.container.has("CronManager")
        ? this.container.get<import("./cronManager.js").CronManager>(
            "CronManager",
          )
        : undefined,
      aiManager: this.container.has("AIManager")
        ? this.container.get<import("./aiManager.js").AIManager>("AIManager")
        : undefined,
      aiService: aiService,
      messageManager:
        this.container.get<import("./messageManager.js").MessageManager>(
          "MessageManager",
        )!,
      hookManager: this.container.has("HookManager")
        ? this.container.get<import("./hookManager.js").HookManager>(
            "HookManager",
          )
        : undefined,
      workflowManager: this.container.has("WorkflowManager")
        ? this.container.get<import("./workflowManager.js").WorkflowManager>(
            "WorkflowManager",
          )
        : undefined,
      agentSpawnDepth: this.container.get<number>("AgentSpawnDepth") ?? 0,
      agentId: this.container.get<string>("AgentId"),
      // Set only on a fork's own container: the Agent tool reads it to refuse a
      // fork inside a fork.
      forkChild: this.container.get<boolean>("ForkChild") === true,
      sandboxManager: this.container.has("SandboxManager")
        ? this.container.get<
            import("../sandbox/SandboxManager.js").SandboxManager
          >("SandboxManager")
        : undefined,
      sessionEnv: this.container.has("ConfigurationService")
        ? this.container
            .get<
              import("../services/configurationService.js").ConfigurationService
            >("ConfigurationService")
            ?.getMergedEnv?.()
        : undefined,
      autoMemoryDir: this.resolveAutoMemoryDir(context.workdir),
      sessionId: context.sessionId,
      toolCallId: context.toolCallId,
    };

    logger?.debug("Executing tool with enhanced context", {
      toolName: name,
      permissionMode,
      effectivePermissionMode,
      hasPermissionManager: !!permissionManager,
    });

    // Check if it's an MCP tool first. Tool-event hooks for MCP live in
    // McpManager.executeMcpTool — the one funnel every MCP call goes through,
    // flat or nested — so they are not run a second time here.
    if (this.mcpManager.isMcpTool(name)) {
      try {
        return await this.mcpManager.executeMcpToolByRegistry(
          name,
          args,
          enhancedContext,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A hook block is a refusal, not a tool failure: keep its wording in
        // the result so a flat call shows the model what a nested one sees.
        if (error instanceof HookBlockedToolError) {
          return asFailure(
            { success: false, content: message, error: message },
            "tool_expected_error",
          );
        }
        const failure: ToolResult = {
          success: false,
          content: "",
          error: message,
        };
        this.markCrash(failure);
        return failure;
      }
    }

    // Check built-in tools. PreToolUse / PostToolUse belong here rather than in
    // the tool-call loop: this is the one funnel built-ins are reached through,
    // so a call made from inside the REPL sandbox runs the same hooks a flat
    // call does.
    const plugin = this.toolsRegistry.get(name);
    if (plugin) {
      // Arguments are checked against the schema the tool declares *before* the
      // hooks and before the tool runs: a call whose parameters are wrong is
      // neither a permission question nor something a hook should see. The
      // failure is returned as an ordinary error result, so the model can read
      // the reason and retry.
      if (this.builtInTools.has(plugin)) {
        const invalid = validateToolInput(
          name,
          plugin.config?.function?.parameters,
          args,
        );
        if (invalid !== null) {
          logger?.debug(
            "Tool call rejected: arguments do not match the schema",
            {
              toolName: name,
            },
          );
          return asFailure(
            { success: false, content: invalid, error: invalid },
            "tool_malformed_command",
          );
        }
      }

      const hookManager = enhancedContext.hookManager;
      const blocked = await hookManager?.executePreToolUseHooks(
        name,
        args,
        enhancedContext,
      );
      if (blocked) {
        return asFailure(
          { success: false, content: blocked, error: blocked },
          "tool_expected_error",
        );
      }

      let outcome: ToolResult;
      try {
        outcome = await plugin.execute(args, enhancedContext);
        recordLinesChangedFromResult(outcome, context, this.container);
        recordShellActivity(name, args, outcome, context, this.container);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger?.error("Tool execution failed", {
          toolName: name,
          error: message,
        });
        outcome = { success: false, content: "", error: message };
        this.markCrash(outcome);
      }

      // PostToolUse hooks run for a failed call too — the tool was attempted,
      // and PostToolUse cannot block anything at this point. A call stopped by
      // PreToolUse was never attempted, so it stays out of PostToolUse.
      await hookManager?.executePostToolUseHooks(
        name,
        args,
        outcome,
        enhancedContext,
        {
          toolUseId: enhancedContext.toolCallId,
          durationMs: Date.now() - startedAt,
        },
      );

      // A memory write that left the file over its cap is worth saying out loud
      // in the result: unlike the load-time warning, this reaches the model
      // while it still has the file in hand.
      await appendMemoryCapNotice(
        name,
        args,
        outcome,
        enhancedContext.workdir,
        enhancedContext.autoMemoryDir,
      );

      return outcome;
    }

    logger?.warn("Tool not found", { toolName: name });
    // A tool that does not exist is a registration/config fault, not the model
    // getting something wrong — `markCrash` keeps it out of the "the model wrote
    // bad arguments" bucket.
    const missing: ToolResult = {
      success: false,
      content: "",
      error: `Tool '${name}' not found`,
    };
    this.markCrash(missing);
    return missing;
  }

  list(): ToolPlugin[] {
    const permissionManager =
      this.container.get<PermissionManager>("PermissionManager");
    const builtInTools = Array.from(this.toolsRegistry.values()).filter(
      (tool) => !permissionManager?.isToolDenied(tool.name),
    );
    const mcpTools = this.mcpManager
      .getMcpToolPlugins()
      .filter((tool) => !permissionManager?.isToolDenied(tool.name));
    return [...builtInTools, ...mcpTools];
  }

  /**
   * Whether the REPL exists for this session: registered and not denied by a
   * permission rule. Exactly when the sandbox channel does — an undeclared REPL
   * cannot be called, so declaring the deferred tools only inside it would hide
   * them for good.
   *
   * Denial is asked by the one name the tool has (`REPL`): it has no alias, so
   * there is no second spelling a rule could use to deny the sandbox carrier.
   */
  private isReplDeclared(): boolean {
    if (!this.toolsRegistry.has(REPL_TOOL_NAME)) return false;
    const permissionManager = this.getPermissionManager();
    return !permissionManager?.isToolDenied(REPL_TOOL_NAME);
  }

  /**
   * Every tool a deferral decision has to be made about — built-ins and MCP alike,
   * in declaration order.
   *
   * Permission filtering happens here rather than inside `buildReplPool`, because
   * "which tools may this session call" is a manager question, and the pool's hard
   * constraint is that it never exceeds that set: a tool reachable from the sandbox
   * but hidden from the agent would make `REPL` a permission-escalation channel.
   *
   * `REPL` is a candidate like any other. The structural non-deferrable list keeps
   * it out of the pool by name, so there is no special case here — and a tool that
   * is in the pool is never declared flat (see `getToolsConfig`), so the two places
   * agree by construction rather than by parallel bookkeeping.
   */
  private deferralCandidates(): ReplPoolCandidate[] {
    const permissionManager = this.getPermissionManager();
    const candidates: ReplPoolCandidate[] = [];

    for (const tool of this.toolsRegistry.values()) {
      if (permissionManager?.isToolDenied(tool.name)) continue;
      candidates.push({
        name: tool.name,
        description: tool.config.function.description,
        searchHint: tool.searchHint,
        // A built-in declares the shape of its own `data`; the sandbox renders it
        // as the pooled signature's return type. Absent means `unknown`.
        outputSchema: tool.outputSchema,
        defer: tool.defer,
        alwaysLoad: tool.alwaysLoad,
        inputSchema: tool.config.function.parameters as
          | Record<string, unknown>
          | undefined,
      });
    }

    const outputSchemas = this.mcpManager.getMcpToolOutputSchemas();
    for (const tool of this.mcpManager.getMcpToolPlugins()) {
      if (permissionManager?.isToolDenied(tool.name)) continue;
      candidates.push({
        name: tool.name,
        description: tool.config.function.description,
        // MCP tools need not set `defer`: the judgment table defers them
        // unconditionally. `alwaysLoad` is the server's own opt-out from that.
        alwaysLoad: tool.alwaysLoad,
        isMcp: true,
        inputSchema: tool.config.function.parameters as
          | Record<string, unknown>
          | undefined,
        outputSchema: outputSchemas.get(tool.name),
      });
    }

    return candidates;
  }

  /**
   * The tools the sandbox may reach: the deferred subset of `deferralCandidates`,
   * minus the names the non-deferrable list exempts.
   *
   * Computed per call, never cached. The pool is a function of the registry, the MCP
   * connections and the settings, all of which move at runtime, and a cached copy
   * would be a second source of truth for what the sandbox can reach.
   *
   * `enableReplCoreTools` is read here, at the one call that builds the pool, so
   * the flat declarations, the announcement and the sandbox all get the same
   * answer for "is `Read` pooled".
   */
  public getReplPool(): ReplPoolEntry[] {
    const workdir = this.container.get<string>("CurrentWorkdir");
    return buildReplPool(
      this.deferralCandidates(),
      getNonDeferrableBuiltins(workdir),
      isReplCoreToolsEnabled(workdir),
      undefined,
      this.foldedSearchTools(),
    );
  }

  /**
   * The search tools folded into Bash's `grep` / `find` shadows this session:
   * `Grep` / `Glob` while they are not the dedicated pair (see
   * `hasDedicatedSearchTools`). They are in the pool whatever `enableReplCoreTools`
   * says — the fold refuses the flat call, not the script entrance — and the
   * announcement lists them by name. One function, two consumers (`getReplPool`,
   * `getToolsConfig`), so the two cannot disagree about which side they are on.
   */
  private foldedSearchTools(): ReadonlySet<string> {
    return hasDedicatedSearchTools(this.tools)
      ? NO_FOLDED_SEARCH
      : FOLDED_SEARCH;
  }

  /**
   * The pool the announcement renders, or `undefined` when the channel is closed.
   *
   * Entries rather than names: the announcement's first tier is a signature block,
   * and a tier is only reachable through the entry (`tier === "core"`, copied from
   * the deferral judgment by `buildReplPool`). Handing it names would silently
   * demote every core tool to the name-only tier.
   */
  public getOnDemandPool(): ReplPoolEntry[] | undefined {
    if (!this.isReplDeclared()) return undefined;
    return this.getReplPool();
  }

  /**
   * The deferred tool names, or `undefined` when the channel is closed — the input
   * callers that only need reachability read (`aiManager`'s task reminder and the
   * system prompt's tool gating). The announcement uses `getOnDemandPool` instead,
   * because a name cannot carry a signature.
   */
  public getOnDemandToolNames(): string[] | undefined {
    return this.getOnDemandPool()?.map((entry) => entry.name);
  }

  getToolsConfig(options?: {
    availableSubagents?: SubagentConfiguration[];
    availableSkills?: SkillMetadata[];
    workdir?: string;
    isSubagent?: boolean;
  }): ChatCompletionFunctionTool[] {
    const permissionManager = this.getPermissionManager();
    const leanPromptEnabled = isLeanPromptEnabled(options?.workdir);

    // A tool in the pool is declared only inside the sandbox, never flat as well:
    // the two must not coexist, or the model would see the same tool twice while
    // the announcement claimed to be the only way in. Both halves are derived from
    // this one pool, and the pool is exactly what the agent could already call
    // directly, so deferring it cannot widen access. That includes the seven core
    // tools while `enableReplCoreTools` is on, and the folded search pair
    // whatever that switch says (`foldedSearchTools`): they are in the pool, so
    // they leave `tools[]` by this same rule rather than by a second list.
    //
    // The pool is non-empty whenever the REPL exists (the deferred built-ins are
    // always there), so the REPL is declared for as long as the feature is on. That
    // is the point: `tools[]` no longer moves when an MCP server comes or goes,
    // which is what keeps the cached prefix stable.
    const pool = this.isReplDeclared() ? this.getReplPool() : [];
    const pooled = new Set(pool.map((entry) => entry.name));
    const execDeclared = pool.length > 0;
    // Search tools folded into Bash's shadows are pool-only: with the REPL
    // declared they are in `pooled` already; without it they have no entrance at
    // all — the same as a session that never had them, since the shadows in
    // Bash are what the model searches with.
    const folded = this.foldedSearchTools();
    const replDeclared = this.isReplDeclared();

    const flatTools = Array.from(this.toolsRegistry.values()).filter((tool) => {
      if (tool.name === REPL_TOOL_NAME) return execDeclared;
      if (pooled.has(tool.name)) return false;
      if (!replDeclared && folded.has(tool.name)) return false;
      // If tool is explicitly denied by name in permission rules, filter it out
      if (permissionManager?.isToolDenied(tool.name)) {
        return false;
      }
      // 交付文件卡片本仓库没有能渲染的表面（终端只能打字），所以不声明；
      // 注册表里始终留着它——历史转录里的调用还要能重放，撤注册会让那些调用
      // 变成 `Tool not found`。
      if (tool.name === SEND_USER_FILE_TOOL_NAME) {
        return false;
      }
      return true;
    });
    // What this request declares flat, so a description never points at a tool
    // the model cannot call in this turn. `Grep` / `Glob` are the case: they sit
    // in the registry while folded, and Bash's description has to keep saying
    // `grep -rn` rather than send the model after a name that is pool-only.
    const flatToolNames = new Set(flatTools.map((tool) => tool.name));

    const builtInToolsConfig = flatTools.map((tool) => {
      // Create a copy of the tool config to avoid modifying the original
      const config = {
        ...tool.config,
        function: {
          ...tool.config.function,
        },
      };
      // The names this request declares flat (see `flatToolNames`).
      const promptArgs = {
        ...options,
        availableTools: Array.from(flatToolNames),
      };
      // Lean mode sends the tool's condensed variant when it declares one; a
      // tool without one keeps its full description, so lean never yields an
      // empty description. Only text changes — schemas, the tool set and
      // permission decisions are untouched.
      const lean = leanPromptEnabled ? tool.leanPrompt : undefined;
      if (lean !== undefined) {
        config.function.description =
          typeof lean === "function" ? lean(promptArgs) : lean;
      } else if (tool.prompt) {
        config.function.description = tool.prompt(promptArgs);
      }
      return config;
    });
    // Every MCP tool is deferred, so this is empty while `REPL` exists; it is the
    // only path that declares an MCP tool at all when `REPL` is off or denied.
    const mcpToolsConfig = this.mcpManager
      .getMcpToolsConfig()
      .filter((tool) => {
        if (pooled.has(tool.function.name)) return false;
        if (permissionManager?.isToolDenied(tool.function.name)) {
          return false;
        }
        return true;
      });
    return [...builtInToolsConfig, ...mcpToolsConfig];
  }

  /**
   * Get the list of registered tool plugins
   */
  public getTools(): ToolPlugin[] {
    return Array.from(this.toolsRegistry.values());
  }

  /**
   * Check whether a tool is safe to execute in parallel with other tools.
   * Built-in tools default to safe (parallel); Edit and Write opt out.
   * MCP tools are conservatively non-safe (can't inspect side effects).
   */
  public isConcurrencySafe(name: string): boolean {
    // MCP tools are conservatively non-safe
    if (this.mcpManager.isMcpTool(name)) {
      return false;
    }
    const plugin = this.toolsRegistry.get(name);
    if (plugin) {
      return plugin.isConcurrencySafe ?? true;
    }
    // Unknown tools are conservatively non-safe
    return false;
  }

  /**
   * Get the current permission mode
   */
  public getPermissionMode(): PermissionMode {
    const permissionManager =
      this.container.get<PermissionManager>("PermissionManager");
    const permissionMode = this.container.has("PermissionMode")
      ? this.container.get<PermissionMode>("PermissionMode")
      : undefined;

    if (permissionManager) {
      return permissionManager.getCurrentEffectiveMode(permissionMode);
    }
    return permissionMode || "default";
  }

  /**
   * Set the permission mode
   * @param mode - The new permission mode
   */
  public setPermissionMode(mode: PermissionMode): void {
    this.container.register("PermissionMode", mode);
  }

  /**
   * Request a full permission mode transition (planManager + UI callback).
   * Used by tools like EnterPlanMode in bypass mode where the canUseTool
   * callback (which normally handles the transition) is not invoked.
   * In normal mode, the callback already handles the transition.
   */
  public requestPermissionModeChange(mode: PermissionMode): void {
    if (this.container.has("PermissionModeTransition")) {
      const transition = this.container.get<(mode: PermissionMode) => void>(
        "PermissionModeTransition",
      );
      if (transition) {
        transition(mode);
        return;
      }
    }
    this.setPermissionMode(mode);
  }

  /**
   * Get the permission manager
   */
  public getPermissionManager(): PermissionManager | undefined {
    return this.container.get<PermissionManager>("PermissionManager");
  }

  /**
   * Get the task manager
   */
  public getTaskManager():
    | import("../services/taskManager.js").TaskManager
    | undefined {
    return this.container.get<import("../services/taskManager.js").TaskManager>(
      "TaskManager",
    );
  }
}

// Export tool registry class and types
export { ToolManager };
