/**
 * DesktopHost domain module: permissions.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import type { DesktopHost } from "../../desktopHost";
import { EDIT_TOOL_NAME, WRITE_TOOL_NAME, EXIT_PLAN_MODE_TOOL_NAME, ENTER_PLAN_MODE_TOOL_NAME, ASK_USER_QUESTION_TOOL_NAME, isShellToolName } from "@lewis617/lewis/host";
import type { PermissionDecision, ToolPermissionContext } from "@lewis617/lewis/host";
import { oneLine } from "../../notificationService";
import { StdioAgent } from "../../daemon/stdioAgent";

export class PermissionsDomain {
/**
   * 系统通知正文：待确认类别 + 一句关键内容（命令首行 / 文件路径 / 首个
   * 问题），压成一行截断 —— 不得整段倾泻（spec desktop-notifications.md 故事
   * 1 场景 1/2）。
   */
  confirmationNotificationBody(
    this: DesktopHost,
    confirmationType: string,
    context: ToolPermissionContext,
  ): string {
    const input = context.toolInput ?? {};
    let detail: unknown;
    if (isShellToolName(context.toolName)) {
      detail =
        typeof input.command === "string"
          ? input.command.split("\n")[0]
          : undefined;
    } else if ([EDIT_TOOL_NAME, WRITE_TOOL_NAME].includes(context.toolName)) {
      detail = input.file_path;
    } else if (context.toolName === ASK_USER_QUESTION_TOOL_NAME) {
      const questions = input.questions as
        | Array<{ question: string }>
        | undefined;
      detail = questions?.[0]?.question;
    }
    const summary = typeof detail === "string" ? oneLine(detail) : "";
    return summary ? `${confirmationType}：${summary}` : confirmationType;
  }

/** 等待周期结束（该 agent 已无待确认）：撤掉它的系统通知（spec 场景 4/5）。 */
  closeConfirmationNotification(this: DesktopHost, agent: StdioAgent): void {
    this.notifications.close({
      host: this.hostForAgent(agent),
      sessionId: agent.sessionId ?? "",
    });
  }

handleToolPermissionRequest(
    this: DesktopHost,
    agent: StdioAgent,
    context: ToolPermissionContext,
    requestId: string,
  ): Promise<PermissionDecision | undefined> {
    return new Promise((resolve) => {
      this.pushPendingConfirmation(agent, context, requestId, resolve);
    });
  }

/** Record a pending tool confirmation and pop its dialog when the session is visible. */
  pushPendingConfirmation(
    this: DesktopHost,
    agent: StdioAgent,
    context: ToolPermissionContext,
    requestId: string,
    resolve: (decision?: PermissionDecision) => void,
  ): void {
    const confirmationId = `confirmation_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;

    let confirmationType: string;
    if ([EDIT_TOOL_NAME, WRITE_TOOL_NAME].includes(context.toolName)) {
      confirmationType = "代码修改待确认";
    } else if (isShellToolName(context.toolName)) {
      confirmationType = "命令执行待确认";
    } else if (
      context.toolName === EXIT_PLAN_MODE_TOOL_NAME ||
      context.toolName === ENTER_PLAN_MODE_TOOL_NAME
    ) {
      confirmationType = "计划待确认";
    } else if (context.toolName === ASK_USER_QUESTION_TOOL_NAME) {
      confirmationType = "问题待回答";
    } else {
      confirmationType = "操作待确认";
    }

    this.pendingConfirmations.set(confirmationId, {
      resolve,
      requestId,
      agent,
      toolName: context.toolName,
      confirmationType,
      toolInput: context.toolInput,
      planContent: context.planContent,
      suggestedPrefix: context.suggestedPrefix,
      hidePersistentOption: context.hidePersistentOption,
      permissionMode: context.permissionMode,
      warning: context.warning,
      outsideSafeZoneDirectory: context.outsideSafeZoneDirectory,
      oldContent: context.oldContent,
    });
    this.refreshSessionTree();

    // 定时任务起的会话在等人点头：任务列表的状态从「运行中」变「等你处理」
    // （规格故事「到点执行」场景 11）。确认框只在会话被打开时弹，所以这一笔必须
    // 由状态回传兜住，否则无人值守的任务看起来一直在跑。
    const waitingRunId = agent.sessionId
      ? this.scheduledRunBySession.get(agent.sessionId)
      : undefined;
    if (waitingRunId) this.scheduledTasks?.noteNeedsInput(waitingRunId);

    const paneId = this.paneIdForAgent(agent);
    // Toast the request only when the session isn't shown in any pane — the
    // sidebar amber waiting dot alone is easy to miss (spec「后台会话确认提醒」
    // scenario 1/5). A session displayed in a pane, focused or not, already
    // pops its dialog where the user can see it, so no toast (scenario 2). One
    // toast per wait cycle: a burst of follow-up requests while the first is
    // still pending must not re-announce (scenario 4).
    // position: "bottomRight" — 后台会话确认 toast 保持既有右下角通知形态，
    // 不并入应用级全局 toast 的顶部居中新形态（2026-09-10 拍板）。
    if (!paneId && !this.confirmationToastAgents.has(agent)) {
      this.confirmationToastAgents.add(agent);
      this.showToast({
        position: "bottomRight",
        message: `会话「${this.sessionTitleFor(agent)}」需要确认：${confirmationType}`,
        actionLabel: "查看",
        action: {
          type: "focusSession",
          host: this.hostForAgent(agent),
          sessionId: agent.sessionId ?? "",
        },
      });
    }

    // 系统通知（spec desktop-notifications.md 故事 1）：上面那条 toast 与下面
    // 的确认框都要窗口在眼前，用户切走后同时失效 —— 窗口不可见 / 失焦 / 最
    // 小化时再走一条 OS 通知。与 toast 的条件互不相干：分屏里的会话不弹
    // toast（它有确认框），但窗口在后台时照样要叫人；用户在场时 service
    // 自己判「不发」。点击 = 与 toast 的「查看」走同一条定位链路；标题走
    // `notificationTitleFor`（缺标题回退项目名），不是 toast 那个「会话」。
    // dispose 之后到达的请求不再发：`closeAll` 已经撤过一轮，等 agent
    // destroy 期间再来一条就是没人会撤的僵尸（边界「应用正在退出过程中：
    // 不再发出新通知」）。
    if (!this.disposed) {
      const host = this.hostForAgent(agent);
      const sessionId = agent.sessionId ?? "";
      this.notifications.notifyConfirmation({
        session: { host, sessionId },
        channel:
          context.toolName === ASK_USER_QUESTION_TOOL_NAME
            ? "question"
            : "permission",
        title: this.notificationTitleFor(agent),
        body: this.confirmationNotificationBody(confirmationType, context),
        onClick: () => {
          void this.focusSessionFromToast(host, sessionId);
        },
      });
    }

    // Only a visible session pops the dialog; a background session's request
    // stays pending and is surfaced when the user switches back to it.
    if (paneId) {
      this.postMessage({
        command: "showConfirmation",
        paneId,
        confirmationId,
        toolName: context.toolName,
        confirmationType,
        toolInput: context.toolInput,
        planContent: context.planContent,
        suggestedPrefix: context.suggestedPrefix,
        hidePersistentOption: context.hidePersistentOption,
        permissionMode: context.permissionMode,
        warning: context.warning,
        outsideSafeZoneDirectory: context.outsideSafeZoneDirectory,
        oldContent: context.oldContent,
      });
    }
  }

/**
   * Re-attach a session's pending approvals after a reconnect (spec scenario
   * 4/5): the daemon holds them while no client is connected, and a fresh
   * snapshot surfaces them as the same confirmation dialogs a live session
   * would show. Re-surfaced entries resolve straight back to the daemon
   * client — there is no in-process wait for them.
   */
  async attachPendingPermissionsForSession(
    this: DesktopHost,
    host: string,
    sessionId: string,
    agent: StdioAgent,
  ): Promise<void> {
    try {
      const result = (await this.utilityClientFor(host).request(
        "listPendingPermissions",
      )) as {
        requests: Array<{
          requestId: string;
          sessionId?: string;
          context: ToolPermissionContext;
        }>;
      };
      for (const req of result.requests ?? []) {
        if (req.sessionId && req.sessionId !== sessionId) continue;
        if (
          [...this.pendingConfirmations.values()].some(
            (p) => p.requestId === req.requestId,
          )
        )
          continue;
        this.pushPendingConfirmation(
          agent,
          req.context,
          req.requestId,
          (decision) => {
            // 补读出来的这条到答话时可能已被别处答掉（`permissionResolved`
            // 会在本端 resolve 成 `undefined`）：那就不再回包。
            if (decision) agent.sendPermissionResponse(req.requestId, decision);
          },
        );
      }
    } catch (error) {
      console.error("[DesktopHost] 恢复待确认审批失败:", error);
    }
  }

/**
   * 一条待审批请求已经被**另一个客户端**答完了（`permissionResolved`，源头是
   * 持有会话那个 daemon session）：把本端那片卡撤掉。
   *
   * 为什么桌面端要在这儿动手：审批卡是每个客户端各挂一份的，请求只有一份。
   * 另一客户端把几条审批点完后，桌面窗口这边如果不撤——回来时是一叠已经答过
   * 的卡，点它只会发一条 requestId 已消失的 `permissionResponse`（桥静默忽略）。
   *
   * 三条收尾与本端自己答话（`handleConfirmationResponse`）一致，只差没有答复
   * 要发：删掉待确认记录（顺带让 `listPendingPermissions` 的补读与「后台会话
   * 确认」toast 的等待周期收尾）、在卡片所在的 pane 里撤卡、把那条 promise 用
   * `undefined` 了结——答复方已经发过 `permissionResponse`，本端不能再发一次。
   */
  handlePermissionResolved(this: DesktopHost, requestId: string): void {
    for (const [confirmationId, pending] of this.pendingConfirmations) {
      if (pending.requestId !== requestId) continue;
      this.pendingConfirmations.delete(confirmationId);
      const paneId = this.paneIdForAgent(pending.agent);
      if (paneId) {
        this.postMessage({
          command: "hideConfirmation",
          paneId,
          confirmationId,
        });
      }
      pending.resolve(undefined);
      // The wait cycle ends once the agent has no pending confirmations left —
      // 与 `handleConfirmationResponse` 同一条口径。
      if (
        ![...this.pendingConfirmations.values()].some(
          (p) => p.agent === pending.agent,
        )
      ) {
        this.confirmationToastAgents.delete(pending.agent);
        // 通知是按会话合并的：还有别的请求在等就留着，最后一条答完才撤
        //（spec desktop-notifications.md 故事 1 场景 4/5）。
        this.closeConfirmationNotification(pending.agent);
      }
      this.refreshSessionTree();
    }
  }

/**
   * 停止按钮 / 确认卡拒绝：回合被用户终结，挂着的确认请求一并作废。
   *
   * 为什么得由桌面端动手：用户在确认框还挂着时点「停止」，SDK 侧不会发
   * `permissionResolved`（桥只在用户答话时发），这条记录就永久留在
   * `pendingConfirmations` 里 —— 之后该会话每个回合的「已完成」通知都被
   * `onLoadingChange(false)` 的守卫压住、侧边栏「等待确认」一直亮、那条确认
   * 系统通知一直挂在屏幕上撤不掉。
   *
   * 收尾与 `handlePermissionResolved` 同一套，只是按 agent 整批：删记录、在卡片
   * 所在 pane 撤卡、把 promise 用 `undefined` 了结 —— 语义仍是「本端不再回包」
   * （回合都没了，没有答复可发；桥那边的 `pendingPermissions` 条目是既有行为，
   * 不动）。全部删完才算等待周期结束：撤 toast 周期标记 + 关系统通知。
   *
   * **必须在 `abortMessage()` 之前调**：abort 会触发 `loading:false`，桌面端在
   * 那一刻读这张 Map 判要不要发完成通知。
   */
  dropPendingConfirmationsFor(this: DesktopHost, agent: StdioAgent): void {
    let dropped = false;
    for (const [confirmationId, pending] of this.pendingConfirmations) {
      if (pending.agent !== agent) continue;
      this.pendingConfirmations.delete(confirmationId);
      const paneId = this.paneIdForAgent(pending.agent);
      if (paneId) {
        this.postMessage({
          command: "hideConfirmation",
          paneId,
          confirmationId,
        });
      }
      pending.resolve(undefined);
      dropped = true;
    }
    if (!dropped) return;
    this.confirmationToastAgents.delete(agent);
    this.closeConfirmationNotification(agent);
    // 侧边栏「等待确认」跟着灭：不等 abort 带来的那次 loading:false 再刷。
    this.refreshSessionTree();
  }

handleConfirmationResponse(
    this: DesktopHost,
    confirmationId: string,
    approved: boolean,
    decision?: PermissionDecision,
  ): void {
    const pending = this.pendingConfirmations.get(confirmationId);
    if (!pending) {
      console.warn("[DesktopHost] 收到未知确认响应:", confirmationId);
      return;
    }
    this.pendingConfirmations.delete(confirmationId);
    // The wait cycle ends once the agent has no pending confirmations left —
    // a later request may announce again (spec「后台会话确认提醒」scenario 4).
    if (
      ![...this.pendingConfirmations.values()].some(
        (p) => p.agent === pending.agent,
      )
    ) {
      this.confirmationToastAgents.delete(pending.agent);
      // 用户回到应用里点掉也算解决：窗口失焦时发出的那条通知不能留着指向
      // 一张已经消失的对话框（spec desktop-notifications.md 场景 4）。
      this.closeConfirmationNotification(pending.agent);
    }
    this.refreshSessionTree();
    if (approved) {
      pending.resolve(
        decision ?? ({ behavior: "allow" } as PermissionDecision),
      );
    } else {
      // A denied confirmation ends the turn on the user's terms — it must never
      // light the sidebar「已完成未读」green dot (the completion boundary below
      // excludes aborted turns).
      this.userAbortedAgents.add(pending.agent);
      pending.resolve({
        behavior: "deny",
        message: "用户拒绝了操作",
      } as PermissionDecision);
      // 拒绝与停止按钮同一语义：同一会话其余挂着的确认一并作废，且必须先于
      // abortMessage（它触发的 loading:false 要读这张 Map）。
      this.dropPendingConfirmationsFor(pending.agent);
      void pending.agent.abortMessage();
    }
    const paneId = this.paneIdForAgent(pending.agent) ?? this.focusedPaneId;
    this.postMessage({ command: "focusInput", paneId });
    this.postMessage({ command: "scrollToBottom", paneId });
  }

/** Re-post showConfirmation for every pending request of an agent — a
   *  background session's request may never have popped a dialog. */
  replayPendingConfirmations(this: DesktopHost, agent: StdioAgent): void {
    for (const [confirmationId, p] of this.pendingConfirmations) {
      if (p.agent !== agent) continue;
      const paneId = this.paneIdForAgent(agent) ?? this.focusedPaneId;
      this.postMessage({
        command: "showConfirmation",
        paneId,
        confirmationId,
        toolName: p.toolName,
        confirmationType: p.confirmationType,
        toolInput: p.toolInput,
        planContent: p.planContent,
        suggestedPrefix: p.suggestedPrefix,
        hidePersistentOption: p.hidePersistentOption,
        permissionMode: p.permissionMode,
        warning: p.warning,
        outsideSafeZoneDirectory: p.outsideSafeZoneDirectory,
        oldContent: p.oldContent,
      });
    }
  }
}
