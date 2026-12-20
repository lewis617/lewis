/**
 * DesktopHost domain module: scheduled.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import type { DesktopHost } from "../../desktopHost";
import type { PermissionMode } from "@lewis617/lewis/host";
import { LOCAL_HOST, getSshConnections } from "../../sshHosts";
import { wslHostId } from "../../wslHosts";
import { oneLine } from "../../notificationService";
import { MAX_RUNS_PER_TASK, RUN_FAILURE_REASON_MAX } from "../../scheduledTasks/types";
import { ScheduledTaskScheduler, RunRequest, RunResult } from "../../scheduledTasks/scheduler";
import { ScheduledTasksStore } from "../../scheduledTasks/store";
import { WorktreeInfo, errorMessage, ScheduledHostOption } from "../shared";
import { StdioAgent } from "../../daemon/stdioAgent";

export class ScheduledDomain {
async refreshWorkflowRuns(this: DesktopHost, paneId: string): Promise<void> {
    const agent = this.agentForPane(paneId);
    if (!agent) return;
    let runs: Awaited<ReturnType<typeof agent.getWorkflowRuns>>;
    try {
      runs = await agent.getWorkflowRuns();
    } catch (error) {
      // Best-effort refresh: both callers fire this without awaiting (a
      // background-task notification and a session switch), so a rejection
      // here used to surface as an unhandled promise rejection — fatal under
      // Node's default policy, and reachable on every config write, which
      // recreates the agents and kills the in-flight RPC's session
      // ("Session not found"). The cached runs stay as the last known state.
      console.warn("[DesktopHost] 获取工作流运行失败:", error);
      return;
    }
    // The pane may have switched to another session while the RPC was in
    // flight — never write a stale session's runs into the new one.
    if (this.agentForPane(paneId) !== agent) return;
    this.workflowRuns.set(paneId, runs);
    this.postMessage({ command: "updateWorkflowRuns", paneId, runs });
  }

/** 第一次用到时建调度器：任务表在构造期读盘，文件缺失按空表起步。 */
  ensureScheduledTasks(this: DesktopHost): ScheduledTaskScheduler {
    if (!this.scheduledTasks) {
      this.scheduledTasks = new ScheduledTaskScheduler({
        store: new ScheduledTasksStore(),
        run: (request) => this.runScheduledTask(request),
        // 任务 / 运行记录一变就整份推给界面：列表、状态、下一次时间都由这一份
        // 推导，界面不另存状态。
        onChange: () => this.postScheduledTasks(),
      });
    }
    return this.scheduledTasks;
  }

startScheduledTasks(this: DesktopHost): void {
    this.ensureScheduledTasks().start();
    this.postScheduledTasks();
  }

postScheduledTasks(this: DesktopHost): void {
    const snapshot = this.scheduledTasks?.list();
    if (!snapshot) return;
    this.postMessage({
      command: "desktopScheduledTasks",
      ...snapshot,
      // 主机名随快照下发：webview 拿到的 host id 是 `local` / `wsl:<distro>` /
      // SSH 连接 id，后者是 uuid，界面不能自己拼出人话（也不能按 id 反查）。
      hosts: this.scheduledHostOptions(snapshot.tasks),
      // 运行历史的保留上限：裁剪在调度器里，页面只负责把这件事说出来（规格
      // 「列表与历史的杂项」）。两边读同一个常量，别让页面自己写死一个 50。
      maxRunsPerTask: MAX_RUNS_PER_TASK,
    });
  }

/**
   * 工作位置表：本机 + WSL distro + SSH 连接，**再加上任务里引用、但已经不在
   * 这台机器上的主机**（SSH 连接被删 / distro 不认识）。
   *
   * 后者不能省：界面要说明「这条任务原来的位置为什么不能用了」，而它手上只有
   * 一个 host id（SSH 连接 id 是 uuid，前端不能反查）。理由与显示名都在宿主侧
   * 算好（Claude Code 桌面端同样把等待原因算在宿主侧），界面只按 missing 渲染。
   */
  scheduledHostOptions(
    this: DesktopHost,
    tasks: readonly { host: string }[],
  ): ScheduledHostOption[] {
    const options: ScheduledHostOption[] = [
      { id: LOCAL_HOST, label: this.displayLabelForHost(LOCAL_HOST) },
    ];
    for (const distro of this.wslDistros) {
      options.push({ id: wslHostId(distro.name), label: distro.name });
    }
    for (const connection of getSshConnections()) {
      options.push({ id: connection.id, label: connection.name });
    }
    const known = new Set(options.map((option) => option.id));
    for (const task of tasks) {
      const host = task.host || LOCAL_HOST;
      if (known.has(host)) continue;
      known.add(host);
      options.push({
        id: host,
        label: this.displayLabelForHost(host),
        missing: "connection",
      });
    }
    return options;
  }

/**
   * 真正跑一次：在一个**新会话**里把任务指令发出去。与用户手动开新对话走同一
   * 条 spawnAgent 路径（模型、权限模式、worktree 元数据都取自任务字段），区别
   * 只有两点：这个会话不绑 pane（它是后台会话，靠运行历史回去看），以及
   * sendMessage 的 promise 就是「这一轮结束了」—— SDK 一直在整轮（含工具循环）
   * 之后才 resolve，正好当运行完成的判据。
   */
  async runScheduledTask(this: DesktopHost, request: RunRequest): Promise<RunResult> {
    const { task, runId } = request;
    const host = task.host || LOCAL_HOST;

    try {
      await this.ensureClientFor(host);
    } catch (error) {
      // 连不上这台主机的这一次是「未运行」而不是「失败」：任务本身没问题，下一次
      // 时间点照常尝试（规格故事「任务跑在 WSL / SSH 主机上」场景 2、边界情况
      // 「没跑的那一次」）。具体原因照实写进运行记录。
      return {
        skipReason: "host_unavailable",
        error: `连不上这台主机：${oneLine(errorMessage(error), RUN_FAILURE_REASON_MAX)}`,
      };
    }

    let workdir = task.workdir;
    let worktreeName: string | undefined;
    let isNewWorktree: boolean | undefined;
    let worktreeInfo: WorktreeInfo | undefined;
    if (task.useWorktree) {
      try {
        const created = (await this.utilityClientFor(host).request(
          "createWorktree",
          { workdir: task.workdir, baseBranch: task.sourceBranch },
        )) as {
          name: string;
          path: string;
          branch: string;
          baseBranch: string;
          repoRoot: string;
          isNew: boolean;
          hookBased: boolean;
        };
        workdir = created.path;
        worktreeName = created.name;
        // 只有真正新建出来的那棵树会跑 WorktreeCreate hook（与 lewis -w 同一口径）。
        isNewWorktree = created.isNew;
        worktreeInfo = {
          path: created.path,
          branch: created.branch,
          baseBranch: created.baseBranch,
          repoRoot: created.repoRoot,
          hookBased: created.hookBased,
        };
      } catch (error) {
        // 建不出来就**不跑**：退回主工作副本会把本该隔离的改动落到用户的目录里
        // （规格故事「让每次运行在自己的 worktree 里」场景 2）。原因单独记一档
        // `worktree_failed`：它和「指令跑错了」不是一回事，用户改完基线分支就能
        // 直接重试（详情页那颗「立即运行」）。
        return {
          skipReason: "worktree_failed",
          error: `新建 worktree 失败：${oneLine(errorMessage(error), RUN_FAILURE_REASON_MAX)}`,
        };
      }
    }

    let agent: StdioAgent;
    try {
      agent = await this.spawnAgent({
        host,
        workdir,
        worktreeName,
        isNewWorktree,
        worktreeInfo,
      });
    } catch (error) {
      // 起会话失败（CLI 起不来、远端 daemon 拒连）同样记「跳过」——「启动失败」
      // 是规格边界情况里的一条原因，不是任务跑错了（那才是「失败」）。
      return {
        skipReason: "start_failed",
        error: `起会话失败：${oneLine(errorMessage(error), RUN_FAILURE_REASON_MAX)}`,
      };
    }

    const sessionId = agent.sessionId;
    if (sessionId) this.scheduledRunBySession.set(sessionId, runId);
    try {
      // 任务的模型与权限模式在会话起来之后再设：远端 daemon 上的设置文件可能不认
      // 这个模型名，设不上只记日志，别让它挡住整轮运行（规格「权限模式」）。
      if (task.permissionMode) {
        await agent
          .setPermissionMode(task.permissionMode as PermissionMode)
          .catch((error: unknown) =>
            console.warn("[DesktopHost] 定时任务设置权限模式失败:", error),
          );
      }
      if (task.model) {
        await agent
          .setModel(task.model)
          .catch((error: unknown) =>
            console.warn("[DesktopHost] 定时任务设置模型失败:", error),
          );
      }
      await agent.sendMessage(task.prompt, undefined, false);
    } catch (error) {
      return {
        sessionId,
        error: oneLine(errorMessage(error), RUN_FAILURE_REASON_MAX),
      };
    } finally {
      // 跑完就把映射撤掉：会话之后可能被用户接着用，那已经不是「这次运行」了。
      if (sessionId) this.scheduledRunBySession.delete(sessionId);
    }

    return {
      sessionId,
      worktreePath: worktreeInfo?.path,
      branch: worktreeInfo?.branch,
    };
  }
}
