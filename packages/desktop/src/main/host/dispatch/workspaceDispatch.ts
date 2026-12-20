/**
 * Webview dispatch group: workspace.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";
import type { SshConnectionInput } from "../../sshHosts";

export class WorkspaceDispatchDomain {
  async dispatchWorkspace(this: DesktopHost, msg: Record<string, unknown>, _pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // -- desktop lifecycle & workdir management (FR-001/002/003) -----
      case "desktopReady":
        // The welcome / empty state lives inside the split layout now (spec
        // desktop-split-pane.md「启动即单个分屏」) — push the single unbound pane
        // first so the webview never renders the pre-pane layout, then report
        // the workdir (per-launch only, never persisted — a fresh launch always
        // starts at the placeholder until the user picks a directory).
        this.pushPanes();
        this.sendWorkdirState();
        break;


      case "desktopSelectWorkdir":
        await this.handleSelectWorkdir();
        break;


      case "desktopSelectHost":
        await this.handleSelectHost(msg.host as string);
        break;


      case "desktopSaveSshConnection":
        await this.handleSaveSshConnection(
          (msg.input ?? {}) as SshConnectionInput,
          msg.requestId as string,
        );
        break;


      case "desktopDeleteSshConnection":
        await this.handleDeleteSshConnection(
          msg.id as string,
          msg.requestId as string,
        );
        break;


      case "desktopRestartDaemon":
        // User-requested local daemon restart from the webview command palette.
        await this.handleRestartDaemon();
        break;


      case "desktopShowHint":
        // Webview-side local validations (pane/panel min-size refusals, preview
        // URL checks) route through the same global toast so desktop hints share
        // one presentation with host failures instead of a second hint style.
        this.showToast({ message: msg.text as string, type: "info" });
        break;


      case "desktopSelectRemotePath":
        await this.handleSelectRemotePath(
          msg.host as string,
          msg.path as string,
        );
        break;


      case "desktopListRemoteDir":
        await this.handleListRemoteDir(
          msg.host as string,
          msg.path as string,
          msg.requestId as string,
        );
        break;


      case "desktopSelectRecentWorkdir":
        await this.handleSelectRecentWorkdir(
          msg.path as string,
          msg.host as string | undefined,
        );
        break;


      case "desktopRemoveRecentWorkdir":
        await this.forgetRecentDir(
          (msg.host as string) ?? this.currentHost,
          msg.path as string,
        );
        break;
      default:
        return false;
    }
    return true;
  }
}
