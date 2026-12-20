/**
 * Startup-stage display text for the desktop host.
 *
 * The upstream SDK exported this table from its host surface; lewis keeps the
 * host bundle narrow, so the (small, pure) mapping lives here. `syncingCli`
 * is retained even though the desktop no longer copies a bundled CLI, because
 * the daemon may still emit the stage on first provision.
 */
import type { StartupStage } from "@lewis617/lewis/host";

export function startupStageText(
  stage: StartupStage,
  target?: string,
): string {
  switch (stage) {
    case "connecting":
      return target ? `正在连接 ${target}…` : "正在连接主机…";
    case "checkingEnvironment":
      return "正在检查远端环境…";
    case "downloadingRuntime":
      return "正在下载 Node.js 运行时（约 50 MB）…";
    case "installingRuntime":
      return "正在安装 Node.js 运行时…";
    case "syncingCli":
      return "正在同步 Lewis CLI…";
    case "downloadingToolDeps":
      return "正在下载工具依赖（搜索与图片处理）…";
    case "startingSession":
      return "正在启动会话…";
  }
}
