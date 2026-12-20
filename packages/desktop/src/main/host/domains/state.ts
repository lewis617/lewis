/**
 * DesktopHost domain module: state.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import type { DesktopHost } from "../../desktopHost";
import * as path from "path";
import { NOTIFICATION_CHANNELS, KeepAwakeSettings } from "../../configStore";
import { ToastAction } from "../../types/webview";
import { LOCAL_HOST } from "../../sshHosts";
import { isWslHost } from "../../wslHosts";
import { NotificationSessionRef } from "../../notificationService";
import { KeptAwakeNotice } from "../../keepAwake";
import { PaneThrottle, parseNotificationLevelsPatch } from "../shared";
import { StdioAgent } from "../../daemon/stdioAgent";

export class StateDomain {
/** Agent bound to a specific pane; no paneId resolves to the focused pane. */
  agentForPane(this: DesktopHost, paneId?: string): StdioAgent | null {
    if (paneId === undefined) return this.activeAgent;
    return this.panes.find((p) => p.paneId === paneId)?.agent ?? null;
  }

/**
   * A session's *project* directory: the stable root captured at CLI
   * initialize time (`sessionCwd`; the worktree path for a worktree session).
   * Session metadata pushed to the webview describes the conversation, so it
   * must carry this and not `agent.currentWorkdir` — that one drifts into a
   * subdirectory as soon as the agent bash-`cd`s, which would make the pushed
   * metadata claim a nested directory as the conversation's project.
   */
  sessionRootOf(this: DesktopHost, agent: StdioAgent): string | undefined {
    return agent.sessionCwd ?? agent.currentWorkdir;
  }

/**
   * The working tree the session works in *right now* — what the panels that
   * show "the project the user is looking at" resolve against (file-panel tree
   * root, diff panel, `@` search). Equal to `sessionRootOf` until the session
   * itself relocates into a worktree (EnterWorktree / ExitWorktree); unlike
   * `currentWorkdir` it never follows a bash `cd`, so an agent that `cd`s into
   * a sibling repo or a worktree inside the session leaves these panels alone.
   */
  workspaceRootOf(this: DesktopHost, agent: StdioAgent): string | undefined {
    return agent.workspaceRoot ?? this.sessionRootOf(agent);
  }

/**
   * A pane's *project* root — its session's stable root (the cwd at CLI
   * initialize time; the worktree path for a worktree session), falling back to
   * the focused workdir before any session is bound.
   *
   * Project-scoped configuration (AGENTS.md / project settings / hooks / MCP)
   * must resolve against this, never against `currentWorkdir`: a bash `cd`
   * inside the session drifts that field into a subdirectory, so the settings
   * panel would read and write a nested directory's config instead of the
   * project's. The "the project the user is looking at" panels (file tree /
   * diff / `@` search) are a different case again: they follow the session's
   * workspace (`workspaceRootOf`, which moves only on EnterWorktree /
   * ExitWorktree); the terminal keeps following `currentWorkdir`.
   */
  projectRootForPane(this: DesktopHost, paneId?: string): string | undefined {
    const agent = this.agentForPane(paneId);
    return (agent ? this.sessionRootOf(agent) : undefined) ?? this.workdir;
  }

/**
   * A pane's live session id — the JSON-RPC envelope field that routes a request
   * to one specific session inside the shared lewis daemon.
   *
   * Session-scoped-but-global RPCs (the settings page's AGENTS.md
   * read/write) go out through `utilityClientFor(host)` rather than through the
   * pane's `StdioAgent`, but that is **the same process**: `agentForPane` returns
   * a `StdioAgent` built on `clientFor(host).client` (createAgent), i.e. exactly
   * the object `utilityClientFor` hands back. So passing this id makes the CLI
   * resolve the request against that session's live agent — which is what
   * invalidates its memory cache on save (spec memory-management 场景 3). Without
   * it the CLI takes the no-session branch and writes the file only, leaving the
   * running session injecting the old content until it is recreated.
   *
   * `undefined` before the pane has a session (or before initialize answers) —
   * then the CLI's own direct-file fallback applies, same as before.
   */
  sessionIdForPane(this: DesktopHost, paneId?: string): string | undefined {
    return this.agentForPane(paneId)?.sessionId;
  }

/**
   * Key for a pane's input draft. Drafts are per-session (desktop-sessions.md
   * 「会话管理」scenario 11/12): typed-but-unsent text must not leak across
   * sessions shown in the same pane, and follows the session between panes.
   * A pane targeting an in-flight restore resolves to the pending session
   * (its webview already shows that session behind the overlay); a pane with
   * no session yet (welcome state / blank new-session agent) falls back to a
   * pane-scoped key so each split's fresh input stays independent.
   */
  draftKeyForPane(this: DesktopHost, paneId: string): string {
    const sessionId =
      this.pendingRestores.get(paneId)?.sessionId ??
      this.agentForPane(paneId)?.sessionId ??
      undefined;
    return sessionId ? `session:${sessionId}` : `new:${paneId}`;
  }

/** Pane currently showing the given agent, if any. */
  paneIdForAgent(this: DesktopHost, agent: StdioAgent): string | undefined {
    return this.panes.find((p) => p.agent === agent)?.paneId;
  }

/** Session display title for toast copy; falls back to a neutral label. */
  sessionTitleFor(this: DesktopHost, agent: StdioAgent): string {
    const sessionId = agent.sessionId;
    if (!sessionId) return "会话";
    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    return entry?.title || "会话";
  }

/**
   * 系统通知标题：会话标题，缺失时回退为**项目名**（spec
   * desktop-notifications.md 故事 1 场景 1）。与 `sessionTitleFor` 分开：那个
   * 给 toast 文案用，回退是「会话」（desktop-sessions.md），不跟着改。
   *
   * 空标题这条路可达：索引首次登记写的是 `title || existing?.title || ""`，
   * 模型生成标题前就来的确认请求标题还是空串 —— 恰好是用户刚开会话就切走、
   * 最需要知道是哪个项目的场景。项目名取索引里的 `workdir`（侧边栏分组键，
   * worktree 会话也是原仓库目录）；远端是 POSIX 路径，本地按平台分隔符，与
   * `searchFiles` 那处分叉同一口径。
   */
  notificationTitleFor(this: DesktopHost, agent: StdioAgent): string {
    const sessionId = agent.sessionId;
    const entry = sessionId
      ? this.configStore
          .getSessionIndex()
          .find((e) => e.sessionId === sessionId)
      : undefined;
    if (entry?.title) return entry.title;
    const workdir = entry?.workdir;
    if (workdir) {
      const projectName =
        this.hostForAgent(agent) === LOCAL_HOST
          ? path.basename(workdir)
          : path.posix.basename(workdir);
      if (projectName) return projectName;
    }
    return "会话";
  }

/** Composite agent registry key — keeps hosts' sessionId namespaces apart. */
  agentKey(this: DesktopHost, host: string, sessionId: string): string {
    return `${host}\u0000${sessionId}`;
  }

/** Host an agent runs on (local or an ssh config host name). */
  hostForAgent(this: DesktopHost, agent: StdioAgent | null): string {
    if (!agent) return LOCAL_HOST;
    return this.agentHosts.get(agent) ?? LOCAL_HOST;
  }

/** Host in effect for a pane: its bound agent's host, else its pending picker host. */
  hostForPane(this: DesktopHost, paneId?: string): string {
    const agent = this.agentForPane(paneId);
    if (agent) return this.hostForAgent(agent);
    return this.hostState.get(paneId ?? this.focusedPaneId) ?? LOCAL_HOST;
  }

throttleFor(this: DesktopHost, paneId: string): PaneThrottle {
    let t = this.paneThrottles.get(paneId);
    if (!t) {
      t = {};
      this.paneThrottles.set(paneId, t);
    }
    return t;
  }

/**
   * 保活只管**本机**能不能睡（spec desktop-keep-awake 故事 2 场景 9）：远端
   * SSH 主机上的执行不占用本机的空闲休眠；WSL 跑在同一台机器上，算本机。
   */
  isLocalWorkAgent(this: DesktopHost, agent: StdioAgent): boolean {
    const host = this.hostForAgent(agent);
    // WSL runs on this same machine, so it counts as local work; an SSH host
    // is elsewhere and must not keep this machine awake.
    return host === LOCAL_HOST || isWslHost(host);
  }

/** 保活来源 key：WeakMap 分配后固定，agent 换 sessionId 也不变。 */
  keepAwakeKeyFor(this: DesktopHost, agent: StdioAgent): string {
    let key = this.keepAwakeKeys.get(agent);
    if (key === undefined) {
      this.keepAwakeKeySeq += 1;
      key = "agent-" + this.keepAwakeKeySeq;
      this.keepAwakeKeys.set(agent, key);
      this.keepAwakeAgentByKey.set(key, agent);
    }
    return key;
  }

/** 只有本机会话的进展才算保活进展（见 isLocalWorkAgent）。 */
  noteLocalProgress(this: DesktopHost, agent: StdioAgent): void {
    if (this.isLocalWorkAgent(agent)) {
      this.keepAwake.noteProgress(this.keepAwakeKeyFor(agent));
    }
  }

/**
   * 长时间保活结束（spec desktop-keep-awake 故事 4）：给那个会话推一条提示条。
   * 阈值已在 service 里判过（保活 ≥10 分钟、≥10 分钟无输入、期间没睡、没有别的
   * 来源仍在占用），这里只负责换成分钟数送到界面。
   */
  showStayedAwakeNotice(this: DesktopHost, notice: KeptAwakeNotice): void {
    const agent = notice.sessionKey
      ? this.keepAwakeAgentByKey.get(notice.sessionKey)
      : undefined;
    const sessionId = agent?.sessionId;
    this.postMessage({
      command: "keepAwakeEnded",
      minutes: Math.max(1, Math.round(notice.heldMs / 60_000)),
      ...(sessionId ? { sessionId } : {}),
    });
  }

/**
   * 设置页「桌面端设置」「保持电脑唤醒」三行（webview setKeepAwakeSettings）。
   * 三个都是桌面端本地偏好，与主题 / 更新通道同档：落 lewis-desktop.json、不进
   * 用户级 settings.json。写盘后广播**全量**三值，再让 service 按新值重判——
   * 关掉总开关要立刻放开休眠，不能等下一次工作变化（故事 1 场景 5）。
   */
  handleSetKeepAwakeSettings(this: DesktopHost, msg: Record<string, unknown>): void {
    const patch: Partial<KeepAwakeSettings> = {};
    if (typeof msg.enabled === "boolean") patch.enabled = msg.enabled;
    if (typeof msg.whileWorking === "boolean")
      patch.whileWorking = msg.whileWorking;
    if (typeof msg.onBattery === "boolean") patch.onBattery = msg.onBattery;
    this.configStore.setKeepAwakeSettings(patch);
    this.broadcastKeepAwakeSettings();
    this.keepAwake.refresh();
  }

/** 三个保活开关的全量快照（未打 paneId：渲染设置页的是 root 实例）。 */
  broadcastKeepAwakeSettings(this: DesktopHost): void {
    const settings = this.configStore.getKeepAwakeSettings();
    this.postMessage({
      command: "desktopKeepAwakeSettings",
      enabled: settings.enabled,
      whileWorking: settings.whileWorking,
      onBattery: settings.onBattery,
    });
  }

/**
   * 设置页「桌面端设置」「系统通知」分组（webview setNotificationSettings，spec
   * desktop-notifications.md 故事 3）：三类各一档等级 + 提示音。两项都是**桌面端
   * 本地偏好** —— 与主题 / 「接收 Beta 版更新」同档，落 lewis-desktop.json，不进
   * 用户级 `settings.json`、不影响 CLI（场景 6）。
   *
   * 两项都是可选的部分更新，坏值**忽略整项**、不回退成默认值（设置页不会发出
   * 它们；发了也不能把用户已有的选择抹掉）。持久化后广播**全量** —— 初值推送
   * （pushAppLevelState）与每次改动后都是同一条 desktopNotificationSettings，
   * webview 不必自己合并。
   *
   * 「即时生效」（场景 6）对**下一条**事件不需要额外动作：service 每次发通知都
   * 经 getLevel / getSound 现读 configStore。已经挂在屏幕上的那条需要：类别从
   * 「弹窗」降到「仅标记」/「关闭」时立刻撤掉 —— 用户刚说了不弹窗，屏上那条
   * 留着就是违背意愿。角标与闪烁留给「仅标记」，那正是它的信号（故事 4）。
   */
  handleSetNotificationSettings(this: DesktopHost, msg: Record<string, unknown>): void {
    const before = this.configStore.getNotificationLevels();
    const levels = parseNotificationLevelsPatch(msg.levels);
    if (levels) this.configStore.setNotificationLevels(levels);
    const after = this.configStore.getNotificationLevels();
    for (const channel of NOTIFICATION_CHANNELS) {
      if (before[channel] === "banner" && after[channel] !== "banner") {
        this.notifications.closeChannel(channel);
      }
    }
    if (msg.sound === "system" || msg.sound === "none") {
      this.configStore.setNotificationSound(msg.sound);
    }
    if (typeof msg.drawAttention === "boolean") {
      this.configStore.setNotificationDrawAttention(msg.drawAttention);
    }
    this.postMessage({
      command: "desktopNotificationSettings",
      levels: this.configStore.getNotificationLevels(),
      sound: this.configStore.getNotificationSound(),
      drawAttention: this.configStore.getNotificationDrawAttention(),
    });
  }

/** A toast's button was clicked: focus a background session. The webview
   *  sends the opaque action payload back verbatim, so the host stays the
   *  single source of the action semantics. `ToastAction` currently only carries
   *  the background-session focus action. */
  handleToastAction(this: DesktopHost, action: ToastAction): void {
    void this.focusSessionFromToast(action.host, action.sessionId);
  }

/**
   * 「查看」 on a background-session toast: bring the session to the front —
   * focus the pane already showing it, else activate/open it in the focused
   * pane, then re-surface any pending confirmation dialog that never popped
   * (spec「后台会话确认提醒」scenario 3).
   */
  async focusSessionFromToast(
    this: DesktopHost,
    host: string,
    sessionId: string,
  ): Promise<void> {
    if (!sessionId) return;
    const live = this.agents.get(this.agentKey(host, sessionId));
    if (live) {
      const paneId = this.paneIdForAgent(live);
      if (paneId) {
        this.handleFocusPane(paneId);
      } else {
        await this.activateAgentInPane(this.focusedPaneId, live);
      }
      this.replayPendingConfirmations(live);
    } else {
      const entry = this.configStore
        .getSessionIndex()
        .find((e) => e.sessionId === sessionId);
      if (entry?.workdir) {
        await this.handleSelectSession(entry.workdir, sessionId);
      }
    }
  }

/**
   * 会话是否还在：池子里有它的 agent，或会话索引里还有它。两者都没有 = 已
   * 归档 / 已删除 / 通知到达时就不在了 —— 这种会话的通知一律跳过（spec
   * desktop-notifications.md 故事 1 场景 7）。
   */
  isSessionLive(this: DesktopHost, session: NotificationSessionRef): boolean {
    if (this.agents.has(this.agentKey(session.host, session.sessionId))) {
      return true;
    }
    return this.configStore
      .getSessionIndex()
      .some(
        (e) => e.sessionId === session.sessionId && e.host === session.host,
      );
  }
}
