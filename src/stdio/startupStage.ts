/**
 * 首次启动的进度上报（spec `ui/stdio-transport.md`「首次启动的进度文案」）。
 *
 * 走的是同一条 stdout 上的 JSON-RPC 通知通道（一条一行），只是没有 `sessionId`
 * ——这些阶段发生在任何会话存在之前。客户端侧 `NotificationRouter` 的全局处理器
 * 收下它，用于显示启动文案。
 *
 * **旁路**：通知发不出去（stdout 已关、客户端已经退出）不是启动错误，写失败一律
 * 吞掉；上报也不参与任何完成条件，没有客户端消费时启动照旧。
 */

import type { StartupStage } from "../core/index.js";

export function reportStartupStage(stage: StartupStage): void {
  try {
    process.stdout.write(
      `${JSON.stringify({ method: "startupStage", params: { stage } })}\n`,
    );
  } catch {
    // 见文件头：上报失败不影响启动。
  }
}
