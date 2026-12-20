/**
 * Webview dispatch group: devServers.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";
import { DevServerCandidate } from "../../types/webview";
import { readDevServersConfig } from "../../devServers/launchConfig";
import { discoverDevServers } from "../../devServers/discovery";
import { hostLog } from "../../hostLog";

export class DevserversDispatchDomain {
  async dispatchDevservers(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {

      // -- dev servers (spec desktop/desktop-dev-servers.md) -------------
      // 全部 `desktop*` 前缀：契约审计判为桌面专属，插件端两套 switch 不必登记。
      // webview 每次带上自己的**会话工作根**（不是会随 `cd` 漂的 workdir），宿主
      // 只做归一 + 转发，不维护 pane→目录的反查表。
      case "desktopDevServersSync": {
        const workdir = this.devServerWorkdirOf(msg.workdir);
        if (workdir !== undefined) await this.refreshDevServers(workdir);
        break;
      }


      case "desktopDevServersDiscover": {
        const workdir = this.devServerWorkdirOf(msg.workdir);
        let candidates: DevServerCandidate[] = [];
        let unavailableCount = 0;
        if (workdir !== undefined) {
          try {
            candidates = await discoverDevServers(workdir);
            // 现有配置文件里被跳过的坏条目数：空页发现区也要如实提示，否则用户
            // 会以为「没扫到」而不是「写了但写坏了」。
            const snapshot = await readDevServersConfig(workdir);
            unavailableCount = snapshot.unavailableCount;
            this.devServerUnavailable.set(workdir, unavailableCount);
            this.watchDevServerConfig(workdir);
          } catch (error) {
            hostLog.warn("[desktop] dev servers discover failed:", error);
          }
        }
        this.postMessage({
          command: "desktopDevServersDiscoverResult",
          paneId: pid,
          requestId: msg.requestId,
          candidates,
          unavailableCount,
        });
        break;
      }


      case "desktopDevServerAdd":
        await this.handleDevServerAdd(
          this.devServerWorkdirOf(msg.workdir),
          msg.candidate as DevServerCandidate | undefined,
          pid,
          msg.requestId as string,
        );
        break;


      case "desktopDevServerStart": {
        const workdir = this.devServerWorkdirOf(msg.workdir);
        const name = msg.name as string;
        const result =
          workdir === undefined
            ? { ok: false, error: "缺少工作根" }
            : await this.devServers.start(workdir, name);
        this.postMessage({
          command: "desktopDevServerStartResult",
          paneId: pid,
          requestId: msg.requestId,
          name,
          ...result,
        });
        break;
      }


      case "desktopDevServerStop": {
        const id = msg.id as string;
        const result = await this.devServers.stop(id);
        this.postMessage({
          command: "desktopDevServerStopResult",
          paneId: pid,
          requestId: msg.requestId,
          id,
          ...result,
        });
        break;
      }


      case "desktopDevServerStopAll": {
        const workdir = this.devServerWorkdirOf(msg.workdir);
        const result =
          workdir === undefined
            ? { ok: false, error: "缺少工作根" }
            : await this.devServers.stopAll(workdir);
        this.postMessage({
          command: "desktopDevServerStopAllResult",
          paneId: pid,
          requestId: msg.requestId,
          ...result,
        });
        break;
      }


      case "desktopDevServerLogs": {
        // 打开日志区时补的那份历史：整份替换（这里给的就是当前环形缓冲）。
        const serverId = msg.id as string;
        this.postMessage({
          command: "desktopDevServerLogsResult",
          paneId: pid,
          requestId: msg.requestId,
          serverId,
          lines: this.devServers.logs(serverId),
        });
        break;
      }
      default:
        return false;
    }
    return true;
  }
}
