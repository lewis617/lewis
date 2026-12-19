import React from "react";
import { Box, Text } from "ink";
import { getAutoCompactThreshold } from "../core/index.js";

/**
 * The denominator of the CLI's context readout: the **auto-compaction
 * threshold**, not the raw window. The number that matters in one terminal line
 * is "how much room is left before compaction", not "how full is the window".
 *
 * Some host tests auto-mock the SDK barrel wholesale. Keep the wire helper
 * usable in that environment without changing production's shared formula.
 */
function autoCompactBase(
  contextWindow: number,
  maxOutputTokens: number,
): number {
  const calculatedThreshold = getAutoCompactThreshold(
    contextWindow,
    Number.isFinite(maxOutputTokens) && maxOutputTokens > 0
      ? maxOutputTokens
      : 32_000,
  );
  return Number.isFinite(calculatedThreshold) && calculatedThreshold > 0
    ? calculatedThreshold
    : contextWindow;
}

/**
 * What the CLI's token line shows: **percent left until auto-compaction**
 * (`N% until auto-compact`, and 0 becomes the literal `auto-compact next`).
 *
 * Same denominator as before (the threshold — see `autoCompactBase`), but the
 * direction is *remaining*, matching Claude Code's CLI: a bare `57% context`
 * reads as "57% of the window", which is the wrong denominator; naming the
 * event in the sentence removes that reading.
 *
 * 0 when the cap is unknown, so a caller that has one reads a number rather
 * than a special case — callers gate on the window themselves.
 */
function remainingPercentOf(
  tokens: number,
  contextWindow: number,
  maxOutputTokens = 32_000,
): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0;
  const base = autoCompactBase(contextWindow, maxOutputTokens);
  // Rounded in the remaining direction (as Claude Code does), not as
  // `100 - round(used)`: those two disagree by a point on exact `.5` totals.
  const left = Math.round(((base - tokens) / base) * 100);
  return Math.max(0, Math.min(100, left));
}

export interface NotificationsProps {
  latestTotalTokens?: number;
  contextWindow?: number;
  maxOutputTokens?: number;
  /**
   * 一次性中性提示（插件变更待应用 / 重载完成）。由宿主显式设置并在数秒后
   * 清除，不提供持久可见标识。多个来源共用这一个槽位：谁最后设置谁显示。
   */
  hint?: string | null;
  /**
   * 插件贴的持久状态（`$.ui.status(...)`）：`插件名: 文本`，多个用 ` · ` 并排，
   * 超出的收成 `+N`。由 `InputBox` 拼好传入。
   */
  modStatus?: string | null;
}

export const Notifications: React.FC<NotificationsProps> = ({
  latestTotalTokens = 0,
  contextWindow = 200000,
  maxOutputTokens = 32000,
  hint = null,
  modStatus = null,
}) => {
  // 剩余百分比（分母 = 自动压缩阈值，与图形界面的窗口分母不是一个口径 —— 见）。术语照抄 Claude Code 的 CLI：句子里带
  // 「until auto-compact」，用户不会把 76% 读成「窗口用了 76%」。
  const remaining =
    latestTotalTokens > 0 && contextWindow > 0
      ? remainingPercentOf(latestTotalTokens, contextWindow, maxOutputTokens)
      : undefined;

  // 颜色仍按「已用」分档（剩余 5% / 20% 即原 95% / 80%），水位语义不变。
  const usedPercent = remaining === undefined ? 0 : 100 - remaining;
  const contextColor =
    usedPercent > 95 ? "red" : usedPercent > 80 ? "yellow" : "gray";

  return (
    <Box gap={1}>
      {modStatus && <Text color="gray">{modStatus}</Text>}
      {hint && <Text color="gray">{hint}</Text>}
      {remaining !== undefined && (
        <Text color={contextColor}>
          {remaining > 0
            ? `${remaining}% until auto-compact`
            : "auto-compact next"}
        </Text>
      )}
    </Box>
  );
};
