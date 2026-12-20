/**
 * Webview dispatch group: panels.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";
import { PanelKind } from "../../menu";

export class PanelsDispatchDomain {
  async dispatchPanels(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // S1 local only: no ssh port forwarding. Return the original localhost
      // URL unchanged so the preview loads directly.
      case "desktopForwardPort": {
        this.postMessage({
          command: "desktopForwardPortResult",
          paneId: pid,
          requestId: msg.requestId,
          url: msg.url as string,
          originalUrl: msg.url as string,
        });
        break;
      }


      // Pane panel toggle state — drives the 面板 menu checkboxes.
      case "desktopPanelState": {
        this.panePanelState.set(pid, (msg.checked as PanelKind[]) ?? []);
        if (pid === this.focusedPaneId) this.emitPanelState();
        break;
      }


      case "desktopOpenPane":
        await this.handleOpenPane(
          msg.workdir as string,
          msg.sessionId as string,
          {
            insertionIndex: msg.insertionIndex,
            row: msg.row,
            newRow: msg.newRow,
          },
        );
        break;


      case "desktopClosePane":
        this.handleClosePane(msg.paneId as string);
        break;


      case "desktopFocusPane":
        this.handleFocusPane(msg.paneId as string);
        break;


      case "desktopMovePane":
        this.handleMovePane(msg.paneId as string, {
          toRow: msg.toRow,
          toIndex: msg.toIndex,
          newRow: msg.newRow,
        });
        break;


      case "desktopResizePanes":
        this.handleResizePanes(msg.widths, msg.row);
        break;


      case "desktopResizePaneRows":
        this.handleResizePaneRows(msg.heights);
        break;


      case "desktopPreviewState":
        // The preview pane reports its width (0 = closed) so the min-pane-width
        // gate can deduct it from the chat area.
        this.previewWidthPx =
          typeof msg.width === "number" && msg.width > 0 ? msg.width : 0;
        // 预览面板开合/调宽改变的是聊天区宽度，让位规则同样适用。
        this.reflowPanes();
        break;


      case "restoreSession":
        await this.handleRestoreSession(msg.sessionId as string);
        break;
      default:
        return false;
    }
    return true;
  }
}
