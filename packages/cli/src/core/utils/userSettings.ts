/**
 * 用户偏好设置（设置页读写子集）的读写工具。
 *
 * 落点唯一 = 用户级 `~/.lewis/settings.json`（`getUserConfigPaths()[0]`）。
 * 写入是「读-改-写」：只覆盖这些键，其余顶层键与 `env` 下其它键原样保留。
 *
 * `readUserPreferenceView` 额外回答当前生效值来自哪一层：用户级文件是用户
 * 偏好的落点，机器环境变量（`LEWIS_*`）只在用户未设置时兜底。
 */
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname } from "path";
import { asPreferredNotifChannel } from "../constants/notifChannel.js";
import { atomicWriteFile } from "./atomicWrite.js";
import { getUserConfigPaths } from "./configPaths.js";
import type {
  PreferredNotifChannel,
  UserPreferenceKey,
  UserPreferenceSettings,
  UserPreferenceSource,
  ViewMode,
  RemoteManagedSettings,
} from "../types/configuration.js";

export type { UserPreferenceSettings };

/** 上下文长度在 settings.json 中的落点（全局默认）。 */
export const CONTEXT_WINDOW_ENV_KEY = "LEWIS_CONTEXT_WINDOW";

/** 自动记忆的 env 键，与 ConfigurationService 读取的键名一致。 */
export const DISABLE_AUTO_MEMORY_ENV_KEY = "LEWIS_DISABLE_AUTO_MEMORY";
export const AUTO_MEMORY_FREQUENCY_ENV_KEY = "LEWIS_AUTO_MEMORY_FREQUENCY";

export type { UserPreferenceKey, UserPreferenceSource };

/** 生效偏好 + 每个键的来源。 */
export interface UserPreferenceView {
  values: UserPreferenceSettings;
  sources: Record<UserPreferenceKey, UserPreferenceSource>;
}

/** CLI 读取的用户设置子集（`~/.lewis/settings.json`）。 */
export interface CliSettings {
  viewMode?: ViewMode;
  prefersReducedMotion?: boolean;
  preferredNotifChannel?: PreferredNotifChannel;
  terminalTitleFromRename?: boolean;
}

function envContextLength(raw: unknown): number | undefined {
  return typeof raw === "string"
    ? contextWindowToContextLength(raw)
    : undefined;
}

function envDisableAutoMemory(raw: unknown): boolean | undefined {
  return raw === "1" || raw === "true" ? false : undefined;
}

function envAutoMemoryFrequency(raw: unknown): number | undefined {
  const parsed = Number.parseInt(typeof raw === "string" ? raw : "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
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

function selectPreference<T>(
  candidates: Array<[UserPreferenceSource, T | undefined]>,
): { value: T; source: UserPreferenceSource } | undefined {
  for (const [source, value] of candidates) {
    if (value !== undefined) return { value, source };
  }
  return undefined;
}

/** UI 的 K 值 → settings.json 的 token 数（K×1000）。 */
export function contextLengthToContextWindow(contextLengthK: number): number {
  return Math.round(contextLengthK * 1000);
}

/** settings.json 的 token 数 → UI 的 K 值。 */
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
  if (typeof data.enableReplCoreTools === "boolean") {
    settings.enableReplCoreTools = data.enableReplCoreTools;
  }
  // 默认视图（顶层键，缺省 focus）：只有 focus /
  // verbose 两档，别的值当未设置（未设置就是聚焦视图）。
  const viewMode = asViewMode(data.viewMode);
  if (viewMode !== undefined) settings.viewMode = viewMode;
  if (typeof data.prefersReducedMotion === "boolean") {
    settings.prefersReducedMotion = data.prefersReducedMotion;
  }
  const preferredNotifChannel = asPreferredNotifChannel(
    data.preferredNotifChannel,
  );
  if (preferredNotifChannel !== undefined) {
    settings.preferredNotifChannel = preferredNotifChannel;
  }
  if (typeof data.terminalTitleFromRename === "boolean") {
    settings.terminalTitleFromRename = data.terminalTitleFromRename;
  }
  return settings;
}

function readSettingsFileTolerant(filePath: string): Record<string, unknown> {
  try {
    return parseSettingsFile(filePath);
  } catch {
    return {};
  }
}

/** 读取当前用户偏好。文件缺失或损坏时返回空对象。 */
export function readUserPreferenceSettings(
  filePath: string = userSettingsFilePath(),
): UserPreferenceSettings {
  return toSettings(readSettingsFileTolerant(filePath));
}

/**
 * 读取生效用户偏好及其来源层。
 *
 * 优先级：Remote 组织下发 > 用户级文件 > 机器环境变量 > 默认。
 * S0 不接企业远端下发通道，`remote` 缺省为 null（保留参数便于宿主注入）。
 */
export function readUserPreferenceView(
  remote: RemoteManagedSettings | null = null,
  filePath: string = userSettingsFilePath(),
  env: Record<string, string | undefined> = process.env,
): UserPreferenceView {
  const fileData = readSettingsFileTolerant(filePath);
  const user = toSettings(fileData);
  const userEnv = asEnvBlock(fileData.env);
  const remoteEnv = asEnvBlock(remote?.env);

  const values: UserPreferenceSettings = {};
  const sources: Record<UserPreferenceKey, UserPreferenceSource> = {
    language: "default",
    contextLength: "default",
    autoMemoryEnabled: "default",
    autoMemoryFrequency: "default",
    enableReplCoreTools: "default",
    viewMode: "default",
    prefersReducedMotion: "default",
    preferredNotifChannel: "default",
    terminalTitleFromRename: "default",
  };

  const language = selectPreference<string>([
    ["remote", remote?.language],
    ["user", user.language],
  ]);
  if (language) {
    values.language = language.value;
    sources.language = language.source;
  }

  const contextLength = selectPreference<number>([
    ["remote", envContextLength(remoteEnv[CONTEXT_WINDOW_ENV_KEY])],
    ["user", user.contextLength],
    ["env", envContextLength(env[CONTEXT_WINDOW_ENV_KEY])],
  ]);
  if (contextLength) {
    values.contextLength = contextLength.value;
    sources.contextLength = contextLength.source;
  }

  const autoMemoryEnabled = selectPreference<boolean>([
    ["remote", remote?.autoMemoryEnabled],
    ["user", user.autoMemoryEnabled],
    ["remote", envDisableAutoMemory(remoteEnv[DISABLE_AUTO_MEMORY_ENV_KEY])],
    ["user", envDisableAutoMemory(userEnv[DISABLE_AUTO_MEMORY_ENV_KEY])],
    ["env", envDisableAutoMemory(env[DISABLE_AUTO_MEMORY_ENV_KEY])],
  ]);
  if (autoMemoryEnabled) {
    values.autoMemoryEnabled = autoMemoryEnabled.value;
    sources.autoMemoryEnabled = autoMemoryEnabled.source;
  }

  const autoMemoryFrequency = selectPreference<number>([
    ["remote", remote?.autoMemoryFrequency],
    ["user", user.autoMemoryFrequency],
    [
      "remote",
      envAutoMemoryFrequency(remoteEnv[AUTO_MEMORY_FREQUENCY_ENV_KEY]),
    ],
    ["user", envAutoMemoryFrequency(userEnv[AUTO_MEMORY_FREQUENCY_ENV_KEY])],
    ["env", envAutoMemoryFrequency(env[AUTO_MEMORY_FREQUENCY_ENV_KEY])],
  ]);
  if (autoMemoryFrequency) {
    values.autoMemoryFrequency = autoMemoryFrequency.value;
    sources.autoMemoryFrequency = autoMemoryFrequency.source;
  }

  const enableReplCoreTools = selectPreference<boolean>([
    ["remote", remote?.enableReplCoreTools],
    ["user", user.enableReplCoreTools],
  ]);
  if (enableReplCoreTools) {
    values.enableReplCoreTools = enableReplCoreTools.value;
    sources.enableReplCoreTools = enableReplCoreTools.source;
  }

  // 默认视图（`viewMode` 顶层键，缺省 focus）：只归因用户级文件。注意这里给的
  // 是**持久默认**，会话级的 /focus 覆盖不在本视图里（那个不落盘）。
  const viewMode = selectPreference<ViewMode>([
    ["remote", asViewMode(remote?.viewMode)],
    ["user", asViewMode(user.viewMode)],
  ]);
  if (viewMode) {
    values.viewMode = viewMode.value;
    sources.viewMode = viewMode.source;
  }

  const prefersReducedMotion = selectPreference<boolean>([
    ["user", user.prefersReducedMotion],
  ]);
  if (prefersReducedMotion) {
    values.prefersReducedMotion = prefersReducedMotion.value;
    sources.prefersReducedMotion = prefersReducedMotion.source;
  }

  // 终端体验开关与 prefersReducedMotion 同一层：只有用户级文件，不吃远端与
  // 环境变量。
  const preferredNotifChannel = selectPreference<PreferredNotifChannel>([
    ["user", asPreferredNotifChannel(user.preferredNotifChannel)],
  ]);
  if (preferredNotifChannel) {
    values.preferredNotifChannel = preferredNotifChannel.value;
    sources.preferredNotifChannel = preferredNotifChannel.source;
  }

  const terminalTitleFromRename = selectPreference<boolean>([
    ["user", user.terminalTitleFromRename],
  ]);
  if (terminalTitleFromRename) {
    values.terminalTitleFromRename = terminalTitleFromRename.value;
    sources.terminalTitleFromRename = terminalTitleFromRename.source;
  }

  return { values, sources };
}

/**
 * 把 `patch` 里的键合并进用户级 settings.json，返回写入后的完整用户偏好。
 * 未提供的键保持文件中现值；`patch` 为空时只回读、不落盘。
 */
export async function updateUserPreferenceSettings(
  patch: UserPreferenceSettings,
  filePath: string = userSettingsFilePath(),
): Promise<UserPreferenceSettings> {
  const data = parseSettingsFile(filePath);

  const hasLanguage = patch.language !== undefined;
  const hasContextLength =
    typeof patch.contextLength === "number" &&
    Number.isFinite(patch.contextLength);
  const hasEnabled = patch.autoMemoryEnabled !== undefined;
  const hasFrequency =
    typeof patch.autoMemoryFrequency === "number" &&
    Number.isFinite(patch.autoMemoryFrequency);
  const hasReplCoreTools = patch.enableReplCoreTools !== undefined;
  const hasViewMode = asViewMode(patch.viewMode) !== undefined;
  const hasReducedMotion = typeof patch.prefersReducedMotion === "boolean";
  const hasNotifChannel =
    asPreferredNotifChannel(patch.preferredNotifChannel) !== undefined;
  const hasTitleFromRename =
    typeof patch.terminalTitleFromRename === "boolean";
  if (
    !hasLanguage &&
    !hasContextLength &&
    !hasEnabled &&
    !hasFrequency &&
    !hasReplCoreTools &&
    !hasViewMode &&
    !hasReducedMotion &&
    !hasNotifChannel &&
    !hasTitleFromRename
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
  if (hasReplCoreTools) data.enableReplCoreTools = patch.enableReplCoreTools;
  if (hasViewMode) data.viewMode = patch.viewMode;
  if (hasReducedMotion) {
    data.prefersReducedMotion = patch.prefersReducedMotion;
  }
  if (hasNotifChannel) {
    data.preferredNotifChannel = asPreferredNotifChannel(
      patch.preferredNotifChannel,
    );
  }
  if (hasTitleFromRename) {
    data.terminalTitleFromRename = patch.terminalTitleFromRename;
  }

  mkdirSync(dirname(filePath), { recursive: true });
  await atomicWriteFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
  return toSettings(data);
}

/** 只认 viewMode / prefersReducedMotion / preferredNotifChannel / terminalTitleFromRename 的 CLI 启动期读取。 */
export function readCliSettings(
  filePath: string = getUserConfigPaths()[0],
): CliSettings {
  const settings = readUserPreferenceSettings(filePath);
  const result: CliSettings = {};
  if (settings.viewMode !== undefined) result.viewMode = settings.viewMode;
  if (settings.prefersReducedMotion !== undefined) {
    result.prefersReducedMotion = settings.prefersReducedMotion;
  }
  if (settings.preferredNotifChannel !== undefined) {
    result.preferredNotifChannel = settings.preferredNotifChannel;
  }
  if (settings.terminalTitleFromRename !== undefined) {
    result.terminalTitleFromRename = settings.terminalTitleFromRename;
  }
  return result;
}
