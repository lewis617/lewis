/**
 * Webview dispatch group: plugins.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";
import { Scope } from "@lewis617/lewis/host";

export class PluginsDispatchDomain {
  async dispatchPlugins(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // -- plugins / marketplace ---------------------------------------------------
      case "listPlugins":
        await this.handleListPlugins();
        break;


      case "installPlugin":
        await this.handlePluginMutation("installPlugin", {
          pluginId: msg.pluginId,
          scope: msg.scope as Scope | undefined,
        });
        break;


      case "enablePlugin":
        await this.handlePluginMutation("enablePlugin", {
          pluginId: msg.pluginId,
          scope: msg.scope as Scope | undefined,
        });
        break;


      case "disablePlugin":
        await this.handlePluginMutation("disablePlugin", {
          pluginId: msg.pluginId,
          scope: msg.scope as Scope | undefined,
        });
        break;


      case "getProjectSettings":
        await this.handleGetProjectSettings(pid);
        break;


      case "getHooksConfig":
        await this.handleGetHooksConfig(pid, msg.scope as string | undefined);
        break;


      case "getMcpConfig":
        await this.handleGetMcpConfig(pid, msg.scope as string | undefined);
        break;


      case "setBuiltinPluginEnabled":
        await this.handleSetBuiltinPluginEnabled(
          pid,
          msg.pluginId as string,
          msg.enabled as boolean,
          msg.scope as Scope | undefined,
        );
        break;


      // 卸载只作用于指定作用域（spec plugin A-015）；scope 缺省时由 SDK 按
      // 当前 workdir 探测生效作用域。
      case "uninstallPlugin":
        await this.handlePluginMutation("uninstallPlugin", {
          pluginId: msg.pluginId,
          scope: msg.scope,
        });
        break;


      case "updatePlugin":
        await this.handlePluginMutation("updatePlugin", {
          pluginId: msg.pluginId,
        });
        break;


      // 设置页插件市场「新建市场 → 本地路径」的系统目录选择器（无副作用，
      // 只把用户选中的路径回给 webview，由 webview 再发 addMarketplace）。
      case "selectPluginMarketFolder":
        await this.handleSelectPluginMarketFolder(msg.requestId as string);
        break;


      case "listMarketplaces":
        await this.handleListMarketplaces();
        break;


      // 打开设置页插件市场视图：后台刷新各市场检出（不升级插件）。
      case "refreshMarketplaces":
        await this.handleRefreshMarketplaces();
        break;


      case "addMarketplace":
        await this.handleMarketplaceMutation("addMarketplace", {
          input: msg.input,
        });
        break;


      case "removeMarketplace":
        await this.handleMarketplaceMutation("removeMarketplace", {
          name: msg.name,
        });
        break;


      case "updateMarketplace":
        await this.handleUpdateMarketplace(msg.name as string | undefined);
        break;
      default:
        return false;
    }
    return true;
  }
}
