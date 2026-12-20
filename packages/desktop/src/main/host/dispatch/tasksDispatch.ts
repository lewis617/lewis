/**
 * Webview dispatch group: tasks.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";

export class TasksDispatchDomain {
  async dispatchTasks(this: DesktopHost, msg: Record<string, unknown>, pid: string): Promise<boolean> {
    switch (msg.command as string) {


      // -- background tasks / workflows ----------------------------------------------
      case "getBackgroundTaskOutput": {
        const paneAgent = this.agentForPane(pid);
        const output = paneAgent
          ? await paneAgent.getBackgroundTaskOutput(msg.taskId as string)
          : null;
        this.postMessage({
          command: "backgroundTaskOutput",
          paneId: pid,
          taskId: msg.taskId,
          output,
        });
        break;
      }


      case "stopBackgroundTask": {
        const paneAgent = this.agentForPane(pid);
        const success = paneAgent
          ? await paneAgent.stopBackgroundTask(msg.taskId as string)
          : false;
        this.postMessage({
          command: "backgroundTaskStopped",
          paneId: pid,
          taskId: msg.taskId,
          success,
        });
        break;
      }


      case "backgroundCurrentTask": {
        const paneAgent = this.agentForPane(pid);
        await paneAgent?.backgroundCurrentTask();
        break;
      }


      case "getWorkflowRuns": {
        const paneAgent = this.agentForPane(pid);
        const runs = paneAgent ? await paneAgent.getWorkflowRuns() : [];
        this.postMessage({
          command: "workflowRunsResponse",
          paneId: pid,
          runs,
        });
        break;
      }


      case "getWorkflowAgentActivity": {
        const paneAgent = this.agentForPane(pid);
        const runId = msg.runId as string;
        const agentIndex = msg.agentIndex as number;
        const activity = paneAgent
          ? (await paneAgent.getWorkflowAgentActivity(runId, agentIndex))
              .activity
          : "";
        this.postMessage({
          command: "workflowAgentActivity",
          paneId: pid,
          requestId: msg.requestId as string,
          runId,
          agentIndex,
          activity,
        });
        break;
      }


      // -- prompt history --------------------------------------------------------------
      case "requestHistory":
        await this.handleRequestHistory(msg.requestId as string);
        break;


      case "searchHistory":
        await this.handleSearchHistory(
          msg.query as string,
          msg.requestId as string,
        );
        break;


      // -- file suggestions / uploads ---------------------------------------------------
      // IDE 上下文（@终端 / @问题）只在插件端成立：桌面端有 PTY 面板但
      // 不接入本期能力（spec ui/ide-context-mentions.md 非目标）。注册只为四路由
      // 齐备（webview 命令审计），回包一律按「不可用」——正常流程下 webview 不会
      // 发出这条命令（桌面端的 @ 下拉里没有这两个条目）。
      case "requestIdeContext": {
        const providers = Array.isArray(msg.providers)
          ? (msg.providers as string[])
          : [];
        this.postMessage({
          command: "ideContextResponse",
          requestId: msg.requestId as string,
          results: providers.map((provider) => ({
            provider,
            ok: false,
            reason: "桌面端不提供 IDE 上下文",
          })),
        });
        break;
      }


      case "requestFileSuggestions":
        await this.handleFileSuggestions(
          msg.filterText as string,
          msg.requestId as string,
          pid,
        );
        break;
      default:
        return false;
    }
    return true;
  }
}
