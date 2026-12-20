/**
 * Webview dispatch group: files.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";

export class FilesDispatchDomain {
  async dispatchFiles(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // -- file panel: paths clicked in messages open here, not the OS ----------
      case "openFile":
        await this.handleFilePanelOpen(
          pid,
          msg.path as string,
          msg.startLine as number | undefined,
          msg.endLine as number | undefined,
        );
        break;


      case "previewImage":
        // Remote images render inline in the panel as base64; local ones too.
        await this.handleFilePanelOpen(pid, msg.path as string);
        break;


      // One level of the file panel's directory tree (desktop only — the panel
      // has no plugin-host counterpart).
      case "desktopListDirectory":
        await this.handleFilePanelListDir(pid, msg.path as string);
        break;


      // Save a draft from the file panel's edit mode (desktop only; the panel is
      // a desktop-only surface, so this command has no plugin-host router counterpart).
      case "desktopSaveFile":
        await this.handleFilePanelSave(
          pid,
          msg.path as string,
          msg.content as string,
          msg.contentHash as string,
          msg.requestId as string,
        );
        break;


      // Local .html paths clicked in messages preview instead of opening as
      // source (spec: desktop-preview.md「本地 HTML 文件预览」). Reply carries
      // the loopback URL to load, or an error → the webview falls back to the
      // file panel.
      case "desktopPreviewFile":
        await this.handlePreviewFile(
          pid,
          msg.path as string,
          msg.requestId as string,
        );
        break;


      case "desktopPreviewFileRelease":
        if (typeof msg.path === "string") {
          this.htmlPreviewServer.release(pid, msg.path);
        }
        break;


      // 预览面板的「查看源码」：面板要的是**文本**（不是转发后的 URL），复刻
      // 文件面板那条读路径（spec desktop-preview.md「HTML 预览的源码视图」）。
      case "desktopPreviewSource":
        await this.handlePreviewSourceFile(
          pid,
          msg.path as string,
          msg.requestId as string,
        );
        break;
      default:
        return false;
    }
    return true;
  }
}
