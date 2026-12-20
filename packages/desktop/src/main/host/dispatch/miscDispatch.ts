/**
 * Webview dispatch group: misc.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";
import { shell } from "electron";
import { ToastAction } from "../../types/webview";

export class MiscDispatchDomain {
  async dispatchMisc(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // Leave the panel and open in the OS default app (local sessions only).
      case "desktopOpenFileExternal":
        await this.handleOpenPath(msg.path as string, this.hostForPane(pid));
        break;


      case "openExternal": {
        const url = msg.url as string;
        // MCP 授权页（设置页那一行带 `kind: "mcp-auth"` 的打开请求）：本地会话
        // 的回调监听在本机 127.0.0.1，直接交给系统浏览器；S5 恢复远端后再接入
        // 端口转发。
        if (msg.kind === "mcp-auth" && typeof url === "string") {
          // 同样的 scheme 门禁，别让这条分支成为绕过白名单的第二条打开路径。
          if (!/^https?:/.test(url)) {
            console.warn(
              "[DesktopHost] Refused to open MCP authorization URL with unexpected scheme:",
              url,
            );
            this.reportExternalOpenFailure("链接无效");
            break;
          }
          await this.openMcpAuthorizationUrl(
            pid,
            url,
            typeof msg.serverName === "string" ? msg.serverName : undefined,
          );
          break;
        }
        if (url && /^(https?|mailto):/.test(url)) {
          try {
            await shell.openExternal(url);
          } catch (error) {
            this.reportExternalOpenFailure(error);
          }
        } else {
          console.warn(
            "[DesktopHost] Refused to open external URL with unexpected scheme:",
            url,
          );
          this.reportExternalOpenFailure("链接无效");
        }
        break;
      }


      case "toastAction":
        this.handleToastAction(msg.action as ToastAction);
        break;


      case "showError":
        console.error("[DesktopHost] Webview error:", msg.message);
        this.pushSystemMessage(`${msg.message as string}`);
        break;


      case "updateInputContent": {
        // The webview tags every update with the session its input belonged to
        // at edit time, so a debounced save arriving after the pane switched
        // sessions still lands on the right conversation (scenario 12). Untagged
        // messages (session-less hosts) fall back to the pane's current session.
        const sessionId = msg.sessionId as string | undefined;
        if (sessionId) {
          this.inputDrafts.set(
            `session:${sessionId}`,
            (msg.content as string) ?? "",
          );
        } else {
          this.inputDrafts.set(
            this.draftKeyForPane(pid),
            (msg.content as string) ?? "",
          );
        }
        break;
      }


      case "requestSlashCommands":
        await this.handleSlashCommandsRequest(msg.filterText as string, pid);
        break;


      case "planCommand":
        await this.handlePlanCommand(msg.args as string | undefined, pid);
        break;
      default:
        return false;
    }
    return true;
  }
}
