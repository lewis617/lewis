/**
 * 宿主面入口（desktop 主进程 / 外部宿主使用）。
 *
 * 只导出窄模块：常量、协议类型、消息窗口工具、错误处理、无闪窗 execFile、
 * 用户偏好读写与 daemon 客户端。不要从这里（或宿主代码里）导入 CLI 桶入口
 * `@lewis617/lewis`：那会把整套 agent 运行时与可选原生依赖拉进宿主进程。
 */
export * from "../core/constants/index.js";
export * from "../core/types/messageWindow.js";
export * from "../core/types/transcriptOutline.js";
export * from "../core/types/transcriptExport.js";
export * from "../core/utils/errorUtils.js";
export * from "../core/utils/execFileHidden.js";
export * from "../core/utils/messageWindow.js";
export {
  userSettingsFilePath,
  readUserPreferenceSettings,
  readUserPreferenceView,
  updateUserPreferenceSettings,
  readCliSettings,
  contextLengthToContextWindow,
  contextWindowToContextLength,
  CONTEXT_WINDOW_ENV_KEY,
  DISABLE_AUTO_MEMORY_ENV_KEY,
  AUTO_MEMORY_FREQUENCY_ENV_KEY,
  COMPLETION_MODEL_ENV_KEY,
  type UserPreferenceView,
  type CliSettings,
} from "../core/utils/userSettings.js";
export {
  USER_PREFERENCE_LABELS,
  describeUserPreferencePatch,
} from "../core/constants/userPreferences.js";
export * from "../stdio/protocol.js";
export * from "./client/daemonClient.js";
