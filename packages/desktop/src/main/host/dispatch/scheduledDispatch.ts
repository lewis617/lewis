/**
 * Webview dispatch group: scheduled.
 * Extracted from handleWebviewMessage; returns false when the command is
 * outside this group so the dispatcher can try the next group.
 */
import type { DesktopHost } from "../../desktopHost";
import { LOCAL_HOST } from "../../sshHosts";
import { ScheduledTaskInput } from "../../scheduledTasks/scheduler";

export class ScheduledDispatchDomain {
  async dispatchScheduled(this: DesktopHost, msg: Record<string, unknown>, _pid: string): Promise<boolean> {
    switch (msg.command as string) {

      // -- 定时任务（spec automation/scheduled-tasks.md）------------------
      // 读是**推**的：任务表一变宿主就发一条 desktopScheduledTasks 快照，界面
      // 不轮询、也不另存一份状态；List 只用于页面刚打开时补一份。
      //
      // 写失败（重名、空指令、已经在跑）只弹一条 toast：这些判定只在提交这一刻
      // 成立，为传一句话再占一个 reply 契约位不值得 —— 界面看的是随后的快照。
      case "desktopScheduledTasksList":
        this.startScheduledTasks();
        break;


      case "desktopScheduledTasksCreate":

      case "desktopScheduledTasksUpdate": {
        const scheduler = this.ensureScheduledTasks();
        const input = msg.input as ScheduledTaskInput;
        const result =
          msg.command === "desktopScheduledTasksCreate"
            ? scheduler.create(input)
            : scheduler.update(msg.id as string, input);
        if (!result.ok)
          this.showToast({ message: result.error, type: "error" });
        break;
      }


      // 任务文件读不出来之后的重试：用户改好 / 移走文件再点「重新读取」，
      // 读到什么就推什么（读不出来还是那一条报错，不会把空表当成没任务）。
      case "desktopScheduledTasksReload":
        this.ensureScheduledTasks().reload();
        break;


      case "desktopScheduledTasksDelete":
        if (!this.ensureScheduledTasks().remove(msg.id as string)) {
          this.showToast({
            message: "这条定时任务已经不存在了。",
            type: "error",
          });
        }
        break;


      case "desktopScheduledTasksSetEnabled":
        this.ensureScheduledTasks().setEnabled(
          msg.id as string,
          msg.enabled === true,
        );
        break;


      case "desktopScheduledTasksRunNow": {
        const result = await this.ensureScheduledTasks().runNow(
          msg.id as string,
        );
        if (!result.ok && result.error) {
          this.showToast({ message: result.error, type: "error" });
        }
        break;
      }


      // 运行历史里点一行 = 打开那次运行的会话（规格故事「到点执行」场景 1）。
      // 与 toast 的「查看」同一条定位链路，所以远端主机上的会话也能切过去。
      case "desktopScheduledTasksOpenRun":
        await this.focusSessionFromToast(
          (msg.host as string) || LOCAL_HOST,
          msg.sessionId as string,
        );
        break;
      default:
        return false;
    }
    return true;
  }
}
