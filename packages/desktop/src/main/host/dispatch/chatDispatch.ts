/**
 * Webview dispatch group: chat.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";
import { PermissionMode, PermissionDecision, BtwHistoryTurn } from "@lewis617/lewis/host";

export class ChatDispatchDomain {
  async dispatchChat(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // 渲染进程自己那份消息列表的规模（内存曲线用）。宿主不留消息内容、也没有
      // 数组可数，所以「这条会话占了多少条/多少块」只能由屏幕这一份上报；这里只
      // 存两个数字（不是消息），按 paneId 归档，随分屏关闭 / 换绑清除。
      case "desktopReportMessageStats": {
        const messages = Number(msg.messages);
        const blocks = Number(msg.blocks);
        if (Number.isFinite(messages) && Number.isFinite(blocks)) {
          this.reportedMessageStats.set(pid, { messages, blocks });
        }
        break;
      }


      case "desktopSelectSession":
        await this.handleSelectSession(
          msg.workdir as string,
          msg.sessionId as string,
        );
        break;


      // -- chat lifecycle ----------------------------------------------
      case "webviewReady":
        await this.handleWebviewReady();
        break;


      case "sendMessage":
        await this.handleSendMessage(
          msg.text as string,
          msg.images as Array<{ data: string; mediaType: string }> | undefined,
          msg.force as boolean | undefined,
          pid,
        );
        break;


      case "abortMessage": {
        // The stop button — the turn ends on the user's terms, so its finish
        // must never light the sidebar 已完成未读 green dot.
        const agent = this.agentForPane(pid);
        if (agent) {
          this.userAbortedAgents.add(agent);
          // 挂着的确认请求随回合一起作废；必须先于 abortMessage（它触发的
          // loading:false 要读这张 Map）。
          this.dropPendingConfirmationsFor(agent);
        }
        await agent?.abortMessage();
        break;
      }


      case "newSession":
        await this.handleNewSession(pid);
        break;


      case "compact":
        try {
          await this.agentForPane(pid)?.compact(
            (msg.customInstructions as string) || undefined,
          );
        } catch (error) {
          this.pushSystemMessage(`压缩对话失败: ${error}`, pid);
        }
        break;


      case "rewindToMessage":
        await this.handleRewindToMessage(
          msg.messageId as string,
          msg.requestId as string | undefined,
          pid,
        );
        break;


      case "forkSession":
        await this.handleForkSession(
          // 不带切点 = 输入框里的 `/branch`（整段复制）；带了就是消息上那颗
          // Fork（复制到该条所在轮的末尾）。
          msg.messageId as string | undefined,
          msg.requestId as string | undefined,
          pid,
        );
        break;


      case "listRewindCheckpoints":
        await this.handleListRewindCheckpoints(pid);
        break;


      case "loadEarlierMessages":
        await this.handleLoadEarlierMessages(
          msg.before as string,
          msg.requestId as string,
          msg.limit as number | undefined,
          pid,
        );
        break;


      // 大纲的两个入口（spec ui/transcript-outline.md）：先问「整条会话有哪些
      // 问句」，再从某个问句往后取一页。前者是只读索引，后者是普通取页，两个都
      // 不动上下文。
      case "getTranscriptOutline":
        await this.handleGetTranscriptOutline(msg.requestId as string, pid);
        break;


      case "loadMessagePage":
        await this.handleLoadMessagePage(
          msg.from as string | undefined,
          msg.requestId as string,
          pid,
        );
        break;


      case "getConfiguredModels":
        await this.handleGetConfiguredModels(pid);
        break;


      case "setModel":
        await this.handleSetModel(msg.model as string, pid);
        break;


      case "askBtw":
        await this.handleAskBtw(
          msg.question as string,
          msg.requestId as string | undefined,
          msg.history as BtwHistoryTurn[] | undefined,
          pid,
          msg.segmentId as string | undefined,
        );
        break;


      // 关闭一段侧聊（spec commands/btw-command.md「侧聊分段与上下文冻结」场景
      // 6）：让引擎释放该段冻结的父对话前缀，并中止仍在途的那一轮。没有回执——界面
      // 已经丢弃了这段，迟到的回包按 requestId 找不到归属自然丢弃。
      case "closeBtw": {
        await this.agentForPane(pid)?.closeBtw(msg.segmentId as string);
        break;
      }


      case "confirmationResponse":
        this.handleConfirmationResponse(
          msg.confirmationId as string,
          msg.approved as boolean,
          msg.decision as PermissionDecision | undefined,
        );
        break;


      case "setPermissionMode": {
        const mode = msg.mode as PermissionMode;
        const paneAgent = this.agentForPane(pid);
        if (!paneAgent) {
          // 这个分屏还没有会话（新对话的空白态 / 会话还在 spawn）：记住这次选择，
          // 会话绑上来时补上；同时回一条，输入框上的档位立刻跟着变 —— 否则用户
          // 看不到自己点过，而这正是本次上报里「切换没带过去」的那一半。
          this.pendingPermissionModes.set(pid, mode);
          this.postMessage({
            command: "updatePermissionMode",
            paneId: pid,
            mode,
          });
          break;
        }
        try {
          await paneAgent.setPermissionMode(mode);
        } catch (error) {
          this.pushSystemMessage(`设置权限模式失败: ${error}`, pid);
        }
        break;
      }


      // -- message queue -------------------------------------------------
      case "deleteQueuedMessage":
        await this.agentForPane(pid)?.removeQueuedMessage(msg.index as number);
        break;


      case "updateQueuedMessage": {
        const ok = await this.agentForPane(pid)?.updateQueuedMessageById(
          msg.id as string,
          {
            content: msg.text as string,
            images: msg.images as
              | Array<{ path: string; mimeType: string }>
              | undefined,
          },
        );
        if (!ok) {
          this.postMessage({
            command: "updateQueuedMessageMissing",
            paneId: pid,
            id: msg.id,
          });
        }
        break;
      }


      case "deleteQueuedMessageById":
        await this.agentForPane(pid)?.removeQueuedMessageById(msg.id as string);
        break;
      default:
        return false;
    }
    return true;
  }
}
