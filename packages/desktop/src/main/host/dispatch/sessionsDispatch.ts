/**
 * Webview dispatch group: sessions.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";

export class SessionsDispatchDomain {
  async dispatchSessions(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // -- sessions -------------------------------------------------------
      case "desktopDeleteSession":
        await this.handleDeleteSession(msg.sessionId as string);
        break;


      // 「换文件夹继续」：会话所属目录没了之后，把它搬到用户新选的文件夹继续
      // （spec desktop-sessions.md「会话目录缺失后的恢复（换文件夹继续）」）。
      // 不传 workdir 时宿主自己弹目录选择框。
      case "desktopRelocateSession":
        await this.handleRelocateSession(
          msg.sessionId as string,
          msg.workdir as string | undefined,
        );
        break;


      case "renameSession":
        await this.handleRenameSession(
          msg.sessionId as string,
          msg.title as string,
          msg.requestId as string,
        );
        break;


      // `/resume`: list this conversation's host's on-disk sessions (all
      // projects, including ones this app never created) and switch to one.
      case "desktopListResumeSessions":
        await this.handleListResumeSessions(msg.requestId as string, pid);
        break;


      case "desktopResumeSession":
        await this.handleResumeDiskSession(
          msg.sessionId as string,
          msg.workdir as string,
          pid,
        );
        break;


      case "desktopGetWorktreeChanges":
        await this.handleGetWorktreeChanges(
          msg.sessionId as string,
          msg.requestId as string,
        );
        break;


      // 导出会话转录（spec commands/export-command.md「桌面端」）：保存对话框 +
      // 归档都在这里做，正文与原始字节由拥有转录的那个 daemon session
      // 经 RPC 回给主进程 —— 远端会话的转录在远端盘上，主进程读不到。
      case "desktopExportSessionTranscript":
        await this.handleExportSessionTranscript(pid);
        break;


      case "desktopCreateWorktree":
        await this.handleCreateWorktree(
          msg.workdir as string,
          msg.baseBranch as string | undefined,
          msg.name as string | undefined,
          msg.text as string | undefined,
          msg.images as Array<{ data: string; mediaType: string }> | undefined,
          msg.host as string | undefined,
          pid,
        );
        break;


      case "desktopListGitBranches":
        await this.handleListGitBranches(
          msg.workdir as string,
          msg.paneId as string | undefined,
          msg.host as string | undefined,
        );
        break;


      // Read-only workspace diff for the diff panel. Answered by the CLI on
      // the host that owns the repository — the same RPC the other git
      // queries use, so a remote session does the work in its remote daemon
      // instead of the desktop shelling out over ssh once per git command and
      // once per changed file (spec desktop-remote.md scenario 14).
      case "desktopGetWorkspaceDiff": {
        const paneAgent = this.agentForPane(pid);
        const host = this.hostForAgent(paneAgent);
        // The session's workspace root, not its live cwd: a bash `cd` must not
        // re-point the panel at another repository (spec desktop-diff-panel.md
        // 「会话变更差异面板」场景 14), while EnterWorktree does (场景 15).
        const cwd =
          (paneAgent ? this.workspaceRootOf(paneAgent) : undefined) ??
          this.workdir;
        const commit = msg.commit as string | undefined;
        // Viewing range: "uncommitted" measures against HEAD, anything else
        // (or absent) keeps the fork-point base.
        const scope = msg.scope as string | undefined;
        // The panel's refresh button (and a range re-selection that lands on the
        // same range) must reach git even if a reply is still fresh — otherwise
        // the affordance silently does nothing.
        const fresh = msg.fresh === true;
        let result: unknown = { kind: "not-a-repo" };
        if (cwd) {
          try {
            result = await this.workspaceDiffReply(
              host,
              cwd,
              commit,
              scope,
              fresh,
            );
          } catch {
            // Host unreachable / daemon gone / not a repo — the panel falls
            // back to its "非 git 仓库" placeholder, exactly as it did when the
            // main process ran git itself.
            result = { kind: "not-a-repo" };
          }
        }
        this.postMessage({
          command: "desktopWorkspaceDiff",
          paneId: pid,
          // Echoed back so the panel can drop a reply that was superseded by a
          // newer request (commit switches and refreshes race).
          requestId: msg.requestId,
          result,
        });
        break;
      }
      default:
        return false;
    }
    return true;
  }
}
