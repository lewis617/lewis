/**
 * 宿主面入口（desktop 主进程 / 外部宿主使用）。
 *
 * 只导出窄模块：常量、协议类型、消息窗口工具、错误处理、无闪窗 execFile
 * 与 daemon 客户端。用户设置的读写走 daemon RPC
 * （`getUserSettings` / `updateUserSettings`），宿主不需要也不应该把
 * settings.json 读写实现拉进来。不要从这里（或宿主代码里）导入 CLI 桶入口
 * `@lewis617/lewis`：那会把整套 agent 运行时与可选原生依赖拉进宿主进程。
 */
export * from "../core/constants/index.js";
export * from "../core/types/messageWindow.js";
export * from "../core/types/transcriptOutline.js";
export * from "../core/types/transcriptExport.js";
export * from "../core/utils/errorUtils.js";
export * from "../core/utils/execFileHidden.js";
export * from "../core/utils/messageWindow.js";
export * from "../stdio/protocol.js";
export * from "./client/daemonClient.js";
