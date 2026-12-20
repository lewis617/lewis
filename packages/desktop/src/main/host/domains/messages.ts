/**
 * DesktopHost domain module: messages.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import type { DesktopHost } from "../../desktopHost";
import * as fs from "fs";
import { MESSAGE_PAGE_SIZE } from "@lewis617/lewis/host";
import type { Message, SessionMetadata, ConfiguredModel, MessageWindow, MessageWindowResult, BtwHistoryTurn, TranscriptOutlineEntry } from "@lewis617/lewis/host";
import { LOCAL_HOST } from "../../sshHosts";
import { RemoteHostUnreachableError } from "../../remoteHosts";
import { NewSessionOutcome } from "../shared";
import { StdioAgent } from "../../daemon/stdioAgent";

export class MessagesDomain {
/** Insert a host-generated system message into a pane's chat stream (focused pane by default). */
  pushSystemMessage(this: DesktopHost, content: string, paneId?: string): void {
    const targetPaneId = paneId ?? this.focusedPaneId;
    const message = {
      id: `host-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: "assistant",
      blocks: [{ type: "text", content }],
      timestamp: new Date().toISOString(),
    } as unknown as Message;
    // Renderer-only: this row exists nowhere else (not in the CLI's thread, not
    // in the host — the host holds no list), so it lives as long as the
    // renderer's copy does and disappears on the next full push. Accepted: it
    // is a transient notice about an action that just failed, not history.
    this.postMessage({
      command: "appendMessage",
      paneId: targetPaneId,
      message,
    });
  }

/**
   * Pull the authoritative message list and push it to the pane's webview as
   * `updateMessages`. The array is discarded right after the post (spec
   * ui/message-rendering-system.md「宿主不保留消息内容，用的时候现取」).
   *
   * The only caller left is a fallback: a CLI too old to carry the compact
   * block's message. Everything else (first screen, session switch, reload,
   * `/rewind`) goes through `pushPaneSessionState`, which pulls the same way but
   * also rebuilds the rest of the snapshot. Binding is re-checked after the RPC
   * — the agent may have been rebound while the request was in flight.
   */
  async pullAndPushMessages(
    this: DesktopHost,
    agent: StdioAgent,
    paneId: string,
  ): Promise<void> {
    const { page } = await this.pullMessages(agent);
    // A failed pull must not arrive as an empty list: the pane would read it as
    // "this conversation is gone" and blank the screen.
    if (!page) return;
    if (this.agentForPane(paneId) === agent) {
      this.postMessage({
        command: "updateMessages",
        paneId,
        messages: page.messages,
        hasEarlier: page.hasMore === true,
      });
    }
  }

/**
   * 现取一页（默认首屏那一页：最近 `MESSAGE_PAGE_SIZE` 条 + 还有没有更早）。
   * 调用方用完即弃，宿主不留引用；失败时回 `{ error }`，由调用方维持界面现状
   * （绝不推空列表）。错误原样带出是因为「会话在托管进程里已经不存在」这一种
   * 失败要触发清理（见 pushPaneSessionState），与暂时的读失败分开处理。
   */
  async pullMessages(
    this: DesktopHost,
    agent: StdioAgent,
    window: MessageWindow = { limit: MESSAGE_PAGE_SIZE },
  ): Promise<{ page?: MessageWindowResult; error?: unknown }> {
    try {
      // 带窗口取数走分页回包（`messages` + `hasMore`）；宿主只转手，不留引用。
      return { page: (await agent.getMessages(window)) as MessageWindowResult };
    } catch (error) {
      console.warn("[DesktopHost] getMessages failed:", error);
      return { error };
    }
  }

/**
   * 上翻取更早的一页（spec ui/message-rendering-system.md「首屏一页，上翻按需
   * 取更早」）：SDK 从转录读，宿主原样转给页面。失败时回空页 + `hasMore: false`
   * 之外的信号——页面据此**停止**再要，而不是把一次读盘抖动当成「没有更早」之后
   * 永远翻不动（下一次滚到顶会重试）。
   */
  async handleLoadEarlierMessages(
    this: DesktopHost,
    before: string,
    requestId: string,
    limit: number | undefined,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    let messages: Message[] = [];
    let hasMore = false;
    let anchorLost = false;
    let truncated = false;
    if (agent) {
      try {
        const page = (await agent.getMessages({
          before,
          // 填窗一次要几页的量（800），上翻一页 200：页面给多少就用多少，不给
          // 按默认页大小。SDK 侧 `normaliseLimit` 会收到 1..1000 之间。
          limit: limit ?? MESSAGE_PAGE_SIZE,
        })) as MessageWindowResult;
        messages = page.messages;
        hasMore = page.hasMore === true;
        anchorLost = page.anchorLost === true;
        truncated = page.truncated === true;
      } catch (error) {
        console.warn("[DesktopHost] 取更早的消息失败:", error);
      }
    }
    // 绑定可能在这期间变了：那一页属于另一条会话，不能接到当前列表前面。
    if (this.agentForPane(pid) !== agent) return;
    this.postMessage({
      command: "earlierMessages",
      paneId: pid,
      requestId,
      messages,
      hasMore,
      ...(anchorLost ? { anchorLost: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  }

/**
   * 会话消息大纲的索引（spec ui/transcript-outline.md 场景 16）：整份转录里每条
   * 带文本用户消息的 id 与文本首段。
   *
   * 失败不报错、给空数组：页面拿不到索引时会退回到「只列已加载的消息」（场景
   * 20），把一次读盘抖动升级成「大纲整个消失」比少画几个刻度糟糕得多。
   */
  async handleGetTranscriptOutline(
    this: DesktopHost,
    requestId: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    let items: TranscriptOutlineEntry[] = [];
    if (agent) {
      try {
        items = await agent.getTranscriptOutline();
      } catch (error) {
        console.warn("[DesktopHost] 取会话消息大纲失败:", error);
      }
    }
    // 读盘期间可能换了绑定：那份索引属于上一个会话，不能画进当前这条。
    if (this.agentForPane(pid) !== agent) return;
    this.postMessage({
      command: "transcriptOutline",
      paneId: pid,
      requestId,
      items,
    });
  }

/**
   * 大纲点了一条**还没加载**的刻度（场景 17）：从锚点往后取一页（锚点含在这一
   * 页里）。回包带着 `hasLater`——页面据此知道窗口停在了历史里，底部入口要按
   * 「回到最新一页」处理（场景 18）。
   */
  async handleLoadMessagePage(
    this: DesktopHost,
    from: string | undefined,
    requestId: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    let messages: Message[] = [];
    let hasMore = false;
    let hasLater = false;
    let anchorLost = false;
    let truncated = false;
    if (agent) {
      try {
        // 不带 `from` = 尾页（「回到最新一页」，场景 18）：它和首屏取的是同一页，
        // 只是这一次由页面主动要，而不是等宿主推快照。
        const page = (await agent.getMessages({
          ...(from === undefined ? {} : { from }),
          limit: MESSAGE_PAGE_SIZE,
        })) as MessageWindowResult;
        messages = page.messages;
        hasMore = page.hasMore === true;
        hasLater = page.hasLater === true;
        anchorLost = page.anchorLost === true;
        truncated = page.truncated === true;
      } catch (error) {
        console.warn("[DesktopHost] 跳转到历史消息失败:", error);
      }
    }
    if (this.agentForPane(pid) !== agent) return;
    this.postMessage({
      command: "messagePage",
      paneId: pid,
      requestId,
      ...(from === undefined ? {} : { from }),
      messages,
      hasMore,
      hasLater,
      ...(anchorLost ? { anchorLost: true } : {}),
      ...(truncated ? { truncated: true } : {}),
    });
  }

async handleSendMessage(
    this: DesktopHost,
    text: string,
    images?: Array<{ data: string; mediaType: string }>,
    force?: boolean,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    if (!agent) {
      this.pushSystemMessage("请先选择工作目录", pid);
      return;
    }

    try {
      const processedImages = images?.length
        ? images.map((image) => ({
            path: image.data,
            mimeType: image.mediaType,
          }))
        : undefined;

      if (text.startsWith("!")) {
        await agent.bang(text.slice(1));
      } else {
        await agent.sendMessage(text, processedImages, force ?? false);
      }
    } catch (error) {
      console.error("[DesktopHost] 发送消息失败:", error);
      this.pushSystemMessage(
        `发送消息失败: ${error}。详情见 ~/.lewis/logs/daemon.log`,
        pid,
      );
    }
  }

/**
   * New session in a pane (FR-031/032): spawn a fresh agent and bind it to the
   * pane WITHOUT aborting, clearing or destroying the previous one — background
   * sessions keep generating. No-op when the pane's session is already empty.
   * `backOffOnRestore` is set by the delete-session flow: its automatic
   * replacement must yield to a historical session the user selected while the
   * delete was in flight (the pane's agent is still null during the restore,
   * so the generic stale-guard below cannot see the selection).
   */
  async handleNewSession(
    this: DesktopHost,
    paneId?: string,
    backOffOnRestore = false,
  ): Promise<NewSessionOutcome> {
    const pid = paneId ?? this.focusedPaneId;
    const active = this.agentForPane(pid);
    // New session cwd = the most recently user-selected repo root (recents),
    // decoupled from the previous session's state (worktree session, bash cd,
    // etc.). See desktop-sessions.md「会话管理」scenario 8. No fallback to
    // this.workdir — it follows the focused pane and could be a worktree path.
    // The host is the pane's pending picker host (spec scenario 1/9).
    const host = this.hostState.get(pid) ?? LOCAL_HOST;
    const dir = this.firstExistingRecentWorkdir(host);
    if (!dir) {
      // No recents — the user never picked a directory (scenario 10). The 新对话
      // entry must still work: release the pane to the blank new-session state
      // (workdir picker shows the "选择工作目录…" placeholder) instead of
      // silently dropping the click. A real session's agent is not blank, so it
      // stays in the pool and remains re-selectable from the sidebar; only a
      // blank agent is discarded by bindAgentToPane. Sending a message here is
      // still intercepted by handleSendMessage's 请先选择工作目录 guard.
      if (backOffOnRestore && this.pendingRestores.has(pid)) return "failed";
      this.bindAgentToPane(pid, null);
      this.workdir = undefined;
      this.postMessage({
        command: "updateWorkdir",
        paneId: pid,
        workdir: undefined,
      });
      this.sendWorkdirState();
      this.pushPanes();
      await this.pushPaneSessionState(pid);
      return "no-workdir";
    }
    // No no-op guard for an already-empty active session: clicking 新对话 is an
    // explicit intent, and the blank agent is discarded by bindAgentToPane when
    // replaced (delete-sole-session auto-replacement used to make the button a
    // silent dead click — user feedback "点不动").
    try {
      const agent = await this.spawnAgent({ host, workdir: dir });
      // Spawning is slow (agent init) — the user may have selected another
      // session meanwhile; don't clobber their view, and destroy the
      // just-spawned agent so it doesn't linger orphaned in the pool.
      if (this.agentForPane(pid) !== active) {
        await this.discardAgent(agent);
        return "failed";
      }
      if (backOffOnRestore && this.pendingRestores.has(pid)) {
        // The user selected a historical session while the delete was in
        // flight — its restore owns this pane. Destroy the just-spawned
        // agent so it doesn't linger orphaned in the pool.
        await this.discardAgent(agent);
        return "failed";
      }
      await this.activateAgentInPane(pid, agent);
      return "ok";
    } catch (error) {
      console.error("[DesktopHost] 新建对话失败:", error);
      this.pushSystemMessage(`新建对话失败: ${error}`, pid);
      return "failed";
    }
  }

/**
   * New session in a fresh pane (对话 → 并排新对话, CmdOrCtrl+Shift+N): same
   * workdir rule as 新对话 (most recently used
   * real directory), but the session opens side-by-side instead of replacing
   * the focused pane. An already-empty new-session pane is focused instead of
   * duplicated; placement/overflow follows insertNewPane's rules.
   */
  async handleNewSessionInNewPane(this: DesktopHost): Promise<void> {
    const host = this.hostState.get(this.focusedPaneId) ?? LOCAL_HOST;
    const dir = this.firstExistingRecentWorkdir(host);
    // An already-empty new-session pane is focused instead of duplicated —
    // checked before the dir lookup so an empty recents list can't dead-end
    // the entry (scenario 10): the new pane is still created, just without a
    // bound agent until the user picks a directory.
    // 空分屏也要看得见才复用：收起的那个聚焦不了（场景 3）。
    const empty = this.visiblePanes().find((p) => {
      const a = p.agent;
      return !a || !this.hasMessageContent(a);
    });
    if (empty) {
      this.handleFocusPane(empty.paneId);
      this.postMessage({ command: "focusInput", paneId: empty.paneId });
      return;
    }
    const paneId = this.insertNewPane();
    if (!paneId) return;
    if (!dir) {
      // No recents — the user never picked a directory (scenario 10). Insert a
      // blank new-session pane (workdir picker shows the "选择工作目录…"
      // placeholder) without spawning an agent; sending a message here is still
      // intercepted by handleSendMessage's 请先选择工作目录 guard.
      this.workdir = undefined;
      this.postMessage({
        command: "updateWorkdir",
        paneId,
        workdir: undefined,
      });
      this.sendWorkdirState();
      await this.pushPaneSessionState(paneId);
      return;
    }
    try {
      const agent = await this.spawnAgent({ host, workdir: dir });
      // Spawning is slow (agent init) — the pane may have been closed meanwhile.
      // Destroy the just-spawned agent so it doesn't linger orphaned in the pool.
      if (!this.panes.some((p) => p.paneId === paneId)) {
        await this.discardAgent(agent);
        return;
      }
      await this.activateAgentInPane(paneId, agent);
    } catch (error) {
      console.error("[DesktopHost] 新建分屏对话失败:", error);
      this.pushSystemMessage(`新建对话失败: ${error}`, paneId);
    }
  }

/**
   * Drop whatever is still queued because the conversation is being replaced
   * (config rebuild) — not because the user pressed Stop: a plain interrupt
   * keeps the queue and drains it afterwards (core/agent-lifecycle.md
   * 中断只中止当前轮).
   */
  async clearQueue(this: DesktopHost): Promise<void> {
    for (const pane of this.panes) {
      const agent = pane.agent;
      if (agent && agent.queuedMessages.length > 0) {
        try {
          await agent.abortMessage({ clearQueue: true, resumeQueue: false });
        } catch (error) {
          // The pane's session may be gone (recreate failed above) — one dead
          // session must not fail the rest of the queue drain.
          console.error("[DesktopHost] 中止排队消息失败:", error);
        }
      }
    }
  }

async handleRestoreSession(this: DesktopHost, sessionId: string): Promise<void> {
    if (!sessionId) return;
    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    const workdir = entry
      ? entry.worktree
        ? entry.cwd
        : entry.workdir
      : this.workdir;
    if (workdir) await this.handleSelectSession(workdir, sessionId);
  }

async handleListRewindCheckpoints(this: DesktopHost, paneId?: string): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    let checkpoints: Array<{ id: string; content: string }> = [];
    try {
      if (agent) {
        checkpoints = (await agent.listRewindCheckpoints()).checkpoints;
      }
    } catch (error) {
      console.error("[DesktopHost] 获取回滚点失败:", error);
    }
    this.postMessage({
      command: "rewindCheckpoints",
      paneId: pid,
      checkpoints,
    });
  }

async handleGetConfiguredModels(this: DesktopHost, paneId?: string): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    let models: ConfiguredModel[] = [];
    let currentModel: string | undefined;
    try {
      if (agent) {
        ({ models, currentModel } = await agent.getConfiguredModels());
      }
    } catch (error) {
      console.error("[DesktopHost] 获取模型列表失败:", error);
    }
    this.postMessage({
      command: "configuredModels",
      paneId: pid,
      models,
      currentModel,
    });
  }

async handleSetModel(this: DesktopHost, model: string, paneId?: string): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    try {
      await this.agentForPane(pid)?.setModel(model);
    } catch (error) {
      console.error("[DesktopHost] 设置模型失败:", error);
    }
  }

async handleAskBtw(
    this: DesktopHost,
    question: string,
    requestId?: string,
    history?: BtwHistoryTurn[],
    paneId?: string,
    segmentId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    if (!agent) {
      this.postMessage({
        command: "btwError",
        paneId: pid,
        question,
        requestId,
        error: "智能体未初始化",
      });
      return;
    }
    try {
      const answer = await agent.askBtw(question, {
        requestId,
        history,
        segmentId,
      });
      this.postMessage({
        command: "btwResponse",
        paneId: pid,
        question,
        requestId,
        answer,
      });
    } catch (error) {
      console.error("[DesktopHost] 旁路提问失败:", error);
      this.postMessage({
        command: "btwError",
        paneId: pid,
        question,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

/**
   * `/rewind`：截断完成后重取**首屏那一页**推给界面（spec
   * ui/message-rendering-system.md「宿主不保留消息内容，用的时候现取」场景 6）——
   * 宿主手里没有数组可定位锚点、也没有可截断的东西，边界的唯一来源是 SDK 的回执与
   * 随之现取的那一页。回滚到很早的消息时，那一页之前的历史由用户上翻再要，不在
   * 这一刻整份构造一遍。`rewindResult` 仍照发：它负责清掉界面那份的乐观态并交代
   * 失败。
   *
   * 客户端没带 `requestId`（旧的远程页 / 旧 webview 包）走同一条重拉路径——它收
   * 不到回执，只能靠快照更新。
   */
  async handleRewindToMessage(
    this: DesktopHost,
    messageId: string,
    requestId?: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    if (!agent || !this.mainWindow) return;
    // The webview already showed the confirmation dialog — execute directly.
    try {
      const { inputContent } = await agent.rewindToMessage(messageId);
      this.inputDrafts.set(this.draftKeyForPane(pid), inputContent);
      if (requestId) {
        this.postMessage({
          command: "rewindResult",
          paneId: pid,
          requestId,
          messageId,
          ok: true,
        });
      }
      // pushPaneSessionState 内部现取列表：推出去的就是回滚后的真实边界。
      await this.pushPaneSessionState(pid);
      this.postMessage({ command: "focusInput", paneId: pid });
      this.postMessage({ command: "scrollToBottom", paneId: pid });
    } catch (error) {
      console.error("[DesktopHost] 回滚会话失败:", error);
      if (requestId) {
        this.postMessage({
          command: "rewindResult",
          paneId: pid,
          requestId,
          messageId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.pushSystemMessage(`回滚失败: ${error}`, pid);
    }
  }

/**
   * Fork 新会话：切点由界面给（spec ui/message-actions.md 故事 3），SDK 会把它
   * 挪到那一轮的末尾再复制，宿主不校验锚点、也不截断什么。**不给切点**就是输入框
   * 里的 `/branch`——从末尾整段复制（spec commands/branch-command.md「在界面里也
   * 能整段另开一条」），两条入口在宿主这一侧是同一次调用。
   *
   * **生成期间照常可 Fork**：桌面端能同时持有两条会话，所以 SDK 那边走 `"detach"`
   * 档——只落一份新转录，原会话那一轮照旧跑完。这边再 `spawnAgent` 把新会话绑到
   * 这个 pane 上（bridge 已按 id 把它注册成 live entry，这一步只是多拉一个 client，
   * 不会重复创建）。列表由 `pushPaneSessionState` 现取首屏那一页 —— 此刻这个 pane
   * 的当前会话已经是新建的那一个。`onSessionIdChange` 登记索引时不带标题，不补的话
   * 侧边栏会多出一条空标题的对话；标题由 SDK 从源会话的标题派生，直接用它。
   *
   * 草稿不用清：草稿按 sessionId 取键，换了会话就是另一格，本来就是空的。
   */
  async handleForkSession(
    this: DesktopHost,
    messageId: string | undefined,
    requestId?: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    if (!agent) {
      if (requestId) {
        this.postMessage({
          command: "forkResult",
          paneId: pid,
          requestId,
          ...(messageId !== undefined ? { messageId } : {}),
          ok: false,
          error: "当前没有可用的会话",
        });
      }
      return;
    }
    try {
      const created = await agent.branchSession(messageId);
      if (!created) {
        // `detach` 档下「正在生成」不再是失败（spec ui/message-actions.md 故事 3
        // 场景 8），剩下的这一种是空对话。
        throw new Error("当前对话还没有可复制的消息");
      }
      // 派生会话另开一路承载：`detach` 档里原 agent 一个字段都没动，它继续跑正在
      // 跑的那一轮（与 `handleNewSession` 的「后台会话照旧生成」同一套）；新会话按
      // 「重挂一条已有会话」绑到这个 pane 上——bridge 那边已经把它注册成 live
      // entry，这里只是再拉一个 client 指向它，不会重复创建。
      const fresh = await this.spawnAgent({
        host: this.hostForAgent(agent),
        workdir: agent.sessionCwd,
        sessionId: created.sessionId,
      });
      this.registerSessionInIndex(fresh, created.sessionId, created.title);
      this.refreshSessionTree();
      await this.activateAgentInPane(pid, fresh);
      if (requestId) {
        this.postMessage({
          command: "forkResult",
          paneId: pid,
          requestId,
          ...(messageId !== undefined ? { messageId } : {}),
          ok: true,
          // 页面用它在提示里点名「已复制为「X」」。
          title: created.title,
        });
      }
      // 走到这里 Fork 已经**成功**：会话换了、索引登记了。下面的收尾（推首屏、
      // 抢焦点）再失败也不能回 ok:false —— 那会让用户以为没切成、再点一次，
      // 于是真的多出一条会话。
      try {
        await this.pushPaneSessionState(pid);
        this.postMessage({ command: "focusInput", paneId: pid });
        this.postMessage({ command: "scrollToBottom", paneId: pid });
      } catch (tailError) {
        console.error("[DesktopHost] Fork 已成功，刷新 pane 失败:", tailError);
      }
    } catch (error) {
      console.error("[DesktopHost] Fork 会话失败:", error);
      if (requestId) {
        this.postMessage({
          command: "forkResult",
          paneId: pid,
          requestId,
          ...(messageId !== undefined ? { messageId } : {}),
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      this.pushSystemMessage(`Fork 失败: ${error}`, pid);
    }
  }

/**
   * 新对话要落在的目录：最近目录里**第一个还在的**那一份。
   *
   * 目录被删掉（或外接盘拔掉）之后 `recents[0]` 仍留在列表里，而 CLI 不校验
   * workdir —— 照旧 spawn 会把分屏变成「空白会话 + 目录缺失」，输入框被恢复提示
   * 顶掉（用户上报的「文件夹被删后，点击新建会有问题」）。这里跳过不存在的那些，
   * 让新对话落在下一个可用的最近目录上；一个都不在就退到「请选择工作目录」的空白
   * 态（spec 场景 10），那份记录也不删 —— 目录可能只是暂时不可见。
   *
   * 远端主机不探测：列表是缓存，探一次要过隧道，而远端的空白会话不会挂恢复提示
   * （`folderMissingFor` 只判本地），落在那儿没有死路。
   */
  firstExistingRecentWorkdir(this: DesktopHost, host: string): string | undefined {
    const recents = this.configStore?.getRecentWorkdirsForHost(host) ?? [];
    if (host !== LOCAL_HOST) return recents[0];
    return recents.find((dir) => fs.existsSync(dir));
  }

/**
   * Mark the agent as having produced content and answer "was this the first
   * time?". `hasMessageContent` is what the renderer receives as
   * `desktopPanes[].hasContent`, so the first flip has to be pushed — otherwise
   * a session created in this run keeps the stale `false` from its spawn, and a
   * later `/rewind` back to the first message (empty list) would still look like
   * a brand-new session there.
   */
  noteContentReceived(this: DesktopHost, agent: StdioAgent): boolean {
    const first = !this.everReceivedMessage.has(agent);
    this.everReceivedMessage.add(agent);
    // 有新内容 = 这个会话在推进，不是卡住了（spec desktop-keep-awake 故事 2
    // 场景 5 的停滞判定从这里算）。
    this.noteLocalProgress(agent);
    return first;
  }

hasMessageContent(this: DesktopHost, agent: StdioAgent): boolean {
    if (agent.isStreaming) return true;
    if (this.everReceivedMessage.has(agent)) return true;
    const sessionId = agent.sessionId;
    if (!sessionId) return false;
    return this.configStore
      .getSessionIndex()
      .some((e) => e.sessionId === sessionId);
  }

/**
   * A content-less, non-streaming agent is new-session scaffolding: no session
   * index entry, so the sidebar can never bring it back. Such agents must be
   * destroyed when their pane releases them, or the pool accumulates orphans.
   *
   * The empty case is NOT "the list is empty" — a background conversation that
   * never delivered an event while off-screen has an empty *view* but is still
   * a live conversation (`hasMessageContent`). Treating the two the same would
   * delete a live session on the next rebind.
   */
  isBlankAgent(this: DesktopHost, agent: StdioAgent): boolean {
    return !this.hasMessageContent(agent);
  }

/** Re-register an agent under a new sessionId (keys are host-scoped). */
  rekeyAgent(this: DesktopHost, agent: StdioAgent, newSessionId: string): void {
    const host = this.hostForAgent(agent);
    let oldKey: string | undefined;
    for (const [key, a] of this.agents) {
      if (a === agent) {
        oldKey = key;
        break;
      }
    }
    const newKey = this.agentKey(host, newSessionId);
    if (oldKey && oldKey !== newKey) {
      this.agents.delete(oldKey);
    }
    this.agents.set(newKey, agent);
  }

/**
   * Open a directory as a new session (FR-031). Existing agents are never
   * destroyed — every live session keeps running in the background — but this
   * always spawns a fresh agent: picking a directory means "start a new
   * conversation here", never "go back to the one already open in this
   * directory" (returning to an existing conversation is the sidebar's job).
   * See desktop-sessions.md「会话管理」scenario 22.
   */
  async activateWorkdir(this: DesktopHost, opts: {
    host?: string;
    dir: string;
    paneId?: string;
  }): Promise<void> {
    const { dir } = opts;
    const host = opts.host ?? LOCAL_HOST;
    const paneId = opts.paneId ?? this.focusedPaneId;
    this.workdir = dir;
    // 两份都记：本地这份是旧版机器（没有 `getRecentWorkdirs`）的回退，机器那份
    // 才是跨客户端共用的真相（spec core/recent-workdirs.md）。
    this.configStore.addRecentWorkdir({ host, path: dir });
    void this.rememberWorkdirOnHost(host, dir);

    try {
      const agent = await this.spawnAgent({ host, workdir: dir });
      await this.activateAgentInPane(paneId, agent);
    } catch (error) {
      this.showToast({
        message: `初始化失败：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
    }
  }

// ------------------------------------------------------------------

  throttledStreamingContentUpdate(
    this: DesktopHost,
    paneId: string,
    messageId: string,
    chunk: string,
    stage: "streaming" | "end",
  ): void {
    const t = this.paneThrottle(paneId);
    if (stage === "end") {
      if (t.streamingContentTimer) {
        clearTimeout(t.streamingContentTimer);
        t.streamingContentTimer = undefined;
      }
      // Flush any chunks still pending inside the cooldown window first
      if (t.pendingStreamingContent) {
        this.postMessage({
          command: "updateStreamingContent",
          paneId,
          ...t.pendingStreamingContent,
          stage: "streaming",
        });
        t.pendingStreamingContent = undefined;
      }
      this.postMessage({
        command: "updateStreamingContent",
        paneId,
        messageId,
        chunk,
        stage,
      });
      return;
    }

    // window-concat: merge all chunks arriving within the cooldown window so
    // no delta is lost (dropping a delta would permanently lose content).
    if (t.pendingStreamingContent) {
      t.pendingStreamingContent.chunk += chunk;
    } else {
      t.pendingStreamingContent = { messageId, chunk };
    }
    if (!t.streamingContentTimer) {
      // leading edge: fire the current delta immediately, then reset pending so
      // the trailing edge only carries chunks arriving within this window
      // (otherwise the leading chunk would be appended twice by the reducer).
      this.postMessage({
        command: "updateStreamingContent",
        paneId,
        ...t.pendingStreamingContent,
        stage,
      });
      t.pendingStreamingContent = undefined;
      t.streamingContentTimer = setTimeout(() => {
        if (t.pendingStreamingContent) {
          this.postMessage({
            command: "updateStreamingContent",
            paneId,
            ...t.pendingStreamingContent,
            stage: "streaming",
          });
          t.pendingStreamingContent = undefined;
        }
        t.streamingContentTimer = undefined;
      }, 16);
    }
  }

throttledStreamingReasoningUpdate(
    this: DesktopHost,
    paneId: string,
    messageId: string,
    chunk: string,
    stage: "streaming" | "end",
  ): void {
    const t = this.paneThrottle(paneId);
    if (stage === "end") {
      if (t.streamingReasoningTimer) {
        clearTimeout(t.streamingReasoningTimer);
        t.streamingReasoningTimer = undefined;
      }
      // Flush any chunks still pending inside the cooldown window first
      if (t.pendingStreamingReasoning) {
        this.postMessage({
          command: "updateStreamingReasoning",
          paneId,
          ...t.pendingStreamingReasoning,
          stage: "streaming",
        });
        t.pendingStreamingReasoning = undefined;
      }
      this.postMessage({
        command: "updateStreamingReasoning",
        paneId,
        messageId,
        chunk,
        stage,
      });
      return;
    }

    // window-concat: merge all chunks arriving within the cooldown window so
    // no delta is lost (dropping a delta would permanently lose content).
    if (t.pendingStreamingReasoning) {
      t.pendingStreamingReasoning.chunk += chunk;
    } else {
      t.pendingStreamingReasoning = { messageId, chunk };
    }
    if (!t.streamingReasoningTimer) {
      // leading edge: fire the current delta immediately, then reset pending so
      // the trailing edge only carries chunks arriving within this window
      // (otherwise the leading chunk would be appended twice by the reducer).
      this.postMessage({
        command: "updateStreamingReasoning",
        paneId,
        ...t.pendingStreamingReasoning,
        stage,
      });
      t.pendingStreamingReasoning = undefined;
      t.streamingReasoningTimer = setTimeout(() => {
        if (t.pendingStreamingReasoning) {
          this.postMessage({
            command: "updateStreamingReasoning",
            paneId,
            ...t.pendingStreamingReasoning,
            stage: "streaming",
          });
          t.pendingStreamingReasoning = undefined;
        }
        t.streamingReasoningTimer = undefined;
      }, 16);
    }
  }

async handleSelectSession(
    this: DesktopHost,
    workdir: string,
    sessionId: string,
    paneId?: string,
    hostOverride?: string,
  ): Promise<void> {
    if (!workdir || !sessionId) return;
    const pid = paneId ?? this.focusedPaneId;
    const pane = this.panes.find((p) => p.paneId === pid);
    if (!pane) return;
    if (pane.agent?.sessionId === sessionId) return; // already shown in this pane
    // An older restore for this pane is still heading to the same session —
    // clicking again must not restart the SSH connect + transcript replay.
    if (this.pendingRestores.get(pid)?.sessionId === sessionId) return;

    // One session, one pane — refocus where it's already visible. A pane the
    // layout parked is not visible: clicking the session in the sidebar brings
    // it into the focused pane (the plain-click rule) instead of handing focus
    // to a pane the user cannot see (spec「窗口变窄时分屏让位」场景 7).
    const otherPane = this.visiblePanes().find(
      (p) => p.agent?.sessionId === sessionId,
    );
    if (otherPane) {
      this.handleFocusPane(otherPane.paneId);
      this.postMessage({ command: "focusInput", paneId: otherPane.paneId });
      return;
    }
    this.releaseParkedBinding(sessionId);

    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    // An indexed session's own host is authoritative; a session picked off disk
    // (`/resume`) has no entry and brings its host from the requesting pane.
    const host = entry?.host ?? hostOverride ?? LOCAL_HOST;
    // Where to spawn. An index entry knows the session's real cwd (the worktree
    // path for a worktree session), so it wins over the `workdir` the caller
    // passed: a `/resume` pick carries the session's own metadata off disk,
    // while the index is what this app has been maintaining. `workdir` remains
    // the answer for a session it has never seen (CLI / another client) and for
    // entries persisted before `cwd` existed.
    const targetDir =
      entry?.cwd ?? entry?.worktree?.path ?? entry?.workdir ?? workdir;

    // A live agent activates with zero network round trips — checked before
    // the optimistic switch, so clicking a session that is already running
    // (e.g. streaming in a background pane) never waits for an SSH probe.
    const live = this.agents.get(this.agentKey(host, sessionId));
    if (live) {
      this.hostState.set(pid, host);
      await this.activateAgentInPane(pid, live);
      return;
    }

    // Historical session: switch the pane to the target immediately behind the
    // sweep overlay, then spawn + restore in the background — the SSH connect
    // and transcript replay can take seconds on a remote host. The token guard
    // aborts the restore if the user picks/activates something else first.
    // Carry the entry's worktree info so re-registration keeps the session
    // grouped under the repo root (and recents free of the ephemeral path).
    this.startPaneRestore(pid, { sessionId, workdir: targetDir, host });

    void (async () => {
      // The directory probe rides the host's daemon tunnel (`listDirectories`
      // RPC) — it must run behind the overlay, not in front of the pane
      // switch, or the user waits for the probe before the "selected"
      // feedback (desktop-sessions.md「历史会话即时进入」scenario 2).
      let exists: boolean;
      try {
        exists = await this.pathExistsOn(host, targetDir);
      } catch (error) {
        if (error instanceof RemoteHostUnreachableError) {
          // Host unreachable is not a verdict about the directory: cancel the
          // restore overlay but keep the session index entry and recents.
          if (this.pendingRestores.get(pid)?.sessionId === sessionId) {
            this.pendingRestores.delete(pid);
            await this.pushPaneSessionState(pid);
          }
          this.showToast({ message: error.message, type: "error" });
          return;
        }
        throw error;
      }
      // 目录没了：**本机会话照样进去**（「换文件夹继续」，desktop-sessions.md
      // 「会话目录缺失后的恢复」场景 2/3）——转录还在 `~/.lewis/projects` 下，
      // 历史读得到，界面把输入框换成恢复提示，让用户换个文件夹继续。索引条目、
      // 草稿、最近目录一律不动，也不取消这次 restore。远端会话保持旧行为（本期
      // 范围外）：取消 restore、清索引、提示删除。
      if (!exists && host !== LOCAL_HOST) {
        // Directory gone — cancel the still-in-flight restore so the overlay
        // drops and the previous agent falls back, then auto-clear the stale
        // index entry (worktree or not, per FR-020 stale-directory behavior).
        // For non-worktree dirs the entry is also removed from the
        // recent-workdirs picker list.
        if (this.pendingRestores.get(pid)?.sessionId === sessionId) {
          this.pendingRestores.delete(pid);
          await this.pushPaneSessionState(pid);
        }
        this.configStore.removeSession(sessionId);
        this.inputDrafts.delete(`session:${sessionId}`);
        if (!entry?.worktree) {
          this.configStore.removeRecentWorkdir({ host, path: workdir });
          this.sendWorkdirState();
        }
        this.refreshSessionTree();
        this.showToast({
          message: !entry
            ? // A session picked off disk (`/resume`) was never in the index or
              // the recents, so the toast must not claim it was removed from
              // them (a dir deleted between the pick and the restore).
              `该会话的目录已不存在：${workdir}`
            : entry.worktree
              ? `worktree 目录不存在：${targetDir}，已从会话列表移除`
              : `目录不存在：${workdir}，已从最近列表与会话列表移除`,
          type: "error",
        });
        return;
      }

      // A restore from another pane may have rekeyed this session into the
      // pool while the probe was in flight — activate it rather than spawn a
      // duplicate agent.
      const nowLive = this.agents.get(this.agentKey(host, sessionId));
      if (nowLive) {
        this.hostState.set(pid, host);
        await this.activateAgentInPane(pid, nowLive);
        return;
      }

      await this.runPaneRestore(pid, {
        sessionId,
        workdir: targetDir,
        host,
        entry,
      });
    })();
  }

/**
   * `/resume` picker data: every main session on this conversation's host's
   * disk, across all project directories. The point of the picker is reaching
   * sessions the app never created (CLI / another client), so it must not read
   * the desktop session index (FR-024) — only the index is deliberately
   * desktop-owned. Scope follows the current conversation's host, matching the
   * app's other per-host state (recents, index).
   */
  async handleListResumeSessions(
    this: DesktopHost,
    requestId: string,
    paneId?: string,
  ): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const host = this.hostForPane(pid);
    try {
      await this.ensureClientFor(host);
      const result = (await this.utilityClientFor(host).request(
        "listAllSessions",
      )) as { sessions?: SessionMetadata[] };
      const sessions = (result.sessions ?? []).map((session) => {
        // `/resume` 行也标「目录不存在」：与侧栏用同一个字段、同一条判据
        // （只有本机会话才探，远端不置）。行本身必须保留，点它照样进去
        // （desktop-sessions.md「会话目录缺失后的恢复」场景 1/2）。
        const missing = this.folderMissingFor(host, session.workdir);
        return missing === true ? { ...session, folderMissing: true } : session;
      });
      this.postMessage({
        command: "desktopResumeSessions",
        paneId: pid,
        requestId,
        sessions,
      });
    } catch (error) {
      console.error("[DesktopHost] 列出可恢复会话失败:", error);
      // An unreachable host must not render as "no history at all": the
      // webview closes the picker and this toast explains why (spec
      // desktop-sessions.md「跨客户端会话来源」场景 4).
      this.showToast({
        message: `无法读取会话列表：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
      this.postMessage({
        command: "desktopResumeSessions",
        paneId: pid,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

/**
   * Resume a session chosen from the `/resume` disk list. Unlike a click in the
   * session tree, the session may have no index entry at all, so the host comes
   * from the conversation's pane and the workdir from the session's own header.
   *
   * The directory is probed up front. A missing folder used to end the switch
   * with a toast; since「换文件夹继续」 a **local** session still enters — its
   * transcript is fine, the pane shows the recovery prompt instead of the
   * composer (desktop-sessions.md「会话目录缺失后的恢复」场景 2/3). Remote
   * sessions keep the old verdict (this release's scope). Registration into
   * the session index happens in runPaneRestore (ensureSessionRegistered) once
   * the transcript is actually restored.
   */
  async handleResumeDiskSession(
    this: DesktopHost,
    sessionId: string,
    workdir: string,
    paneId?: string,
  ): Promise<void> {
    if (!sessionId || !workdir) return;
    const pid = paneId ?? this.focusedPaneId;
    if (!this.panes.some((p) => p.paneId === pid)) return;
    const host = this.hostForPane(pid);

    let exists: boolean;
    try {
      exists = await this.pathExistsOn(host, workdir);
    } catch (error) {
      if (error instanceof RemoteHostUnreachableError) {
        this.showToast({ message: error.message, type: "error" });
        return;
      }
      throw error;
    }
    if (!exists && host !== LOCAL_HOST) {
      this.showToast({
        message: `该会话的目录已不存在：${workdir}`,
        type: "error",
      });
      return;
    }

    await this.handleSelectSession(workdir, sessionId, pid, host);
  }

async activateAdjacentSession(this: DesktopHost, direction: 1 | -1): Promise<void> {
    const currentId = this.activeAgent?.sessionId;
    if (
      !this.sessionCycleSnapshot ||
      this.sessionCycleSnapshot[this.sessionCycleIndex]?.sessionId !== currentId
    ) {
      const flat = this.sessionTree.flatMap((group) =>
        group.sessions.map((s) => ({
          workdir: group.workdir,
          sessionId: s.sessionId,
        })),
      );
      const index = flat.findIndex((s) => s.sessionId === currentId);
      this.sessionCycleSnapshot = flat;
      // An untracked current session sits before the first entry for next and
      // after the last for previous, so the first press lands on an edge.
      this.sessionCycleIndex =
        index === -1 ? (direction === 1 ? -1 : flat.length) : index;
    }
    const snapshot = this.sessionCycleSnapshot;
    if (!snapshot || snapshot.length === 0) return;
    this.sessionCycleIndex =
      (this.sessionCycleIndex + direction + snapshot.length) % snapshot.length;
    const target = snapshot[this.sessionCycleIndex];
    await this.handleSelectSession(target.workdir, target.sessionId);
  }
}
