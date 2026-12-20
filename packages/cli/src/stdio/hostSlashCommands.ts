import type { SlashCommandInfo } from "../core/index.js";

export type HostSurface = "desktop" | "vscode" | "jetbrains";

type Surfaces = readonly HostSurface[];

interface HostSlashCommandSpec {
  id: string;
  description: string;
  runOnSelect?: boolean;
  argumentHint?: string;
  surfaces: Surfaces;
}

const GUIS: Surfaces = ["desktop", "vscode", "jetbrains"];
const ALL: Surfaces = GUIS;

/**
 * Host-local slash commands: actions the front end handles itself (settings,
 * panels, dialogs). They are not registered with the SDK, so they are appended
 * by `getSlashCommands` for the requesting surface.
 */
export const HOST_SLASH_COMMANDS: readonly HostSlashCommandSpec[] = [
  { id: "config", description: "打开配置设置", runOnSelect: true, surfaces: ["desktop", "vscode"] },
  { id: "plugin", description: "打开插件市场", runOnSelect: true, surfaces: GUIS },
  { id: "reload-plugins", description: "就地重载插件（不重启对话）", runOnSelect: true, surfaces: GUIS },
  { id: "mcp", description: "打开 MCP 服务器管理", runOnSelect: true, surfaces: GUIS },
  { id: "memory", description: "编辑记忆文件（AGENTS.md）", runOnSelect: true, surfaces: GUIS },
  { id: "status", description: "查看当前状态", runOnSelect: true, surfaces: ALL },
  { id: "context", description: "查看上下文窗口的构成", runOnSelect: true, surfaces: ALL },
  { id: "clear", description: "清除对话历史并重置会话", runOnSelect: true, surfaces: ["vscode", "jetbrains"] },
  { id: "compact", description: "手动压缩对话历史", runOnSelect: true, surfaces: ALL },
  { id: "tasks", description: "查看后台任务", runOnSelect: true, surfaces: ALL },
  { id: "diff", description: "查看工作区改动", runOnSelect: true, surfaces: ["desktop"] },
  { id: "export", description: "导出当前会话的转录", runOnSelect: true, surfaces: ["desktop"] },
  { id: "workflows", description: "在后台任务里查看工作流运行", runOnSelect: true, surfaces: ALL },
  { id: "agents", description: "查看可用 agents", runOnSelect: true, surfaces: GUIS },
  { id: "skills", description: "查看可用技能", runOnSelect: true, surfaces: GUIS },
  { id: "hooks", description: "查看已配置钩子", runOnSelect: true, surfaces: GUIS },
  { id: "rewind", description: "回退到之前的用户消息", runOnSelect: true, surfaces: ALL },
  { id: "branch", description: "复制整段对话到一条新会话并切过去", runOnSelect: true, surfaces: ALL },
  { id: "resume", description: "恢复历史对话", runOnSelect: true, surfaces: ALL },
  { id: "btw", description: "旁路提问（不进入聊天记录）", argumentHint: "[你的问题]", surfaces: ALL },
  { id: "plan", description: "启用规划模式或查看当前方案", runOnSelect: true, surfaces: GUIS },
  { id: "focus", description: "切换聚焦视图（只对当前对话生效）", runOnSelect: true, surfaces: ALL, argumentHint: "[on|off]" },
];

export function hostSlashCommandsFor(surface: HostSurface): SlashCommandInfo[] {
  return HOST_SLASH_COMMANDS.filter((command) =>
    command.surfaces.includes(surface),
  ).map((command) => ({
    id: command.id,
    name: command.id,
    description: command.description,
    ...(command.runOnSelect ? { runOnSelect: true } : {}),
    ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
  }));
}

export function toSlashCommandInfo(command: {
  id: string;
  name: string;
  description: string;
  skillSource?: SlashCommandInfo["skillSource"];
  argumentHint?: string;
}): SlashCommandInfo {
  return {
    id: command.id,
    name: command.name,
    description: command.description,
    ...(command.skillSource ? { skillSource: command.skillSource } : {}),
    ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
  };
}

export function parseHostSurface(value: unknown): HostSurface | undefined {
  return value === "desktop" || value === "vscode" || value === "jetbrains"
    ? value
    : undefined;
}
