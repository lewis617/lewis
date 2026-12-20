/**
 * Webview dispatch group: mcp.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";

export class McpDispatchDomain {
  async dispatchMcp(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // -- MCP --------------------------------------------------------------------
      case "getMcpServers": {
        const paneAgent = this.agentForPane(pid);
        const servers = paneAgent ? await paneAgent.getMcpServers() : [];
        // 带上这份列表的**归属会话**（spec desktop/desktop-session-rail.md 场景
        // 27–29）：webview 按会话存、渲染期只读当前会话那一格。数据与身份同源
        // （都取自 paneAgent），所以这条回包即使晚到也不会被错标成新会话的。
        this.postMessage({
          command: "mcpServersResponse",
          paneId: pid,
          ...(paneAgent?.sessionId ? { sessionId: paneAgent.sessionId } : {}),
          servers,
        });
        break;
      }


      case "getSubagentConfigurations": {
        const paneAgent = this.agentForPane(pid);
        const configurations = paneAgent
          ? await paneAgent.getSubagentConfigurations()
          : [];
        this.postMessage({
          command: "subagentConfigurationsResponse",
          paneId: pid,
          configurations,
        });
        break;
      }


      case "getSkillMetadata": {
        const paneAgent = this.agentForPane(pid);
        const skills = paneAgent ? await paneAgent.getSkillMetadata() : [];
        this.postMessage({
          command: "skillMetadataResponse",
          paneId: pid,
          skills,
        });
        break;
      }


      // `/context` 面板（spec commands/context-command.md）：转发该 pane 自己
      // agent 算出的构成。失败回 error —— 空数据会把 0% 画成「你的上下文是空
      // 的」，而真实原因是这次 RPC 没成。
      case "getContextBreakdown": {
        const requestId = (msg.requestId as string) ?? "";
        try {
          const paneAgent = this.agentForPane(pid);
          if (!paneAgent) throw new Error("No active session");
          this.postMessage({
            command: "contextBreakdownResponse",
            paneId: pid,
            requestId,
            breakdown: await paneAgent.getContextBreakdown(),
          });
        } catch (error) {
          this.postMessage({
            command: "contextBreakdownResponse",
            paneId: pid,
            requestId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        break;
      }


      case "connectMcpServer":
        try {
          await this.agentForPane(pid)?.connectMcpServer(
            msg.serverName as string,
          );
        } catch (error) {
          this.showToast({
            type: "error",
            message: `连接 MCP 服务器失败: ${error}`,
          });
        }
        break;


      case "disconnectMcpServer":
        try {
          await this.agentForPane(pid)?.disconnectMcpServer(
            msg.serverName as string,
          );
          // 断开后刷新服务器列表（与 removeMcpServer 同款）：SDK
          // onMcpServersChange 推送可能因提前返回/异常而不发生，刷新保证
          // webview 的「断开中…」进行态必有确定结果，不会无限卡住。
          const paneAgent = this.agentForPane(pid);
          const servers = paneAgent ? await paneAgent.getMcpServers() : [];
          this.postMessage({
            command: "mcpServersResponse",
            paneId: pid,
            servers,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `断开 MCP 服务器失败: ${error}`,
          });
        }
        break;


      case "getMcpConfigPaths": {
        const paths = await this.agentForPane(pid)?.getMcpConfigPaths();
        this.postMessage({
          command: "mcpConfigPathsResponse",
          paneId: pid,
          userPath: paths?.userPath ?? null,
          projectPath: paths?.projectPath ?? null,
        });
        break;
      }


      // 授权交互（spec ecosystem/mcp.md「远程 MCP 服务器的 OAuth 授权」场景
      // 28）：粘贴回调 / 重新授权 / 清除授权。三条都落在该 pane 自己的 agent 上
      // ——回调端口属于它，另起一个 McpOAuthService 会拿不到任何待完成的授权。
      case "mcpCompleteAuth": {
        const authAgent = this.agentForPane(pid);
        if (!authAgent) {
          this.showToast({
            type: "error",
            message: "完成授权失败: 智能体未初始化",
          });
          break;
        }
        try {
          const result = await authAgent.completeMcpAuthorization(
            msg.serverName as string,
            msg.value as string,
          );
          if (!result.ok && result.error) {
            this.showToast({
              type: "error",
              message: `授权未完成：${result.error}`,
            });
          }
          const servers = await authAgent.getMcpServers();
          this.postMessage({
            command: "mcpServersResponse",
            paneId: pid,
            servers,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `完成授权失败: ${error}`,
          });
        }
        break;
      }


      case "mcpReauthorize": {
        const reauthAgent = this.agentForPane(pid);
        if (!reauthAgent) {
          this.showToast({
            type: "error",
            message: "重新授权失败: 智能体未初始化",
          });
          break;
        }
        try {
          await reauthAgent.reauthorizeMcpServer(msg.serverName as string);
          const servers = await reauthAgent.getMcpServers();
          this.postMessage({
            command: "mcpServersResponse",
            paneId: pid,
            servers,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `重新授权失败: ${error}`,
          });
        }
        break;
      }


      case "mcpClearAuth": {
        const clearAgent = this.agentForPane(pid);
        if (!clearAgent) {
          this.showToast({
            type: "error",
            message: "清除授权失败: 智能体未初始化",
          });
          break;
        }
        try {
          const result = await clearAgent.clearMcpAuthorization(
            msg.serverName as string,
          );
          // 只有授权服务器确认过的撤销才能说「已撤销」；否则这是一句本机事实
          // （见 McpManager.clearAuthorization 与 RFC 7009）。
          this.showToast({
            type: result.ok ? "success" : "error",
            message: !result.ok
              ? `清除授权失败：${result.error ?? "未知错误"}`
              : result.revoked
                ? `已清除 MCP 服务器「${msg.serverName}」的授权，并在授权服务器上撤销了它`
                : (result.note ??
                  `已清除 MCP 服务器「${msg.serverName}」在本机的授权凭据`),
          });
          const servers = await clearAgent.getMcpServers();
          this.postMessage({
            command: "mcpServersResponse",
            paneId: pid,
            servers,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `清除授权失败: ${error}`,
          });
        }
        break;
      }


      case "removeMcpServer": {
        const removeAgent = this.agentForPane(pid);
        if (!removeAgent) {
          this.showToast({
            type: "error",
            message: "移除 MCP 服务器失败: 智能体未初始化",
          });
          break;
        }
        try {
          await removeAgent.removeMcpServer(
            msg.scope as "user" | "project",
            msg.serverName as string,
          );
          // 删除成功经全局 toast 提示（spec「设置页反馈语义」）
          this.showToast({
            type: "success",
            message: `已移除 MCP 服务器「${msg.serverName}」`,
          });
          // 删除后刷新服务器列表
          const servers = await removeAgent.getMcpServers();
          this.postMessage({
            command: "mcpServersResponse",
            paneId: pid,
            servers,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `移除 MCP 服务器失败: ${error}`,
          });
        }
        break;
      }


      case "deleteSkill": {
        const deleteAgent = this.agentForPane(pid);
        if (!deleteAgent) {
          this.showToast({
            type: "error",
            message: "删除技能失败: 智能体未初始化",
          });
          break;
        }
        try {
          await deleteAgent.deleteSkill(msg.name as string);
          // 删除成功经全局 toast 提示（spec「设置页反馈语义」）
          this.showToast({
            type: "success",
            message: `已删除技能「${msg.name}」`,
          });
          // 删除后刷新技能列表
          const skills = await deleteAgent.getSkillMetadata();
          this.postMessage({
            command: "skillMetadataResponse",
            paneId: pid,
            skills,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `删除技能失败: ${error}`,
          });
        }
        break;
      }


      case "deleteSubagent": {
        const deleteAgent2 = this.agentForPane(pid);
        if (!deleteAgent2) {
          this.showToast({
            type: "error",
            message: "删除子代理失败: 智能体未初始化",
          });
          break;
        }
        try {
          await deleteAgent2.deleteSubagent(msg.name as string);
          // 删除成功经全局 toast 提示（spec「设置页反馈语义」）
          this.showToast({
            type: "success",
            message: `已删除子代理「${msg.name}」`,
          });
          const configurations = await deleteAgent2.getSubagentConfigurations();
          this.postMessage({
            command: "subagentConfigurationsResponse",
            paneId: pid,
            configurations,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `删除子代理失败: ${error}`,
          });
        }
        break;
      }


      case "getHooksByScope": {
        const paneAgent4 = this.agentForPane(pid);
        const result = paneAgent4
          ? await paneAgent4.getHooksByScope(
              msg.scope as "user" | "project" | "plugin",
            )
          : { hooks: {}, configPath: null };
        this.postMessage({
          command: "hooksResponse",
          paneId: pid,
          // 归属键：请求 scope 恒回带（webview 切 Tab 过期即弃）
          scope: msg.scope as "user" | "project" | "plugin",
          hooks: result.hooks,
          // 钩子所在 settings.json 的绝对路径（文件面板「编辑」打开文件用；
          // 由 CLI 侧解析，远端会话亦为远端绝对路径）
          configPath: result.configPath,
        });
        break;
      }


      case "deleteHook": {
        const deleteHookAgent = this.agentForPane(pid);
        if (!deleteHookAgent) {
          this.showToast({
            type: "error",
            message: "删除钩子失败: 智能体未初始化",
          });
          break;
        }
        try {
          await deleteHookAgent.deleteHook(
            msg.scope as "user" | "project",
            msg.hookName as string,
          );
          // 删除成功经全局 toast 提示（spec「设置页反馈语义」）
          this.showToast({
            type: "success",
            message: `已删除钩子「${msg.hookName}」`,
          });
          const refreshed = await deleteHookAgent.getHooksByScope(
            msg.scope as "user" | "project",
          );
          this.postMessage({
            command: "hooksResponse",
            paneId: pid,
            // 归属键：请求 scope 恒回带（同 getHooksByScope）
            scope: msg.scope as "user" | "project" | "plugin",
            hooks: refreshed.hooks,
            configPath: refreshed.configPath,
          });
        } catch (error) {
          this.showToast({
            type: "error",
            message: `删除钩子失败: ${error}`,
          });
        }
        break;
      }
      default:
        return false;
    }
    return true;
  }
}
