/**
 * Webview dispatch group: config.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";
import { app } from "electron";
import { DesktopConfigData } from "../../configStore";

export class ConfigDispatchDomain {
  async dispatchConfig(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // -- configuration (FR-006) ------------------------------------------
      case "getConfiguration":
        // 展示值 = 桌面本地配置（模型/服务地址/桌面端设置）+ 用户偏好（语言/
        // 上下文长度/自动记忆，真源 = 会话所在进程的用户级 settings.json）。
        this.postMessage({
          command: "configurationResponse",
          configurationData: {
            ...this.cachedConfigurationData(),
            ...(await this.readUserPreferences(this.currentHost)),
          },
        });
        break;


      case "updateConfiguration":
        await this.handleUpdateConfiguration(
          msg.configurationData as DesktopConfigData,
        );
        break;


      // `/reload-plugins`：把磁盘上的插件状态就地换装进 CLI 进程内的全部 live
      // 会话，不重建会话、不打断正在生成的回合（spec「插件变更的就地重载」）。
      case "reloadPlugins":
        await this.handleReloadPlugins();
        break;


      case "setThemeSource":
        // 设置页「全局设置」主题选择（跟随系统/浅色/深色，仅桌面端有 UI）。
        this.handleSetThemeSource(msg.source as string);
        break;


      // -- status / updates (FR-009/010) -------------------------------------
      case "getStatus": {
        const paneAgent = this.agentForPane(pid);
        this.postMessage({
          command: "statusResponse",
          version: app.getVersion(),
          sessionId: paneAgent?.sessionId ?? "",
          // Report the session's workspace root, not the subdir the agent
          // bash-cd'd into — the workdir shown must match what @file searches
          // and the diff panel measure, not the agent's transient cwd.
          workdir:
            (paneAgent ? this.workspaceRootOf(paneAgent) : undefined) ??
            paneAgent?.currentWorkdir ??
            this.workdir ??
            "",
          configurationData: this.cachedConfigurationData(),
        });
        break;
      }


      case "setNotificationSettings":
        // 设置页「桌面端设置」「系统通知」分组：三类等级 + 提示音（仅桌面端 UI）。
        this.handleSetNotificationSettings(msg);
        break;


      case "setKeepAwakeSettings":
        // 设置页「桌面端设置」「保持电脑唤醒」三行（仅桌面端 UI）。
        this.handleSetKeepAwakeSettings(msg);
        break;


      // -- AGENTS.md (memory files) -------------------------------------------
      case "getAgentsContent":
        await this.handleGetAgentsContent(
          pid,
          msg.scope as "user" | "project" | "local",
        );
        break;


      case "setAgentsContent":
        await this.handleSetAgentsContent(
          pid,
          msg.scope as "user" | "project" | "local",
          msg.content as string,
          // 三态：字符串 = 编辑时读到的内容 hash；`null` = 编辑时文件还不存在；
          // 属性缺失 = 不校验（老 webview）。
          msg.expectedHash as string | null | undefined,
        );
        break;
      default:
        return false;
    }
    return true;
  }
}
