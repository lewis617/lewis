/**
 * 用户偏好设置（设置页读写的子集）的读写工具。
 *
 * 落点唯一 = 用户级 `~/.lewis/settings.json`（`getUserConfigPaths()[0]`）：
 * 设置页保存的 AI 回复语言、上下文长度、自动记忆开关/轮次都写这个文件，
 * 由 SDK 的实时重载（LiveConfigManager）在各会话下一轮开始时生效——不经
 * `AgentOptions` 覆盖层下发（覆盖层优先级高于 settings.json，会永久遮蔽
 * 实时配置）。
 *
 * 上下文长度的键 = `env.LEWIS_CONTEXT_WINDOW`（全局默认，K×1000 落盘、
 * 回读按同一换算），UI 与线协议都传 K 值。
 *
 * 行内补全的键 = 顶层 `completionModel` / `completionEnabled`（与 `model` 同一层，
 * 解析链见 `ConfigurationService.resolveModelConfig`；补全模型另有
 * `env.LEWIS_COMPLETION_MODEL` 逃生口）。
 *
 * 写入是「读-改-写」：只覆盖这些键，其余顶层键与 `env` 下其它键原样保留。
 *
 * `readUserPreferenceView` 额外回答**当前生效值来自哪一层**：用户级文件是用户
 * 偏好的**落点**，但机器上的环境变量可以盖过它，此时只读用户文件会得到
 * 「显示值 ≠ 生效值」。设置页据此标注来源。
 */

import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname } from "path";
import { atomicWriteFile } from "./atomicWrite.js";
import { getUserConfigPaths } from "./configPaths.js";
import type {
  UserPreferenceKey,
  UserPreferenceSettings,
  UserPreferenceSource,
  ViewMode,
} from "../types/configuration.js";

export type { UserPreferenceSettings };

/** 上下文长度在 settings.json 中的落点（全局默认，spec 边界说明「上下文长度的落点」）。 */
export const CONTEXT_WINDOW_ENV_KEY = "LEWIS_CONTEXT_WINDOW";

/**
 * 自动记忆的 env 键，与 `ConfigurationService.resolveAutoMemoryEnabledFrom` /
 * `resolveAutoMemoryFrequency` 读取的键名一致（本视图只按同一优先级归因，
 * 不改变解析行为）。
 */
export const DISABLE_AUTO_MEMORY_ENV_KEY = "LEWIS_DISABLE_AUTO_MEMORY";
export const AUTO_MEMORY_FREQUENCY_ENV_KEY = "LEWIS_AUTO_MEMORY_FREQUENCY";

/**
 * 补全模型的 env 键（`LEWIS_COMPLETION_MODEL`）。顶层 `completionModel` 优先，
 * 与 `model` / `LEWIS_MODEL` 的关系一致。
 */
export const COMPLETION_MODEL_ENV_KEY = "LEWIS_COMPLETION_MODEL";

/** 用户偏好键（设置页控件）。 */
export type { UserPreferenceKey, UserPreferenceSource };

/** 生效偏好 + 每个键的来源。 */
export interface UserPreferenceView {
  /** 生效值；键缺失 = 该偏好没有任何提供者（落 SDK 默认/未设置态）。 */
  values: UserPreferenceSettings;
  /** 每个键恒有来源（缺省即 `default`）。 */
  sources: Record<UserPreferenceKey, UserPreferenceSource>;
}

/**
 * 上下文长度的 env 值（token 字符串）→ UI 的 K 值；非数字/非正数视作未提供。
 */
function envContextLength(raw: unknown): number | undefined {
  return typeof raw === "string"
    ? contextWindowToContextLength(raw)
    : undefined;
}

/** `LEWIS_DISABLE_AUTO_MEMORY` → 关闭(false) / 未提供(undefined)。 */
function envDisableAutoMemory(raw: unknown): boolean | undefined {
  return raw === "1" || raw === "true" ? false : undefined;
}

/** `LEWIS_AUTO_MEMORY_FREQUENCY` → 正数轮次 / 未提供。 */
function envAutoMemoryFrequency(raw: unknown): number | undefined {
  const parsed = Number.parseInt(typeof raw === "string" ? raw : "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** 非空字符串 / 未提供（空串视作未提供，不编造默认值）。 */
function nonEmptyString(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.trim() !== "" ? raw : undefined;
}

/**
 * 视图档位（`viewMode` 顶层键）：只认这两档，其余当作「没设置」。本产品没有
 * 第三档，旧的 `"default"` 已退役 —— 它与任何陌生值一样读作未设置（不留别名，
 * 不像 `enableExec` 那样向后兼容）。未设置不等于普通视图：缺省档是 `"focus"`，
 * 消费方一律用 constants/viewMode.ts 的 `isFocusViewMode`，别写 `=== "focus"`。
 */
function asViewMode(raw: unknown): ViewMode | undefined {
  return raw === "verbose" || raw === "focus" ? raw : undefined;
}

/** 按优先级取第一个提供了值的层。 */
function selectPreference<T>(
  candidates: Array<[UserPreferenceSource, T | undefined]>,
): { value: T; source: UserPreferenceSource } | undefined {
  for (const [source, value] of candidates) {
    if (value !== undefined) return { value, source };
  }
  return undefined;
}

/**
 * 两个单位别混：`contextWindow` 是窗口的 **token 数**（如 200000，落
 * `env.LEWIS_CONTEXT_WINDOW`）；`contextLength` 是同一个值的 **K 值**
 * （如 200），只活在 UI 与线协议里。下面两个函数是二者唯一的换算口。
 *
 * UI 的 K 值 → settings.json 的 token 数（K×1000）。
 */
export function contextLengthToContextWindow(contextLengthK: number): number {
  return Math.round(contextLengthK * 1000);
}

/** settings.json 的 token 数 → UI 的 K 值（回读按同一换算）。 */
export function contextWindowToContextLength(
  contextWindow: string | undefined,
): number | undefined {
  if (contextWindow === undefined) return undefined;
  const parsed = Number.parseInt(contextWindow, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.round(parsed / 1000);
}

/** 用户级 settings.json 路径（`~/.lewis/settings.json`）。 */
export function userSettingsFilePath(): string {
  return getUserConfigPaths()[0];
}

function parseSettingsFile(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf-8");
  if (raw.trim() === "") return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${filePath} 的顶层必须是 JSON 对象`);
  }
  return parsed as Record<string, unknown>;
}

/** settings.json 的 `env`（用户手写文件，须容忍非对象值）。 */
function asEnvBlock(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toSettings(data: Record<string, unknown>): UserPreferenceSettings {
  const env = asEnvBlock(data.env);
  const rawMax = env[CONTEXT_WINDOW_ENV_KEY];
  const settings: UserPreferenceSettings = {};
  if (typeof data.language === "string") settings.language = data.language;
  const contextLength = contextWindowToContextLength(
    typeof rawMax === "string" ? rawMax : undefined,
  );
  if (contextLength !== undefined) settings.contextLength = contextLength;
  if (typeof data.autoMemoryEnabled === "boolean") {
    settings.autoMemoryEnabled = data.autoMemoryEnabled;
  }
  if (typeof data.autoMemoryFrequency === "number") {
    settings.autoMemoryFrequency = data.autoMemoryFrequency;
  }
  // 补全模型 / 开关落顶层键（与 `model` 同一层，spec ui/code-completion 故事 4/5）。
  const completionModel = nonEmptyString(data.completionModel);
  if (completionModel !== undefined) settings.completionModel = completionModel;
  if (typeof data.completionEnabled === "boolean") {
    settings.completionEnabled = data.completionEnabled;
  }
  // 下一步编辑建议的开关同样落顶层键（缺省为关，故只有显式布尔值才算「设置过」）。
  if (typeof data.nextEditEnabled === "boolean") {
    settings.nextEditEnabled = data.nextEditEnabled;
  }
  // 核心工具收进 REPL（顶层键，缺省为开；spec core/repl-tool.md 边界说明
  // 「设置页只露二级开关」——总开关 `enableRepl` 不是用户偏好，这里只读二级开关）。
  if (typeof data.enableReplCoreTools === "boolean") {
    settings.enableReplCoreTools = data.enableReplCoreTools;
  }
  // 默认视图（顶层键，缺省 focus；spec ui/focus-view.md 场景 1）：只有 focus /
  // verbose 两档，别的值当未设置（未设置就是聚焦视图）。
  const viewMode = asViewMode(data.viewMode);
  if (viewMode !== undefined) settings.viewMode = viewMode;
  // 减少动效（顶层键，缺省为关；spec ui/focus-view.md 场景 11）：只有显式的
  // 布尔值才算「设置过」——CLI 读它决定状态行动不动，webview 不读。
  if (typeof data.prefersReducedMotion === "boolean") {
    settings.prefersReducedMotion = data.prefersReducedMotion;
  }
  return settings;
}

/** 容忍损坏的读取：文件缺失或损坏时视作没有设置（只影响展示，不阻塞设置页）。 */
function readSettingsFileTolerant(filePath: string): Record<string, unknown> {
  try {
    return parseSettingsFile(filePath);
  } catch {
    return {};
  }
}

/**
 * 读取当前用户偏好。文件缺失或损坏时返回空对象（与
 * `loadLewisConfigFromFile` 的容错一致：损坏只影响展示，不阻塞设置页渲染）；
 * 写入路径则会明确报错而不是覆盖用户文件。
 */
export function readUserPreferenceSettings(
  filePath: string = userSettingsFilePath(),
): UserPreferenceSettings {
  return toSettings(readSettingsFileTolerant(filePath));
}

/**
 * 读取**生效**用户偏好及其来源层。
 *
 * 优先级与各 resolve 链一致（只按**进程级可达**的层归因）：用户级文件（顶层键
 * 或其 `env` 的 `LEWIS_CONTEXT_WINDOW` / `LEWIS_DISABLE_AUTO_MEMORY` /
 * `LEWIS_AUTO_MEMORY_FREQUENCY`）> 机器环境变量（`process.env`）> 默认。
 *
 * `values` 的语义**与只读用户文件时完全一致**：只有真的有提供者才会出现该键，
 * 没有任何层提供时键缺失（设置页据此显示「未设置」态、按 SDK 默认值展示）。
 * 新增信息只在 `sources`：每个键恒有来源（缺省 `default`）。
 *
 * @param filePath - 用户级 settings.json 路径
 * @param env - 机器环境变量（默认 `process.env`，便于测试注入）
 */
export function readUserPreferenceView(
  filePath: string = userSettingsFilePath(),
  env: Record<string, string | undefined> = process.env,
): UserPreferenceView {
  const fileData = readSettingsFileTolerant(filePath);
  const user = toSettings(fileData);
  const userEnv = asEnvBlock(fileData.env);

  const values: UserPreferenceSettings = {};
  const sources: Record<UserPreferenceKey, UserPreferenceSource> = {
    language: "default",
    contextLength: "default",
    autoMemoryEnabled: "default",
    autoMemoryFrequency: "default",
    completionModel: "default",
    completionEnabled: "default",
    nextEditEnabled: "default",
    enableReplCoreTools: "default",
    viewMode: "default",
    prefersReducedMotion: "default",
  };

  // language 没有 env 落点（`resolveLanguage` 只读合并后的顶层键）。
  const language = selectPreference<string>([["user", user.language]]);
  if (language) {
    values.language = language.value;
    sources.language = language.source;
  }

  // 上下文长度的归因层 = `env.LEWIS_CONTEXT_WINDOW` 这个 env key 所在的层
  // （不是「模型配置」那层：模型自带上限时以模型配置为准是 SDK 既有行为，
  // 设置页那一行可见说明已交代）。
  const contextLength = selectPreference<number>([
    ["user", user.contextLength],
    ["env", envContextLength(env[CONTEXT_WINDOW_ENV_KEY])],
  ]);
  if (contextLength) {
    values.contextLength = contextLength.value;
    sources.contextLength = contextLength.source;
  }

  // 自动记忆开关每层有两条路径：顶层标量，以及 `env.LEWIS_DISABLE_AUTO_MEMORY`。
  // 顶层标量整层优先于 env（`resolveAutoMemoryEnabledFrom` 先看 config 再看 env）。
  // 没有任何层提供时**不编造**值（与其余三个键一致：键缺失 = 无提供者），
  // 设置页按 SDK 默认显示为「开」，与生效值一致。
  const autoMemoryEnabled = selectPreference<boolean>([
    ["user", user.autoMemoryEnabled],
    ["user", envDisableAutoMemory(userEnv[DISABLE_AUTO_MEMORY_ENV_KEY])],
    ["env", envDisableAutoMemory(env[DISABLE_AUTO_MEMORY_ENV_KEY])],
  ]);
  if (autoMemoryEnabled) {
    values.autoMemoryEnabled = autoMemoryEnabled.value;
    sources.autoMemoryEnabled = autoMemoryEnabled.source;
  }

  const autoMemoryFrequency = selectPreference<number>([
    ["user", user.autoMemoryFrequency],
    ["user", envAutoMemoryFrequency(userEnv[AUTO_MEMORY_FREQUENCY_ENV_KEY])],
    ["env", envAutoMemoryFrequency(env[AUTO_MEMORY_FREQUENCY_ENV_KEY])],
  ]);
  if (autoMemoryFrequency) {
    values.autoMemoryFrequency = autoMemoryFrequency.value;
    sources.autoMemoryFrequency = autoMemoryFrequency.source;
  }

  // 补全模型的落点 = 顶层 `completionModel`（或 `env.LEWIS_COMPLETION_MODEL`），
  // 来源只可能是 user / env / default。未设置时解析链回落到快速模型，那是**回退**
  // 而不是该键的提供者，故不在这里编造值。
  const completionModel = selectPreference<string>([
    ["user", user.completionModel],
    ["env", nonEmptyString(env[COMPLETION_MODEL_ENV_KEY])],
  ]);
  if (completionModel) {
    values.completionModel = completionModel.value;
    sources.completionModel = completionModel.source;
  }

  // 补全开关：顶层标量，没有 env 落点（`resolveModelConfig` 只读 config 与
  // 构造参数），故只归因 user；无提供者时键缺失，设置页按 SDK 默认显示为「开」，
  // 与 autoMemoryEnabled 同一处理。
  const completionEnabled = selectPreference<boolean>([
    ["user", user.completionEnabled],
  ]);
  if (completionEnabled) {
    values.completionEnabled = completionEnabled.value;
    sources.completionEnabled = completionEnabled.source;
  }

  // 下一步编辑建议开关：与补全开关同一条链路（只归因 user，缺省为关）。
  const nextEditEnabled = selectPreference<boolean>([
    ["user", user.nextEditEnabled],
  ]);
  if (nextEditEnabled) {
    values.nextEditEnabled = nextEditEnabled.value;
    sources.nextEditEnabled = nextEditEnabled.source;
  }

  // 核心工具收进 REPL（Code Mode）：只归因用户级文件。
  const enableReplCoreTools = selectPreference<boolean>([
    ["user", user.enableReplCoreTools],
  ]);
  if (enableReplCoreTools) {
    values.enableReplCoreTools = enableReplCoreTools.value;
    sources.enableReplCoreTools = enableReplCoreTools.source;
  }
  // 默认视图（`viewMode` 顶层键，缺省 focus）：只归因用户级文件。注意这里给的
  // 是**持久默认**，会话级的 /focus 覆盖不在本视图里（那个不落盘）。
  const viewMode = selectPreference<ViewMode>([
    ["user", asViewMode(user.viewMode)],
  ]);
  if (viewMode) {
    values.viewMode = viewMode.value;
    sources.viewMode = viewMode.source;
  }

  // 减少动效：只有用户级文件这一层有落点（没有 env 落点）。无提供者时键缺失，
  // CLI 按默认「开动效」处理。
  const prefersReducedMotion = selectPreference<boolean>([
    ["user", user.prefersReducedMotion],
  ]);
  if (prefersReducedMotion) {
    values.prefersReducedMotion = prefersReducedMotion.value;
    sources.prefersReducedMotion = prefersReducedMotion.source;
  }

  return { values, sources };
}

/**
 * 把 `patch` 里的键合并进用户级 settings.json，返回写入后的完整用户偏好。
 * 未提供的键保持文件中现值；`patch` 为空时只回读、不落盘（无差异保存）。
 */
export async function updateUserPreferenceSettings(
  patch: UserPreferenceSettings,
  filePath: string = userSettingsFilePath(),
): Promise<UserPreferenceSettings> {
  const data = parseSettingsFile(filePath);

  const hasLanguage = patch.language !== undefined;
  const hasContextLength = patch.contextLength !== undefined;
  const hasEnabled = patch.autoMemoryEnabled !== undefined;
  const hasFrequency = patch.autoMemoryFrequency !== undefined;
  const hasCompletionEnabled = patch.completionEnabled !== undefined;
  const hasNextEditEnabled = patch.nextEditEnabled !== undefined;
  const hasReplCoreTools = patch.enableReplCoreTools !== undefined;
  const hasViewMode = asViewMode(patch.viewMode) !== undefined;
  // 空串视作未提供（省略键 = 不改该键，UI 也没有删键语义），避免把
  // 「清空下拉」翻译成写一个空模型名。
  const completionModel = nonEmptyString(patch.completionModel);
  if (
    !hasLanguage &&
    !hasContextLength &&
    !hasEnabled &&
    !hasFrequency &&
    !hasCompletionEnabled &&
    !hasNextEditEnabled &&
    !hasReplCoreTools &&
    !hasViewMode &&
    completionModel === undefined
  ) {
    return toSettings(data);
  }

  if (hasLanguage) data.language = patch.language;

  if (
    typeof patch.contextLength === "number" &&
    Number.isFinite(patch.contextLength)
  ) {
    const env = asEnvBlock(data.env);
    env[CONTEXT_WINDOW_ENV_KEY] = String(
      contextLengthToContextWindow(patch.contextLength),
    );
    data.env = env;
  }

  if (hasEnabled) data.autoMemoryEnabled = patch.autoMemoryEnabled;
  if (
    typeof patch.autoMemoryFrequency === "number" &&
    Number.isFinite(patch.autoMemoryFrequency)
  ) {
    data.autoMemoryFrequency = patch.autoMemoryFrequency;
  }

  // 补全模型 / 开关落顶层键（与 `model` 同层）。
  if (completionModel !== undefined) data.completionModel = completionModel;
  if (hasCompletionEnabled) data.completionEnabled = patch.completionEnabled;
  if (hasNextEditEnabled) data.nextEditEnabled = patch.nextEditEnabled;
  // 核心工具收进 REPL（Code Mode）的开关同样落顶层键（与 `enableRepl` 同层，
  // 设置页那一行；spec core/repl-tool.md「设置页里的核心工具收进 REPL（Code Mode）」）。
  if (hasReplCoreTools) data.enableReplCoreTools = patch.enableReplCoreTools;
  // 默认视图同样落顶层键（spec ui/focus-view.md 场景 1：设置页这一行写的是
  // 持久默认，/focus 命令写的是不落盘的会话覆盖）。
  if (hasViewMode) data.viewMode = patch.viewMode;

  // 首次保存时 `~/.lewis` 可能尚不存在（会话启动时文件不存在，场景 7），
  // 原子写需要同目录可写，先确保目录存在。
  mkdirSync(dirname(filePath), { recursive: true });
  await atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
  return toSettings(data);
}
