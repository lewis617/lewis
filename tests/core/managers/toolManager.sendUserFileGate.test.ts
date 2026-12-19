import { describe, it, expect } from "vitest";
import { ToolManager } from "@core/managers/toolManager.js";
import type { McpManager } from "@core/managers/mcpManager.js";
import { Container } from "@core/utils/container.js";
import { SEND_USER_FILE_TOOL_NAME } from "@core/constants/tools.js";

/**
 * `SendUserFile` 的声明闸：工具**常驻注册表**但从不声明——本仓库没有能渲染
 * 交付卡片的表面。注册表里拿掉会让历史转录里的调用变成 `Tool not found`，
 * 所以注册与声明必须分开验。
 */
function makeToolManager(): ToolManager {
  const container = new Container();
  container.register("McpManager", {
    isMcpTool: () => false,
    executeMcpToolByRegistry: () => Promise.resolve(),
    getAllConnectedTools: () => [],
    getToolsConfig: () => [],
    getMcpToolsConfig: () => [],
    getMcpToolPlugins: () => [],
    getMcpToolOutputSchemas: () => ({}),
  } as unknown as McpManager);
  const toolManager = new ToolManager({ container });
  toolManager.initializeBuiltInTools();
  return toolManager;
}

function declared(toolManager: ToolManager): string[] {
  return toolManager.getToolsConfig().map((tool) => tool.function.name);
}

function registered(toolManager: ToolManager): string[] {
  return toolManager.list().map((tool) => tool.name);
}

describe("SendUserFile stays registered but is never declared", () => {
  it("withholds it from the declared list", () => {
    expect(declared(makeToolManager())).not.toContain(SEND_USER_FILE_TOOL_NAME);
  });

  it("keeps it in the registry so a replayed call still resolves", () => {
    expect(registered(makeToolManager())).toContain(SEND_USER_FILE_TOOL_NAME);
  });
});
