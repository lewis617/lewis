/**
 * 用户偏好键的显示名（宿主侧反馈文案用）。
 *
 * 设置页的即时写盘一次只写一个键，失败时宿主必须说清是哪一项没写进去。
 * 本模块保持零依赖（只允许 type import），宿主与 CLI 都能拉取。
 */
import type { UserPreferenceKey } from "../types/configuration.js";

/** 键 → 设置页里那一行的标题。 */
export const USER_PREFERENCE_LABELS: Record<UserPreferenceKey, string> = {
  language: "AI 回复语言",
  contextLength: "上下文长度",
  autoMemoryEnabled: "开启自动记忆",
  autoMemoryFrequency: "触发记忆提取会话轮次",
  enableReplCoreTools: "核心工具收进 REPL（Code Mode）",
  viewMode: "视图档位",
  prefersReducedMotion: "减少动效",
};

/** 把一次写盘载荷的键翻译成给人看的名字，供失败提示使用。 */
export function describeUserPreferencePatch(
  patch: Record<string, unknown>,
): string {
  const labels = Object.keys(patch)
    .filter((key) => patch[key] !== undefined)
    .map(
      (key) =>
        USER_PREFERENCE_LABELS[key as UserPreferenceKey] ??
        key,
    );
  return labels.length > 0 ? labels.join("、") : "设置";
}
