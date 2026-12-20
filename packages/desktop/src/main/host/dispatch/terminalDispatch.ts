/**
 * Webview dispatch group: terminal.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";

export class TerminalDispatchDomain {
  async dispatchTerminal(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // -- terminal panel ---------------------------------------------------
      case "desktopTerminalCreate": {
        const paneAgent = this.agentForPane(pid);
        const cwd = paneAgent?.currentWorkdir ?? this.workdir;
        if (!cwd) {
          this.postMessage({
            command: "desktopTerminalExit",
            termId: msg.termId,
            error: "无法确定终端工作目录",
          });
          break;
        }
        await this.terminalManager.create(
          msg.termId as string,
          cwd,
          (msg.cols as number) || 80,
          (msg.rows as number) || 24,
          pid,
          this.hostForAgent(paneAgent),
        );
        break;
      }


      case "desktopTerminalInput":
        this.terminalManager.write(msg.termId as string, msg.data as string);
        break;


      case "desktopTerminalResize":
        this.terminalManager.resize(
          msg.termId as string,
          msg.cols as number,
          msg.rows as number,
        );
        break;


      case "desktopTerminalKill":
        this.terminalManager.kill(msg.termId as string);
        break;
      default:
        return false;
    }
    return true;
  }
}
