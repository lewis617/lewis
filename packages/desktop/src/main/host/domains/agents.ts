/**
 * DesktopHost domain module: agents.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import type { DesktopHost } from "../../desktopHost";
import type { Message, Task, BackgroundTaskSummary, QueuedMessage, McpServerStatus, PermissionMode, SessionMetadata, ContextUsage } from "@lewis617/lewis/host";
import { LOCAL_HOST } from "../../sshHosts";
import { WorktreeInfo } from "../shared";
import { StdioAgent, StdioAgentCallbacks } from "../../daemon/stdioAgent";

export class AgentsDomain {
/**
   * Callback factory: builds a StdioAgent whose view callbacks are routed to
   * the pane currently bound to this agent. While the agent is unbound
   * (background session), its incremental events never reach the webview, so
   * sessions never cross-talk. Tree/index callbacks run unconditionally
   * because the sidebar is a global view reflecting all sessions.
   */
  createAgent(this: DesktopHost, opts: {
    host: string;
    workdir?: string;
    worktreeInfo?: WorktreeInfo;
  }): StdioAgent {
    const { client, router } = this.clientFor(opts.host);
    // The callbacks close over agentRef but only run after the constructor
    // returns, so the const binding is always initialized by call time.
    const paneIdOf = () => this.paneIdForAgent(agentRef);

    const callbacks: StdioAgentCallbacks = {
      // NOTE: no full-list push here either. `messagesChange` is a content-free
      // signal (no `messages` field, not on the message stream's beat) and the
      // host keeps no list at all (spec ui/message-rendering-system.md「宿主不
      // 保留消息内容，用的时候现取」). Every message callback below is a pure
      // forward: the payload it posts to the renderer is the one the SDK gave
      // it, nothing is appended, merged or truncated here — the renderer's
      // reducers do that with the same rules they always did. Full-list pushes
      // happen only through pushPaneSessionState (setInitialState, which pulls)
      // and pullAndPushMessages (updateMessages, the old-CLI compact fallback).
      onCompactBlockAdded: (content: string, message?: Message) => {
        const paneId = paneIdOf();
        // Compaction only folds the API context; the display stream just gained
        // the summary block, so append it like any other new message instead of
        // pulling and replacing the whole list. Hosts too old to carry the
        // message fall back to the pull.
        if (message) {
          this.noteContentReceived(agentRef);
          if (paneId)
            this.postMessage({ command: "appendMessage", paneId, message });
          return;
        }
        if (!paneId) return;
        void this.pullAndPushMessages(agentRef, paneId);
      },
      onCompactionStateChange: (isCompacting: boolean) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({
            command: "compactionStateChange",
            isCompacting,
            paneId,
          });
      },
      onCompactionContentUpdate: (content: string) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({
            command: "compactionContentUpdate",
            content,
            paneId,
          });
      },
      onPlanFileUpdated: (content: string) => {
        // Plan panel live refresh (spec: 计划文件更新后刷新计划面板) — the pane
        // updates only if it is already open on the webview side.
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "planFileUpdated", content, paneId });
      },
      onUserMessageAdded: (message: Message) => {
        const firstContent = this.noteContentReceived(agentRef);
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "appendMessage", paneId, message });
        if (firstContent && paneId) this.pushPanes();
        // FR-024 title: a brand-new session's summary has not been pulled yet,
        // so the title falls back to this message (the event carries it).
        this.ensureSessionRegistered(agentRef, message);
      },
      onAssistantMessageAdded: (message: Message) => {
        const firstContent = this.noteContentReceived(agentRef);
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "appendMessage", paneId, message });
        if (firstContent && paneId) this.pushPanes();
      },
      onAssistantMessageDiscarded: (messageId: string) => {
        // The streamed attempt died mid-body and was re-issued without
        // streaming (spec: 流式响应正文中途断连时降级为非流式重发). The renderer
        // drops its half message; the next pull simply will not contain it.
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "discardMessage", paneId, messageId });
      },
      onAssistantContentUpdated: (params) => {
        // 流式增量也是进展（spec desktop-keep-awake 故事 2 场景 5）：一个连续
        // 输出很久、期间既没有新消息也没有工具块的回合不该被判停滞。
        this.noteLocalProgress(agentRef);
        const paneId = paneIdOf();
        if (paneId)
          this.throttledStreamingContentUpdate(
            paneId,
            params.messageId,
            params.chunk,
            params.stage,
          );
      },
      onAssistantReasoningUpdated: (params) => {
        // Reasoning block timestamps come from the SDK notification; the host
        // no longer synthesizes startTime/endTime (spec 场景 10 — it does not
        // merge deltas any more).
        // 长时间思考同样是在干活（与正文增量同一判据）。
        this.noteLocalProgress(agentRef);
        const paneId = paneIdOf();
        if (paneId)
          this.throttledStreamingReasoningUpdate(
            paneId,
            params.messageId,
            params.chunk,
            params.stage,
          );
      },
      onToolBlockUpdated: (params) => {
        // 工具执行也是进展（spec desktop-keep-awake 故事 2 场景 5）：一个只调
        // 工具、不产新消息的长回合同样不该被判停滞。
        this.noteLocalProgress(agentRef);
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "updateToolBlock", paneId, params });
      },
      onNoticeAdded: ({ level, content, scope }) => {
        // `updateNoticeBlock` carries the level and the text only; the renderer
        // places the block (APPEND_NOTICE_BLOCK: onto the last message if it is
        // an assistant one, otherwise a new assistant message below the latest
        // user message). Same rule this host used to apply to its own copy,
        // and the rule VS Code / JetBrains have always relied on.
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({
            command: "updateNoticeBlock",
            paneId,
            level,
            content,
          });
        // An error notice scoped to the turn = this turn ended in that error;
        // remember it so the turn-end system notification says so instead of
        // 已完成 (spec desktop-notifications.md 故事 2 场景 3). An error notice
        // with no scope / `scope: "event"` is non-blocking — a hook or a
        // compaction failed and the turn ran on — so it must not. Recorded
        // regardless of pane / window state — the window probe is read when
        // the turn ends.
        if (level === "error" && scope === "turn")
          this.erroredTurnAgents.add(agentRef);
      },
      onTasksChange: (tasks: Task[]) => {
        const paneId = paneIdOf();
        if (paneId) this.postMessage({ command: "updateTasks", paneId, tasks });
      },
      onBackgroundTasksChange: (tasks: BackgroundTaskSummary[]) => {
        // 后台任务在跑 = 无人操作也能自行继续：宽限可以顺延、停滞判定放宽
        // （spec desktop-keep-awake 故事 2 场景 3/5）。与有没有 pane 无关，但
        // 只算本机的会话（远端执行不算，故事 2 场景 9），且按会话记来源——
        // 这份列表只含这个会话的任务。
        const hasRunningBackgroundWork = tasks.some(
          (task) => task.status === "running",
        );
        if (this.isLocalWorkAgent(agentRef)) {
          this.keepAwake.setBackgroundWork(
            this.keepAwakeKeyFor(agentRef),
            hasRunningBackgroundWork,
          );
        }
        // 侧栏蓝点（spec desktop-sessions.md 场景 26）：**只在翻转时**重推会话树。
        // 这份回调在任务每次产出输出时都会来，无条件刷新会让整棵树跟着 stdout 抖。
        // 放在 pane 判断之前：没有 pane 的会话正是蓝点最该出现的那些。
        if (
          this.backgroundWorkAgents.has(agentRef) !== hasRunningBackgroundWork
        ) {
          if (hasRunningBackgroundWork) this.backgroundWorkAgents.add(agentRef);
          else this.backgroundWorkAgents.delete(agentRef);
          this.refreshSessionTree();
        }
        const paneId = paneIdOf();
        if (!paneId) return;
        this.postMessage({ command: "updateBackgroundTasks", paneId, tasks });
        void this.refreshWorkflowRuns(paneId);
      },
      onSessionIdChange: (sessionId: string) => {
        this.rekeyAgent(agentRef, sessionId);
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({
            command: "updateCurrentSession",
            paneId,
            session: {
              id: sessionId,
              sessionType: "main",
              workdir: this.sessionRootOf(agentRef),
              lastActiveAt: new Date(),
              latestTotalTokens: agentRef.latestTotalTokens ?? 0,
              firstMessage:
                this.configStore
                  .getSessionIndex()
                  .find((e) => e.sessionId === sessionId)?.title || undefined,
              ...(this.folderMissingFor(
                this.hostForAgent(agentRef),
                this.sessionRootOf(agentRef),
              ) === true
                ? { folderMissing: true }
                : {}),
            } as SessionMetadata,
          });
          this.pushPanes();
        }
        // sessionId 换新后仍是空会话（无消息）时不进索引（否则侧边栏出现空
        // 标题条目）；与品牌新会话一致，待首条用户消息时由 ensureSessionRegistered
        // 登记。判据是「这条 agent 收到过消息事件」，不是数组长度（宿主不留消息）。
        if (this.everReceivedMessage.has(agentRef)) {
          this.registerSessionInIndex(agentRef, sessionId);
          this.refreshSessionTree();
        }
      },
      onPermissionModeChange: (mode: PermissionMode) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "updatePermissionMode", paneId, mode });
      },
      onWorkdirChange: (workdir: string) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "updateWorkdir", paneId, workdir });
      },
      onWorkspaceRootChange: () => {
        // EnterWorktree / ExitWorktree: the session now works in another
        // working tree, so the panes' `workspaceRoot` (file tree root, diff
        // panel, `@` search) has to be re-pushed. A bash `cd` never lands here.
        this.pushPanes();
      },
      onLoadingChange: (loading: boolean) => {
        // A turn edge is when the worktree goes dirty (the agent's edits land
        // during `loading`), so it is where the memoised diff replies stop
        // being trustworthy. The rail card and the panel both re-ask after this
        // edge; without the drop they would render the pre-turn file list.
        this.workspaceDiffMemo.clear();
        // StdioAgent already wrote isStreaming on the agent; refresh the sidebar
        // running-dot for every session, not just the visible ones.
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({
            command: loading ? "startStreaming" : "endStreaming",
            paneId,
          });
        if (loading) {
          // A new turn starts — any earlier abort marker is stale (the user may
          // have aborted the previous turn, then sent a fresh prompt), and so
          // is an earlier turn's error notice.
          this.userAbortedAgents.delete(agentRef);
          this.erroredTurnAgents.delete(agentRef);
          this.streamedAgents.add(agentRef);
          // Activity supersedes an unread-completion dot: the session is no
          // longer "completed & unviewed", it is producing again.
          this.newCompletedAgents.delete(agentRef);
          // 回合开始 = 这个会话在工作（spec desktop-keep-awake 故事 2 场景 1）。
          if (this.isLocalWorkAgent(agentRef)) {
            this.keepAwake.setSessionWorking(
              this.keepAwakeKeyFor(agentRef),
              true,
            );
          }
        } else {
          this.touchSessionInIndex(agentRef);
          // Whether this turn ended in an error — consumed here, alongside the
          // two markers below (one reading per loading:false).
          const erroredTurn = this.erroredTurnAgents.delete(agentRef);
          // A real background turn finished on its own — flag it unread for the
          // sidebar「已完成未读」green dot. Only for sessions shown in no pane (a
          // session displayed in a pane, focused or not, is directly visible)
          // and never an aborted one (spec「后台会话确认提醒」). 2026-09-10 拍板：
          // 已完成不再弹 toast，侧边栏绿点是唯一提醒通道。A loading:false
          // without a preceding loading:true is not a turn finishing: restore
          // re-attach replays the settled loading state as a snapshot, so
          // clicking a historical session must not light the dot.
          const aborted = this.userAbortedAgents.delete(agentRef);
          const finishedTurn = this.streamedAgents.delete(agentRef);
          // 只有真的跑过回合才算「工作结束」：restore 重放会把已 settled 的
          // loading:false 再放一次，那不是一次工作结束（与上面绿点同一判据）。
          // 结束后不是立刻放开休眠——KeepAwakeService 自己走 30 秒宽限。
          if (finishedTurn && this.isLocalWorkAgent(agentRef)) {
            this.keepAwake.setSessionWorking(
              this.keepAwakeKeyFor(agentRef),
              false,
            );
          }
          if (!paneId && !aborted && finishedTurn && agentRef.sessionId) {
            this.newCompletedAgents.add(agentRef);
          }
          // 系统通知（spec desktop-notifications.md 故事 2）：一个回合真的结束
          // 了（loading:true 观察过，不是 restore 重放的快照）、不是用户亲手停
          // 的（场景 2），窗口不在眼前时叫一声。与上面的绿点是两条独立通道：
          // 绿点只给没有 pane 的会话、且窗口在眼前才看得见；通知不分有没有
          // pane（分屏里的会话用户也看不见了）、窗口在眼前时 service 自己判
          // 「不发」（场景 4）。该会话还有待确认请求时让路 —— 模型在等人点头，
          // 确认通知已经挂在屏幕上，不能被「已完成」顶掉（场景 5）。
          if (
            finishedTurn &&
            !aborted &&
            agentRef.sessionId &&
            !this.disposed &&
            ![...this.pendingConfirmations.values()].some(
              (p) => p.agent === agentRef,
            )
          ) {
            const host = this.hostForAgent(agentRef);
            const sessionId = agentRef.sessionId;
            this.notifications.notifyTurnEnd({
              session: { host, sessionId },
              title: this.notificationTitleFor(agentRef),
              body: erroredTurn ? "任务出错，需要你查看" : "已完成",
              onClick: () => {
                void this.focusSessionFromToast(host, sessionId);
              },
            });
          }
        }
        this.refreshSessionTree();
      },
      onContextUsage: (usage: ContextUsage) => {
        // Cache before the pane check: the replay that follows a session
        // restore typically lands while the agent is still mid-restore — not
        // yet bound to any pane (runPaneRestore restores, then activates) — so
        // forwarding alone would drop it. activateAgentInPane replays the cache
        // once the pane binds (spec「上下文用量指示器」场景 6: the ring shows the
        // session's usage right after the switch, no need to wait for a turn).
        this.contextUsageByAgent.set(agentRef, usage);
        const paneId = paneIdOf();
        // 整份转发（percent + tokens + window）：环只读 percent、上下文卡三样全读，
        // 两边都是同一个对象，不存在「卡里的 tokens 比百分比晚一轮」。
        if (paneId)
          this.postMessage({ command: "contextUsage", paneId, ...usage });
      },
      onCommandRunningChange: (running: boolean) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({
            command: "updateCommandRunning",
            paneId,
            running,
          });
      },
      onQueuedMessagesChange: (messages: QueuedMessage[]) => {
        const paneId = paneIdOf();
        if (paneId)
          this.postMessage({ command: "updateQueue", paneId, queue: messages });
      },
      onMcpServersChange: (servers: McpServerStatus[]) => {
        const paneId = paneIdOf();
        // 归属会话取自**推这份状态的 agent**，不是当前 pane 的那一条：切会话的瞬间
        // 两者可能不是同一个，按 pane 现取会把旧 agent 的状态记到新会话头上（spec
        // desktop/desktop-session-rail.md 场景 27–29）。
        const sessionId = agentRef.sessionId;
        if (paneId)
          this.postMessage({
            command: "mcpServersUpdate",
            paneId,
            ...(sessionId ? { sessionId } : {}),
            servers,
          });
      },
      onNotificationMessageAdded: (params) => {
        // The notification itself is filtered out of the rendered stream (role
        // user + isMeta, spec background-task-notification 场景 6); the renderer
        // still needs it on its list because it moves the "last message" the
        // error block attaches to. Mark the session as having content even
        // while no pane is bound — that is a state flag, not message content.
        const message = params.message;
        if (message) this.noteContentReceived(agentRef);
        const paneId = paneIdOf();
        if (paneId && message) {
          this.postMessage({
            command: "appendMessage",
            paneId,
            message,
          });
        }
      },
      onPermissionRequest: (requestId, context) => {
        void this.handleToolPermissionRequest(
          agentRef,
          context,
          requestId,
        ).then((decision) => {
          // `undefined` = 另一个客户端已经答完了：那一条 `permissionResponse`
          // 已经由答话方发过，这里再发一次只会是一条 requestId 已消失的帧。
          if (decision) agentRef.sendPermissionResponse(requestId, decision);
        });
      },
      // 同一条请求被别处答掉（spec ui/confirm-ui.md「同一条审批只有一份」）：
      // 撤掉本端那片卡，避免回来时压着几张已经答过的卡。
      onPermissionResolved: (requestId) => {
        this.handlePermissionResolved(requestId);
      },
      onBtwContent: (params) => {
        const paneId = paneIdOf();
        if (paneId) {
          this.postMessage({
            command: "btwStream",
            paneId,
            question: params.question,
            requestId: params.requestId,
            content: params.content,
            type: params.type,
          });
        }
      },
    };

    const agentRef = new StdioAgent(client, router, callbacks);
    this.agentHosts.set(agentRef, opts.host);
    if (opts.worktreeInfo)
      this.agentWorktreeInfo.set(agentRef, opts.worktreeInfo);
    return agentRef;
  }

/** Create + initialize a fresh agent and register it in the pool. */
  async spawnAgent(this: DesktopHost, opts: {
    host?: string;
    workdir?: string;
    worktreeInfo?: WorktreeInfo;
    worktreeName?: string;
    isNewWorktree?: boolean;
    sessionId?: string;
  }): Promise<StdioAgent> {
    const host = opts.host ?? LOCAL_HOST;
    await this.ensureClientFor(host);
    const agent = this.createAgent({ ...opts, host });
    await agent.initialize({
      workdir: opts.workdir,
      // Restoring an existing session (e.g. re-attaching to a remote daemon
      // session): the daemon reuses the live agent instead of forking a second
      // one writing to the same transcript. Fresh sessions omit the field.
      ...(opts.sessionId ? { restoreSessionId: opts.sessionId } : {}),
      worktreeName: opts.worktreeName,
      isNewWorktree: opts.isNewWorktree,
      // Whatever session this lands in (a local daemon session or a remote
      // daemon over the tunnel), the front end asking for the session is this
      // desktop window.
      entrypoint: "desktop",
    });
    if (agent.sessionId) {
      this.agents.set(this.agentKey(host, agent.sessionId), agent);
    }
    return agent;
  }

/**
   * Destroy a session agent, reporting a teardown that never completed.
   *
   * `StdioAgent.destroy()` already retries the engine's "is being reconfigured"
   * refusal (config-reload rebuild in progress) and throws only if the retry
   * window runs out. By then the reference is gone everywhere — pool, router,
   * and for a delete also the sidebar index — so the only thing left to do is
   * say it out loud instead of hiding a process tree that nothing can reap
   * (issue #2758; spec ecosystem/mcp.md 边界情况「销毁请求被拒必须有兜底」).
   */
  async destroyAgent(
    this: DesktopHost,
    agent: StdioAgent,
    context: string,
  ): Promise<void> {
    // 销毁是每一条 agent 退场的必经之路，蓝点账本就收在这里：它是**强引用**
    // （同族那些台账用的是 WeakSet），漏一处就有一份 StdioAgent 活到进程退出。
    // 销毁后那个 agent 的 onBackgroundTasksChange 也不会再来，没人能替它删。
    this.backgroundWorkAgents.delete(agent);
    const keepAwakeKey = this.keepAwakeKeys.get(agent);
    if (keepAwakeKey !== undefined) {
      // 会话被销毁 = 它不再工作，且这次是用户主动关掉的：先摘掉来源（spec
      // desktop-keep-awake 故事 2 场景 4 的反面），并且不让这次关闭去「宣示」
      // 一次保活（故事 4 场景 3）。key→agent 的反查一起删，免得那个 Map 强引用
      // 住已销毁的 agent。
      this.keepAwake.forgetSession(keepAwakeKey);
      this.keepAwakeKeys.delete(agent);
      this.keepAwakeAgentByKey.delete(keepAwakeKey);
    }
    try {
      await agent.destroy();
    } catch (error) {
      console.error(
        `[DesktopHost] ${context}: destroy did not complete (${
          error instanceof Error ? error.message : String(error)
        }) — its process tree may outlive the app`,
      );
    }
  }

/**
   * Remove a spawned-but-unbound agent from the pool and destroy it. The
   * shared stdio client survives (other sessions may still use it); the
   * router entry dies with the agent.
   */
  async discardAgent(this: DesktopHost, agent: StdioAgent): Promise<void> {
    const host = this.hostForAgent(agent);
    for (const [key, a] of this.agents) {
      if (a === agent) this.agents.delete(key);
    }
    this.agentHosts.delete(agent);
    this.agentWorktreeInfo.delete(agent);
    if (agent.sessionId) {
      try {
        this.clientFor(host).router.unregister(agent.sessionId);
      } catch {
        // Client may already be gone; best-effort
      }
    }
    await this.destroyAgent(agent, "discardAgent");
  }

/**
   * 一条会话在 daemon 里已经不存在了（其它客户端 destroy 了它），但本端 pool
   * 里还挂着它的 agent、会话索引里还留着条目。
   *
   * 发现点只有一处：给分屏拉首屏消息时 bridge 回 `Session not found`——pool
   * 里的 agent 是僵尸，`handleSelectSession` 的「活 agent 直接切」分支因此不会
   * 走历史会话的恢复路径（那条路本就有「不可恢复即移除条目」的收尾，见
   * runPaneRestore），点它只会得到一次失败的读 + keepMessages，界面上看不出
   * 任何反应。这里把桌面端自己删除会话时的**本地善后**补上：条目、草稿、分屏
   * 绑定一起作废，sole 分屏回落新会话态并 toast 说明。
   *
   * 不碰工作树：别处删除时是否同时删了工作树本地无从得知，本地再删一次可能删掉
   * 正在用的目录。
   */
  async forgetVanishedSession(this: DesktopHost, agent: StdioAgent): Promise<void> {
    const sessionId = agent.sessionId;
    if (!sessionId) return;
    const host = this.hostForAgent(agent);
    const boundPaneIds = this.panes
      .filter((p) => p.agent === agent || p.agent?.sessionId === sessionId)
      .map((p) => p.paneId);

    // 与 handleDeleteSession 同样的两条僵尸引用：Ctrl+Tab 的冻结顺序，以及
    // 还在路上的恢复（它落地后会把自己重新登记回索引，见 spec「恢复加载期间
    // 删除会话」）。
    this.sessionCycleSnapshot = null;
    this.sessionCycleIndex = -1;
    for (const pane of this.panes) {
      if (this.pendingRestores.get(pane.paneId)?.sessionId === sessionId) {
        this.pendingRestores.delete(pane.paneId);
      }
    }

    // 先同步摘掉 pool 里的引用，再解绑分屏：否则 bindAgentToPane 会把僵尸
    // agent 当「无内容的新会话」再 discard 一次，重复 destroy。
    for (const [key, a] of this.agents) {
      if (a === agent) this.agents.delete(key);
    }
    this.agentHosts.delete(agent);
    this.agentWorktreeInfo.delete(agent);
    try {
      this.clientFor(host).router.unregister(sessionId);
    } catch {
      // Client may already be gone; best-effort
    }

    this.configStore.removeSession(sessionId);
    // 与 handleDeleteSession 同一条收尾：会话没了，屏幕上那条系统通知与角标
    // 计数里的一席都得跟着走（spec desktop-notifications.md 故事 1 场景 7 / 故事
    // 4 场景 1「不得残留」）。
    this.notifications.close({ host, sessionId });
    this.inputDrafts.delete(`session:${sessionId}`);
    this.refreshSessionTree();
    this.showToast({ message: "该会话已被删除，已从会话列表移除" });

    let resetSolePane = false;
    for (const paneId of boundPaneIds) {
      this.terminalManager.killForPane(paneId);
      if (this.panes.length > 1) {
        this.handleClosePane(paneId);
      } else {
        this.bindAgentToPane(paneId, null);
        resetSolePane = true;
      }
    }
    // destroy 慢（transcript 落盘、子代理 / MCP 清理），后台跑；解绑已经在
    // 上面做完，不会挡住下面的回落推送。
    void this.destroyAgent(agent, `forget vanished session ${sessionId}`);
    // sole 分屏回落新会话态（关闭多出来的分屏时 handleClosePane 自己会推
    // panes，不需要再补一刀）。
    if (resetSolePane) {
      await this.handleNewSession(boundPaneIds[0], true);
    }
  }

/**
   * Detach every agent of a host from the pool WITHOUT destroying it — the
   * session keeps running on the remote daemon (真后台) and is re-attached
   * through a fresh tunnel on the next access. Pane bindings are released to
   * the new-session state (the picker stays on the remote host); sidebar
   * running/waiting markers vanish because a disconnected host cannot report
   * live state, which is also what a dead daemon looks like (spec scenario 10).
   */
  dropHostAgents(this: DesktopHost, host: string): void {
    const released = new Set<StdioAgent>();
    for (const [key, agent] of this.agents) {
      if (this.hostForAgent(agent) === host) {
        this.agents.delete(key);
        released.add(agent);
      }
    }
    for (const agent of released) {
      // 这个 host 上的会话本机已经够不着了，不该再为它保活（spec
      // desktop-keep-awake 故事 2 场景 9：远端执行不算本机工作）。与
      // destroyAgent 同一套清理：摘来源、不宣示、删反查表里的强引用。
      const keepAwakeKey = this.keepAwakeKeys.get(agent);
      if (keepAwakeKey !== undefined) {
        this.keepAwake.forgetSession(keepAwakeKey);
        this.keepAwakeKeys.delete(agent);
        this.keepAwakeAgentByKey.delete(keepAwakeKey);
      }
      this.agentHosts.delete(agent);
      this.agentWorktreeInfo.delete(agent);
      // 宿主断连：本机再也收不到它的任务状态，蓝点跟 running/waiting 一起消失。
      this.backgroundWorkAgents.delete(agent);
      this.confirmationToastAgents.delete(agent);
      for (const [confirmationId, p] of this.pendingConfirmations) {
        if (p.agent === agent) this.pendingConfirmations.delete(confirmationId);
      }
    }
    for (const pane of this.panes) {
      if (pane.agent && released.has(pane.agent)) {
        this.bindAgentToPane(pane.paneId, null);
        this.workflowRuns.delete(pane.paneId);
      }
    }
    if (released.size > 0) {
      // 这个 host 上的会话此刻都够不着了，它们的通知留着只会把人叫到一个
      // 连不上的会话（service 的 `closeHost` 正是为这条准备的）。
      this.notifications.closeHost(host);
      this.refreshSessionTree();
      this.pushPanes();
    }
  }
}
