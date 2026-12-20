/**
 * DesktopHost domain module: sessions.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import { DesktopHost } from "../../desktopHost";
import { app, dialog, shell } from "electron";
import * as fs from "fs";
import * as path from "path";
import type { Message, SessionMetadata } from "@lewis617/lewis/host";
import { SessionIndexEntry } from "../../configStore";
import { LOCAL_HOST } from "../../sshHosts";
import { defaultSessionArchivePath, writeSessionArchive } from "../../exportSessionArchive";
import { RELOCATE_SESSION_TRANSCRIPT_RPC, RelocateSessionResult, RelocateSessionRefusal, relocateRefusalText, WORKSPACE_DIFF_MEMO_TTL_MS, megabytes, sessionTitleFrom, firstUserTextOf } from "../shared";
import { StdioAgent } from "../../daemon/stdioAgent";

export class SessionsDomain {
/**
   * 会话目录是否已经不在了 —— **只有本机会话才下这个结论**。
   *
   * 远端主机探测不到（隧道断了 / daemon 没起来）与「目录确实不存在」在传输层是
   * 两件事，而这里只能同步判一次；远端一律返回 `undefined`（= 不置字段），
   * 免得把「主机不可达」渲染成「目录缺失」并给出恢复入口
   * （desktop-sessions.md「会话目录缺失后的恢复（换文件夹继续）」场景 1 末句、
   * desktop-remote.md「远端主机不可达时不得删除会话」）。
   */
  folderMissingFor(
    this: DesktopHost,
    host: string,
    dir: string | undefined,
  ): boolean | undefined {
    if (host !== LOCAL_HOST || !dir) return undefined;
    return !fs.existsSync(dir);
  }

refreshSessionTree(this: DesktopHost): void {
    const index = this.configStore.getSessionIndex();
    // Sessions on different hosts never share a group, even at the same path.
    const byGroup = new Map<string, SessionIndexEntry[]>();
    for (const entry of index) {
      const key = `${entry.host}\u0000${entry.workdir}`;
      const list = byGroup.get(key);
      if (list) {
        list.push(entry);
      } else {
        byGroup.set(key, [entry]);
      }
    }
    if (byGroup.size === 0) {
      if (this.sessionTree.length > 0) {
        this.sessionTree = [];
        this.postMessage({ command: "desktopSessionTree", groups: [] });
      }
      return;
    }
    const sortedGroups = [...byGroup.values()].map((entries) => {
      const sorted = entries.sort((a, b) => b.createdAt - a.createdAt);
      return { host: sorted[0].host, workdir: sorted[0].workdir, sorted };
    });
    sortedGroups.sort((a, b) => b.sorted[0].createdAt - a.sorted[0].createdAt);
    const agentsWithPendingConfirmation = new Set(
      [...this.pendingConfirmations.values()].map((p) => p.agent),
    );
    this.sessionTree = sortedGroups.map(({ host, workdir, sorted }) => ({
      host,
      // Group-level probe: 分组目录自己还在不在 —— 侧栏标题行尾那颗「新建对话」
      // 按它决定渲不渲染（用的是 group.workdir，不是会话的 cwd，所以不能用
      // 下面逐会话的 folderMissing 反推：worktree 会话的 cwd 是 worktree 路径）。
      ...(this.folderMissingFor(host, workdir) === true
        ? { folderMissing: true }
        : {}),
      // Sidebar group header: 「Ubuntu (WSL)」 / the connection name rather than
      // the raw host id (spec docs/specs/desktop/desktop-wsl.md 场景 16/17).
      hostLabel: this.displayLabelForHost(host),
      workdir,
      sessions: sorted.map((s) => {
        const agent = this.agents.get(this.agentKey(s.host, s.sessionId));
        // The directory this session actually lives in — the worktree path for a
        // worktree session, not its grouping key.
        const missing = this.folderMissingFor(host, s.cwd ?? s.workdir);
        return {
          sessionId: s.sessionId,
          title: s.title,
          lastActiveAt: s.lastActiveAt,
          // 侧栏「创建日期」筛选按创建时间分档（不是最后活跃时间）。老索引条目
          // 在 configStore 读取时已回填为 lastActiveAt（见 backfillCreatedAt）。
          createdAt: s.createdAt,
          hasWorktree: !!s.worktree,
          running: agent?.isStreaming ?? false,
          // 侧栏蓝点（spec desktop-sessions.md 场景 26）。只置 true —— `false`
          // 与「没有 agent」在渲染端同义，与 folderMissing 同一个取舍。
          ...(agent && this.backgroundWorkAgents.has(agent)
            ? { runningBackgroundWork: true }
            : {}),
          waitingConfirmation: agent
            ? agentsWithPendingConfirmation.has(agent)
            : false,
          newCompleted: agent ? this.newCompletedAgents.has(agent) : false,
          // 只置 true：`false` 与「没探过（远端）」在渲染端同义，没必要多一个字段。
          ...(missing === true ? { folderMissing: true } : {}),
        };
      }),
    }));
    this.postMessage({
      command: "desktopSessionTree",
      groups: this.sessionTree,
    });
  }

/** Upsert an agent's session into the desktop-owned session index (FR-024). */
  registerSessionInIndex(
    this: DesktopHost,
    agent: StdioAgent,
    sessionId: string,
    title = "",
  ): void {
    // Anchor to the session's stable root (initialize-time cwd), not
    // `currentWorkdir` — the CLI broadcasts workdirChange when the agent
    // bash-cd's into a subdir, and that transient cwd must never become the
    // (host, workdir) group key, or the conversation "promotes" itself into a
    // new subdir-named sidebar group on the next re-registration (rename).
    const cwd = agent.sessionCwd ?? agent.currentWorkdir;
    if (!cwd || !this.configStore) return;
    const existing = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    // An agent without worktree context must never clobber the persisted
    // worktree info of an existing entry. `sessionWorktree` is the last resort
    // for a session this app never created — a `/resume` pick off disk, which
    // has no entry until now: without it, deleting that conversation would
    // leave its worktree and branch on disk (and its confirmation would not
    // mention them). A hook-based tree names no branch (its removal belongs to
    // the `WorktreeRemove` hook), so it is recorded as an empty one.
    const engineWorktree = agent.sessionWorktree;
    const worktreeInfo =
      this.agentWorktreeInfo.get(agent) ??
      existing?.worktree ??
      (engineWorktree
        ? { ...engineWorktree, branch: engineWorktree.branch ?? "" }
        : undefined);
    // Worktree sessions group under the original repo root (workdir) while the
    // agent's actual working directory (cwd) stays the worktree path (FR-024).
    // `sessionRepoRoot` covers the sessions this app has no worktree record for
    // — a `/resume` pick off disk (CLI-created worktree session) or a re-attach
    // of a live one: the CLI derives it from the session root, so the group is
    // the repo root instead of a worktree path.
    this.configStore.upsertSession({
      sessionId,
      host: this.hostForAgent(agent),
      // An established title wins; a re-registration must never wipe it.
      title: title || existing?.title || "",
      workdir: worktreeInfo?.repoRoot ?? agent.sessionRepoRoot ?? cwd,
      cwd,
      // First registration pins the creation time; re-registrations keep it so
      // sidebar order only changes when a session is created or deleted.
      createdAt: existing?.createdAt ?? Date.now(),
      lastActiveAt: Date.now(),
      worktree: worktreeInfo,
    });
  }

/**
   * FR-024: the CLI assigns the sessionId during initialize() without emitting
   * sessionIdChange, so a brand-new session never reaches the index through
   * that notification. Register it once real content exists (first user
   * message / restored history), deriving the sidebar title from the first
   * user message — the same 30-char rule the webview header uses.
   *
   * 标题来源只有两处（宿主不再有数组可翻）：SDK 的 `threadSummary.firstUserText`
   * （线程首条，列表从压缩点开始、里面可能已经没有它了），以及触发登记的那条
   * 用户消息事件载荷——新会话的第一条消息到达时 summary 还没被拉到，只能用它。
   */
  ensureSessionRegistered(this: DesktopHost, agent: StdioAgent, message?: Message): void {
    const sessionId = agent.sessionId;
    if (!sessionId || !this.configStore) return;
    const existing = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    if (existing?.title) return;
    this.registerSessionInIndex(
      agent,
      sessionId,
      sessionTitleFrom(
        agent.threadSummary?.firstUserText ?? firstUserTextOf(message),
      ),
    );
    this.refreshSessionTree();
  }

/** Bump lastActiveAt after streaming settles. */
  touchSessionInIndex(this: DesktopHost, agent: StdioAgent): void {
    if (!agent.sessionId || !this.configStore) return;
    this.configStore.touchSession(agent.sessionId, Date.now());
  }

/**
   * 会话重命名（spec session-management.md「会话自定义标题（重命名）」/
   * desktop-sessions.md 同故事）。
   *
   * 权威存储是会话自己的 JSONL 文件里的 `custom-title` 保留条目，因此写盘必须
   * 经**拥有该会话的主机**执行（本地会话走该会话所在的 daemon session，远端会话走
   * 本地）——标题因此对 CLI 与桌面端一致可见。桌面同时把标题写进会话索引
   * （侧边栏、恢复后的头部都读它）；写盘失败一律回 `ok:false`，界面据
   * 此回滚乐观标题，绝不「只写了本地索引」就报成功。
   */
  async handleRenameSession(
    this: DesktopHost,
    sessionId: string,
    title: string,
    requestId: string,
  ): Promise<void> {
    const trimmed = title.trim();
    const reply = (ok: boolean, error?: string): void =>
      this.postMessage({
        command: "sessionRenamed",
        requestId,
        sessionId,
        title: trimmed,
        ok,
        error,
      });
    if (!trimmed) {
      // 空标题不是「清除标题」的信号（spec session-management.md 场景 7）。
      reply(false, "标题不能为空");
      return;
    }
    const entry = this.configStore
      ?.getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    const host = entry?.host ?? LOCAL_HOST;
    const agent = this.agents.get(this.agentKey(host, sessionId));
    // 会话文件所在项目目录：worktree 会话的文件在 worktree 路径（cwd）下，不是
    // 仓库根（workdir）；尚未登记的会话用绑定 agent 的稳定根（同 registerSessionInIndex
    // —— bash cd 会把 currentWorkdir 漂移到子目录，绝不能用它定位会话文件）。
    const workdir =
      entry?.cwd ??
      agent?.sessionCwd ??
      agent?.currentWorkdir ??
      entry?.workdir;
    if (!workdir) {
      reply(false, "找不到该会话的工作目录");
      return;
    }
    try {
      await this.utilityClientFor(host).request("renameSession", {
        sessionId,
        workdir,
        title: trimmed,
      });
    } catch (error) {
      reply(false, error instanceof Error ? error.message : String(error));
      return;
    }
    // 索引标题与文件里的自定义标题必须一起更新（否则重启后侧边栏又变回旧标题）。
    if (agent) {
      this.registerSessionInIndex(agent, sessionId, trimmed);
    } else if (entry && this.configStore) {
      this.configStore.upsertSession({ ...entry, title: trimmed });
    }
    this.pushSessionTitle(sessionId, trimmed);
    reply(true);
  }

/**
   * 重命名成功后把新标题推到所有显示它的界面：每个绑定了该会话的 pane 头部
   * （pane-tagged `updateCurrentSession`）与侧边栏（`desktopSessionTree`）。
   */
  pushSessionTitle(this: DesktopHost, sessionId: string, title: string): void {
    for (const pane of this.panes) {
      const agent = pane.agent;
      if (!agent || agent.sessionId !== sessionId) continue;
      this.postMessage({
        command: "updateCurrentSession",
        paneId: pane.paneId,
        session: {
          id: sessionId,
          sessionType: "main",
          workdir: this.sessionRootOf(agent),
          lastActiveAt: new Date(),
          latestTotalTokens: agent.latestTotalTokens,
          customTitle: title,
          // 标题更新不能顺带把「目录缺失」抹掉：渲染端按这个字段决定要不要显示
          // 恢复提示，缺字段等于「目录正常」。
          ...(this.folderMissingFor(
            this.hostForAgent(agent),
            this.sessionRootOf(agent),
          ) === true
            ? { folderMissing: true }
            : {}),
        } as SessionMetadata,
      });
    }
    this.refreshSessionTree();
  }

/**
   * FR-025: destroy the live agent (if any), remove from index, best-effort
   * worktree+branch cleanup. Deleting the active session moves to a fresh page
   * — back to the repo root for a worktree session, otherwise a new session.
   */
  async handleDeleteSession(this: DesktopHost, sessionId: string): Promise<void> {
    if (!this.configStore) return;
    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    const host = entry?.host ?? LOCAL_HOST;
    const target = this.agents.get(this.agentKey(host, sessionId));
    const boundPaneIds = this.panes
      .filter(
        (p) =>
          p.agent !== null &&
          (p.agent === target || p.agent.sessionId === sessionId),
      )
      .map((p) => p.paneId);

    if (target) {
      this.agents.delete(this.agentKey(host, sessionId));
      this.agentHosts.delete(target);
      this.agentWorktreeInfo.delete(target);
    }

    // A deleted session must never come back. Two stale references can still
    // point at it and would re-register it on the next action:
    //  1. The frozen Ctrl+Tab cycle order (sessionCycleSnapshot) — its only
    //     invalidation is the current-session comparison in
    //     activateAdjacentSession, which does NOT fire when the deleted
    //     session is not the focused pane's current one. Drop the whole
    //     snapshot so the next press re-derives from the refreshed tree.
    //  2. An in-flight restore still heading for the deleted id (spec
    //     「恢复加载期间删除会话」) — runPaneRestore re-registers on landing.
    //     Cancelling the pending entry makes its token checks discard the
    //     half-spawned agent instead.
    this.sessionCycleSnapshot = null;
    this.sessionCycleIndex = -1;
    for (const pane of this.panes) {
      if (this.pendingRestores.get(pane.paneId)?.sessionId === sessionId) {
        this.pendingRestores.delete(pane.paneId);
        // Drop the sweep overlay and fall back to the pane's previous agent.
        void this.pushPaneSessionState(pane.paneId);
      }
    }

    // Every pane showing the deleted session closes; a sole pane resets to a
    // fresh session below instead. Detach before the reset and destroy in the
    // background: Agent.destroy() is slow (telemetry shutdown, MCP/LSP
    // cleanup), and awaiting it here would let the replacement view below
    // clobber a session the user selects in the meantime.
    let resetSolePane = false;
    for (const paneId of boundPaneIds) {
      // Kill the pane's PTY before any worktree cleanup below — a shell still
      // sitting in the worktree directory would break its removal.
      this.terminalManager.killForPane(paneId);
      if (this.panes.length > 1) {
        this.handleClosePane(paneId);
      } else {
        this.bindAgentToPane(paneId, null);
        resetSolePane = true;
      }
    }
    // Write-ahead intent for the session's own worktree (spec desktop-sessions.md
    //「删除 worktree 会话失败后的自动回收」场景 1): written BEFORE the index entry
    // disappears and before the (slow) destroy, so quitting mid-flight leaves a
    // ledger record instead of a directory nothing names. Dropped again below
    // when the probe finds nothing left to clean.
    const worktree = entry?.worktree;
    if (worktree) {
      this.configStore.beginPendingWorktreeRemoval({
        host,
        path: worktree.path,
        branch: worktree.branch,
        repoRoot: worktree.repoRoot,
        hookBased: worktree.hookBased,
      });
    }

    // Destroy the agent BEFORE removing its worktree directory. The agent's
    // cwd is the worktree path, and Agent.destroy() flushes the session file
    // (which resolves the worktree path via realpath). Previously destroy and
    // removeWorktree raced as independent fire-and-forget calls — the fast
    // `git worktree remove` deleted the directory before the slow destroy
    // reached saveSession, leaving it failing ENOENT and losing the trailing
    // messages. Keep both backgrounded (no UI block) but sequence them:
    // removeWorktree runs only after destroy resolves. destroy() does not
    // dispose the shared stdio client, so the connection stays alive for
    // removeWorktree to reuse.
    const destroyPromise = target
      ? this.destroyAgent(target, `delete session ${sessionId}`)
      : Promise.resolve();

    this.configStore.removeSession(sessionId);
    // 已经发出去的系统通知一并撤掉：会话没了，不能留一条点进去指向空的通知
    // （spec desktop-notifications.md 故事 1 场景 7 管「发出前跳过」，这里是
    // 「发出后删除」那一侧）。
    this.notifications.close({ host, sessionId });
    // The conversation (and its per-session draft) is gone.
    this.inputDrafts.delete(`session:${sessionId}`);
    // Update the sidebar right away — the worktree cleanup below runs in the
    // background and must not hold back the tree refresh.
    this.refreshSessionTree();
    // 删会话顺手停掉它在**这个工作根**上起的服务（场景 27）。服务按工作根归属、
    // 不是按会话，所以同目录下还有别的会话就一条都不能停。工作根取索引里的
    // `cwd`（worktree 会话就是工作树路径），与卡片按会话工作根过滤的口径一致；
    // 会话中途 EnterWorktree 搬过家的，索引不追这个转变，那种情况留给退出时收尾。
    const devServerRoot = entry?.cwd;
    if (
      devServerRoot !== undefined &&
      !this.configStore
        .getSessionIndex()
        .some((e) => e.sessionId !== sessionId && e.cwd === devServerRoot)
    ) {
      void this.devServers.stopForWorkdir(path.resolve(devServerRoot));
      // 这个工作根已经没有会话在用了：连 1s 的配置文件轮询一起收掉，否则浏览过
      // 的每个项目都会永久挂一组轮询（下次该目录再有会话时 sync 会重新挂上）。
      this.unwatchDevServerConfig(path.resolve(devServerRoot));
    }

    if (resetSolePane) {
      let repoRootExists = false;
      const repoRoot = entry?.worktree?.repoRoot;
      if (repoRoot) {
        try {
          repoRootExists = await this.pathExistsOn(host, repoRoot);
        } catch {
          repoRootExists = false;
        }
      }
      if (repoRootExists && repoRoot) {
        await this.activateWorkdir({ host, dir: repoRoot });
      } else {
        await this.handleNewSession(undefined, true);
      }
    }

    if (worktree) {
      // `git worktree remove` on a directory that is already gone fails with
      // "not a working tree" and leaves nothing to clean — the common case
      // since「换文件夹继续」: the user deletes a worktree session whose
      // directory was removed by hand (spec desktop-sessions.md 边界情况
      // 「删除 worktree 会话时 worktree 已被外部删除：git 清理命令失败不得
      // 阻塞删除流程」). Probe first and skip the doomed cleanup entirely; an
      // unreachable host is not a verdict about the directory, so it keeps the
      // attempt (removeWorktree reports the failure).
      let worktreeExists: boolean;
      try {
        worktreeExists = await this.pathExistsOn(host, worktree.path);
      } catch {
        // Unreachable host is not a verdict about the directory: keep the
        // cleanup attempt (removeWorktree reports the failure).
        worktreeExists = true;
      }
      if (worktreeExists) {
        void destroyPromise.then(() =>
          this.removeWorktree(host, {
            path: worktree.path,
            branch: worktree.branch,
            repoRoot: worktree.repoRoot,
            hookBased: worktree.hookBased,
          }),
        );
      } else {
        // Nothing on disk to clean (场景 10): the intent above has no leftover
        // to point at, so it must not stay behind as an eternal retry.
        this.configStore.dropPendingWorktreeRemoval(host, worktree.path);
      }
    }
  }

/**
   * 「换文件夹继续」（spec desktop-sessions.md「会话目录缺失后的恢复（换文件夹
   * 继续）」场景 4/5/6）：把一条本地会话的转录搬进新目录、把它重新锚定到那儿，
   * 再在新目录里重新拉起这条会话。
   *
   * 顺序是有意的：先拆活 agent（CLI 的 `busy` 拒绝判的就是它还握着旧路径、会继续
   * 往旧转录追加），再让 CLI 搬文件，**最后**才动索引并 respawn。任何一步失败都
   * 停在那儿 —— 索引不改、不 respawn，会话仍是那条能进入、历史读得到的缺目录会话。
   */
  async handleRelocateSession(
    this: DesktopHost,
    sessionId: string,
    workdir?: string,
  ): Promise<void> {
    if (!this.configStore || !sessionId) return;
    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    if (!entry) {
      // 不在索引里 = 还没产生过任何消息的「新对话」（首条消息到达时才登记，见
      // ensureSessionRegistered）。这种会话没有转录要搬，但它是分屏里真实存在
      // 的一场会话：最近目录被删掉之后新开的那一场就长这样，恢复提示的「选择
      // 文件夹」必须能把它救出来，而不是报「找不到该会话」（用户上报的现象）。
      await this.relocateBlankSession(sessionId, workdir);
      return;
    }
    const host = entry.host;
    // 会话文件所在的目录：worktree 会话在 worktree 路径（cwd）下，不是分组用的
    // 仓库根（workdir）。
    const fromDir = entry.cwd ?? entry.worktree?.path ?? entry.workdir;
    if (host !== LOCAL_HOST) {
      // 本期范围：远端会话的目录缺失检测与恢复都不做（spec 边界情况如实记为
      // 限制）—— 给一条明确的拒绝，别让按钮静默失败。
      this.showToast({ message: "远端会话暂不支持更换目录", type: "error" });
      return;
    }

    let newDir = workdir;
    if (!newDir) {
      if (!this.mainWindow) return;
      const picked = await dialog.showOpenDialog(this.mainWindow, {
        title: "选择新的工作目录",
        properties: ["openDirectory", "createDirectory"],
      });
      // 取消是用户改主意，不是失败：不提示、不动任何状态。
      if (picked.canceled || !picked.filePaths[0]) return;
      newDir = picked.filePaths[0];
    }
    let isDirectory = false;
    try {
      isDirectory = (await fs.promises.stat(newDir)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      this.showToast({
        message: `目标文件夹不存在：${newDir}`,
        type: "error",
      });
      return;
    }
    // 已经就是这个目录：没有要搬的东西，也不算失败。
    if (path.resolve(newDir) === path.resolve(fromDir)) return;

    // 活 agent 必须先拆掉——CLI 的 `busy` 拒绝判的就是它。销毁路径与
    // handleDeleteSession 一致（池子 + 工作树记录 + 终端），但**不删索引、不关
    // pane**：这条会话马上要在新目录里被重新拉起来。
    const live = this.agents.get(this.agentKey(host, sessionId));
    // 正在生成 / 挂着待确认时不许搬：下一步是「先拆掉活 agent」，那一轮的输出与
    // 用户还没答的确认会被静默扔掉。等这一轮收尾再搬（比 CLI 的 `busy` 拒绝更靠
    // 前——桌面端自己先拆，CLI 那层根本见不到 busy）。
    const waitingConfirmation =
      live !== undefined &&
      [...this.pendingConfirmations.values()].some((p) => p.agent === live);
    if (live && (live.isStreaming || waitingConfirmation)) {
      this.showToast({
        message: "该会话仍在运行中，请等这一轮结束后再换目录",
        type: "error",
      });
      return;
    }
    const paneIds = this.panes
      .filter(
        (p) =>
          p.agent !== null &&
          (p.agent === live || p.agent.sessionId === sessionId),
      )
      .map((p) => p.paneId);
    const pid = paneIds[0] ?? this.focusedPaneId;
    // 还有一次恢复在飞的话，它指向旧目录、落地后会把会话按旧目录重新登记回来 ——
    // 清掉，让下面这次 respawn 独占这个分屏。
    if (this.pendingRestores.get(pid)?.sessionId === sessionId) {
      this.pendingRestores.delete(pid);
    }
    if (live) {
      this.agents.delete(this.agentKey(host, sessionId));
      this.agentHosts.delete(live);
      this.agentWorktreeInfo.delete(live);
      for (const paneId of paneIds) {
        // 终端跟着会话走：新绑定的会话组会自己重开一个（同 handleDeleteSession）。
        this.terminalManager.killForPane(paneId);
        this.bindAgentToPane(paneId, null);
      }
      await this.destroyAgent(live, `relocate session ${sessionId}`);
    }
    // 失败时把刚才拆掉的活会话按原目录还回去：会话必须仍是「能进入、历史读得到」
    // 的缺目录态（spec 场景 6），而不是被这次失败的搬迁留在空分屏里。
    const putBackLiveSession = (): void => {
      if (!live) return;
      this.startPaneRestore(pid, { sessionId, workdir: fromDir, host });
      void this.runPaneRestore(pid, {
        sessionId,
        workdir: fromDir,
        host,
        entry,
      });
    };

    let reply: RelocateSessionResult | RelocateSessionRefusal;
    try {
      reply = (await this.utilityClientFor(host).request(
        RELOCATE_SESSION_TRANSCRIPT_RPC,
        { sessionId, fromWorkdir: fromDir, toWorkdir: newDir },
      )) as RelocateSessionResult | RelocateSessionRefusal;
    } catch (error) {
      putBackLiveSession();
      this.showToast({
        message: `更换目录失败：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
      return;
    }
    // 判别口径：成功回执**没有** `ok` 字段，只有拒绝回执才带 `ok: false`
    // （别写成 `ok !== true`，那会把每一次成功都当拒绝）。
    if ("ok" in reply && reply.ok === false) {
      putBackLiveSession();
      this.showToast({
        message: `更换目录失败：${relocateRefusalText(reply.reason)}`,
        type: "error",
      });
      return;
    }
    const result = reply as RelocateSessionResult;

    // 索引跟着搬：分组键（workdir）与实际工作目录（cwd）都换成新目录。worktree
    // 记录作废——那棵树已经不在原来那个仓库里了，留着只会让「删除会话」去清理
    // 一个不存在的 worktree。
    const moved: SessionIndexEntry = {
      ...entry,
      workdir: newDir,
      cwd: newDir,
      worktree: undefined,
    };
    this.configStore.upsertSession(moved);

    // 在新目录里重新拉起这条会话，回到它原来的分屏：startPaneRestore 先让界面
    // 切到目标会话（扫光遮罩），runPaneRestore 在后台 spawn + restore。
    this.startPaneRestore(pid, { sessionId, workdir: newDir, host });
    void this.runPaneRestore(pid, {
      sessionId,
      workdir: newDir,
      host,
      entry: moved,
    });
    this.refreshSessionTree();

    if (result.headerUpdated === false) {
      // 老转录没有 metadata 头：「重启后靠头里的 workdir 选目录」那步会退回调用
      // 方目录，历史不一定还找得到（spec 场景 5 要求的告警）。
      this.showToast({
        message: "会话已在新目录，但历史可能无法在重启后保留。",
        type: "info",
      });
      return;
    }
    this.showToast({
      message: `会话已移到 ${newDir}，已复制 ${result.copiedFiles} 个文件`,
      type: "success",
    });
  }

/**
   * 空白「新对话」的换目录（`handleRelocateSession` 开头那条分支）：它不在会话
   * 索引里（首条消息才登记）、磁盘上也没有转录，所以没有东西要搬——要做的只是把
   * 分屏里这场空会话按新目录重新开一个。
   *
   * 为什么会走到这儿：新对话的目录取自最近目录（这一侧不探测存在性，CLI 也不校验
   * workdir），目录被删掉之后分屏就成了「空白会话 + 目录缺失」，输入框被恢复提示
   * 顶掉。这条分支就是那个提示里「选择文件夹」的落点（spec desktop-sessions.md
   * 「会话目录缺失后的恢复（换文件夹继续）」场景 3/4 对空白会话的等价物）。
   *
   * 判据是分屏里挂着的那个 agent，不是索引：空白会话只以这个形态存在。查不到它、
   * 或者它其实已经有内容（正常流程不会出现：首条消息到达时就登记了）就保持原来那句
   * 错误提示，不去猜。
   */
  async relocateBlankSession(
    this: DesktopHost,
    sessionId: string,
    workdir?: string,
  ): Promise<void> {
    const live = this.panes.find(
      (p) => p.agent?.sessionId === sessionId,
    )?.agent;
    if (!live) {
      this.showToast({ message: "找不到该会话", type: "error" });
      return;
    }
    // 搬迁要拆掉这个 agent，正在生成的那一轮会被静默扔掉 —— 与索引那条路同一口径。
    if (live.isStreaming) {
      this.showToast({
        message: "该会话仍在运行中，请等这一轮结束后再换目录",
        type: "error",
      });
      return;
    }
    // 有内容却没登记的会话正常流程不会出现（首条消息到达时就登记了）——不猜。
    if (this.hasMessageContent(live)) {
      this.showToast({ message: "找不到该会话", type: "error" });
      return;
    }
    const host = this.hostForAgent(live);
    if (host !== LOCAL_HOST) {
      this.showToast({ message: "远端会话暂不支持更换目录", type: "error" });
      return;
    }
    const fromDir = this.sessionRootOf(live);
    // 下面这段与 handleRelocateSession 里取目标目录那几步一致（宿主自己弹对话框、
    // 校验目录、同目录当作无事发生）；空白会话没有转录要搬，所以只走到这里。
    let newDir = workdir;
    if (!newDir) {
      if (!this.mainWindow) return;
      const picked = await dialog.showOpenDialog(this.mainWindow, {
        title: "选择新的工作目录",
        properties: ["openDirectory", "createDirectory"],
      });
      if (picked.canceled || !picked.filePaths[0]) return;
      newDir = picked.filePaths[0];
    }
    let isDirectory = false;
    try {
      isDirectory = (await fs.promises.stat(newDir)).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      this.showToast({
        message: `目标文件夹不存在：${newDir}`,
        type: "error",
      });
      return;
    }
    if (fromDir && path.resolve(newDir) === path.resolve(fromDir)) return;
    const paneId = this.panes.find((p) => p.agent === live)?.paneId;
    if (!paneId) return;

    let agent: StdioAgent;
    try {
      agent = await this.spawnAgent({ host, workdir: newDir });
    } catch (error) {
      // 旧 agent 没动过：会话仍是那条可进入的缺目录会话（恢复提示还在，可重试）。
      this.showToast({
        message: `更换目录失败：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
      return;
    }
    // spawn 期间用户可能切走 / 分屏被关：丢掉刚拉起的 agent，别抢别人的分屏
    // （与 handleNewSession 同一条收尾）。旧 agent 由 bindAgentToPane 按「空白
    // agent」规则丢弃。
    if (this.panes.find((p) => p.paneId === paneId)?.agent !== live) {
      await this.discardAgent(agent);
      return;
    }
    // 用户为这场会话刚挑了这个目录：记进「最近目录」，下一次点「新对话」就落在这儿
    // （与 activateWorkdir 同口径；上面的失败路径一律不写）。
    this.configStore.addRecentWorkdir({ host, path: newDir });
    void this.rememberWorkdirOnHost(host, newDir);
    await this.activateAgentInPane(paneId, agent);
  }

/**
   * FR-022/FR-023: create worktree via stdio, then switch into it. When the
   * caller passed a first message (worktree checkbox + send in one go), forward
   * it after the switch so the session starts in the worktree. `paneId` routes
   * the completion ack back to the pane that started the creation.
   */
  async handleCreateWorktree(
    this: DesktopHost,
    workdir: string,
    baseBranch?: string,
    name?: string,
    text?: string,
    images?: Array<{ data: string; mediaType: string }>,
    host?: string,
    paneId?: string,
  ): Promise<void> {
    const h = host ?? this.currentHost;
    // Success and failure both end the "worktree 创建中" state in the webview
    // (failure surfaces an error message / toast instead). One-shot so the
    // success path can ack early without the finally duplicating it.
    let acked = false;
    const ackCreated = (): void => {
      if (acked) return;
      acked = true;
      this.postMessage({ command: "desktopWorktreeCreated", paneId });
    };
    try {
      let result: {
        name: string;
        path: string;
        branch: string;
        baseBranch: string;
        repoRoot: string;
        isNew: boolean;
        hookBased: boolean;
      };
      try {
        result = (await this.utilityClientFor(h).request("createWorktree", {
          workdir,
          baseBranch,
          name,
        })) as typeof result;
      } catch (error) {
        this.pushSystemMessage(
          `创建 worktree 失败：${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      let agent: StdioAgent;
      try {
        agent = await this.spawnAgent({
          host: h,
          workdir: result.path,
          // Only a genuinely new worktree fires the WorktreeCreate hook during
          // agent initialization (same as `lewis -w`).
          worktreeName: result.name,
          isNewWorktree: result.isNew,
          worktreeInfo: {
            path: result.path,
            branch: result.branch,
            baseBranch: result.baseBranch,
            repoRoot: result.repoRoot,
            hookBased: result.hookBased,
          },
        });
        await this.activateAgentInPane(this.focusedPaneId, agent);
      } catch (error) {
        this.showToast({
          message: `初始化失败：${error instanceof Error ? error.message : String(error)}`,
          type: "error",
        });
        return;
      }
      // Ack now — the worktree exists and the session is live in the pane.
      // Forwarding the first message must not delay it: the sendMessage RPC
      // resolves only when the whole AI turn finishes (InteractionService
      // awaits sendAIMessage), so awaiting it first would keep the webview's
      // "worktree 创建中…" indicator stuck for the entire first response —
      // and a pane switched to a new session meanwhile inherits that stale
      // state until the ack finally lands.
      ackCreated();
      if (text) {
        await this.handleSendMessage(text, images);
      }
    } finally {
      ackCreated();
    }
  }

/**
   * One `getWorkspaceDiff` RPC, memoised for WORKSPACE_DIFF_MEMO_TTL_MS.
   *
   * The reply is the promise itself, so callers that ask in the same frame (the
   * rail's changes card and a visible diff panel) share one round trip. `fresh`
   * — a user-pressed refresh — skips and replaces the entry; a rejected reply is
   * never kept, so the next caller retries instead of inheriting the error for
   * the rest of the window.
   */
  workspaceDiffReply(
    this: DesktopHost,
    host: string,
    workdir: string,
    commit: string | undefined,
    scope: string | undefined,
    fresh: boolean,
  ): Promise<unknown> {
    const key = `${host}\0${workdir}\0${commit ?? ""}\0${scope ?? ""}`;
    const now = Date.now();
    const memo = fresh ? undefined : this.workspaceDiffMemo.get(key);
    if (memo && now - memo.at <= WORKSPACE_DIFF_MEMO_TTL_MS) return memo.reply;

    const reply = (async () => {
      // A fresh launch's first query can land before the client exists.
      await this.ensureClientFor(host);
      return this.utilityClientFor(host).request("getWorkspaceDiff", {
        workdir,
        ...(commit ? { commit } : {}),
        ...(scope ? { scope } : {}),
      });
    })();
    this.workspaceDiffMemo.set(key, { at: now, reply });
    reply.catch(() => {
      if (this.workspaceDiffMemo.get(key)?.reply === reply)
        this.workspaceDiffMemo.delete(key);
    });
    this.pruneWorkspaceDiffMemo(now);
    return reply;
  }

/** Drop entries past the window: a long session must not grow the map. */
  pruneWorkspaceDiffMemo(this: DesktopHost, now: number): void {
    for (const [key, entry] of this.workspaceDiffMemo) {
      if (now - entry.at > WORKSPACE_DIFF_MEMO_TTL_MS)
        this.workspaceDiffMemo.delete(key);
    }
  }

/** FR-052 proxy: branch list for the new-session worktree selector. The
   * reply carries paneId so each pane consumes only its own branch list — a
   * sibling pane focusing and re-querying must not overwrite this pane. */
  async handleListGitBranches(
    this: DesktopHost,
    workdir: string,
    paneId?: string,
    /**
     * 指定主机：定时任务表单要按**任务**绑的那台主机问（任务可能跑在 WSL / SSH
     * 上，跟当前 pane 无关），回执也带回这个字段 —— 分屏的分支缓存按 workdir
     * 键控，表单的探测不能被它吃掉，同一路径在另一台主机上的结论也不该互相污染。
     */
    host?: string,
  ): Promise<void> {
    const h = host ?? this.hostForPane(paneId);
    const scope = host ? { host } : {};
    try {
      // A fresh launch's first query (webview mount) can land before
      // webviewReady has spawned the stdio client. Await the client instead of
      // replying null — the webview never re-queries on a null reply, which
      // would leave the branch/worktree controls hidden until the user
      // re-picks a workdir.
      await this.ensureClientFor(h);
      const result = await this.utilityClientFor(h).request("listGitBranches", {
        workdir,
      });
      this.postMessage({
        command: "desktopGitBranches",
        workdir,
        paneId,
        ...scope,
        result,
      });
    } catch {
      this.postMessage({
        command: "desktopGitBranches",
        workdir,
        paneId,
        ...scope,
        result: null,
      });
    } finally {
      // 这次等待结束 = 「分支加载中…」那一行上阶段文案的终点（spec
      // ui/stdio-transport.md 场景 9）：不留到下一次查询冒出来。恢复中的分屏由
      // 恢复自己收口（它还盖着扫光动画，文案另有归属）。
      if (paneId && !this.pendingRestores.has(paneId)) {
        this.setPaneStage(paneId, null);
      }
    }
  }

/**
   * `/export` 的桌面端实现（spec commands/export-command.md「桌面端」）。
   *
   * 五步：取会话 → 原生保存对话框 → 让拥有转录的子进程读并渲染 → 主进程暂存打包
   * → 在文件管理器里揭示 + toast。第三步是这套方案的关键结构约束：远端 / WSL
   * 会话的转录在那台机器的 `~/.lewis/projects/…` 里，主进程**读不到**，所以内容
   * 一律经 RPC 取回，主进程只落盘。
   *
   * 同一会话连点两次直接拒：第二次会拿到同一个按钮、同一个默认路径，真跑起来就是
   * 两个 `tar` 并发写同一个文件。
   */
  async handleExportSessionTranscript(this: DesktopHost, paneId?: string): Promise<void> {
    const pid = paneId ?? this.focusedPaneId;
    const agent = this.agentForPane(pid);
    const sessionId = agent?.sessionId;
    if (!agent || !sessionId) {
      this.showToast({ message: "没有可导出的会话", type: "error" });
      return;
    }
    if (this.exportingSessionIds.has(sessionId)) {
      this.showToast({ message: "这个会话正在导出，请稍候", type: "info" });
      return;
    }

    const now = new Date();
    const title = this.sessionTitleOf(sessionId) ?? "会话";
    const picked = await dialog.showSaveDialog({
      title: `导出会话「${title}」`,
      defaultPath: defaultSessionArchivePath(now, sessionId),
      filters: [{ name: "会话归档", extensions: ["tar.gz"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"],
    });
    // 用户取消：什么都不留（不弹 toast —— 他自己摁的取消）。
    if (picked.canceled || !picked.filePath) return;
    const target = picked.filePath;

    this.exportingSessionIds.add(sessionId);
    // 对话框之后还有「取回 + 打包」两段等待，大会话要好几秒。先挂一个带 spinner
    // 的中间态，再用**同一个 id** 把它换成结果（webview 按 id 原地覆盖）。
    const toastId = `session-export-${sessionId}`;
    this.showToast({
      id: toastId,
      message: "正在导出会话…",
      type: "info",
      loading: true,
    });
    try {
      const payload = await agent.exportTranscriptArchive({
        appVersion: app.getVersion(),
        platform: process.platform,
      });
      await writeSessionArchive(target, {
        jsonl:
          payload.jsonlBase64 === undefined
            ? null
            : Buffer.from(payload.jsonlBase64, "base64"),
        markdown: payload.markdown,
        manifestJson: payload.manifestJson,
      });
      shell.showItemInFolder(target);
      this.showToast({
        id: toastId,
        type: "success",
        message: payload.jsonlTooLarge
          ? `已只导出可读版（原始转录 ${megabytes(payload.jsonlBytes)} MB，超过导出上限，归档里没有 transcript.jsonl）：${target}`
          : `会话已导出：${target}`,
      });
    } catch (error) {
      // 「转录已被清理」与「读不了」是两句不同的话，由 CLI 侧按 reason 换好
      // （`missing` 那句会点名 `cleanupPeriodDays`）。这里原样展示，不自己拼一句
      // 笼统的「导出失败」把它盖掉。
      this.showToast({
        id: toastId,
        type: "error",
        message: this.errorSummary(
          error instanceof Error ? error.message : String(error),
        ),
      });
    } finally {
      this.exportingSessionIds.delete(sessionId);
    }
  }

/** 会话标题（侧栏的那一份）；没有就 undefined，调用方自己兜底。 */
  sessionTitleOf(this: DesktopHost, sessionId: string): string | undefined {
    const title = this.configStore
      ?.getSessionIndex()
      .find((entry) => entry.sessionId === sessionId)
      ?.title?.trim();
    return title || undefined;
  }

/**
   * What deleting this session's worktree would destroy — the counts shown in
   * the sidebar's delete confirmation. Inspected on the entry's own host: a
   * remote worktree must be counted remotely (spec 「删除 worktree 会话前提示
   * 将丢失的改动」scenario 6). An unreachable host or failed RPC answers
   * `changes: null` — the webview then warns generically instead of deleting
   * silently, and the delete itself is never blocked by this probe.
   */
  async handleGetWorktreeChanges(
    this: DesktopHost,
    sessionId: string,
    requestId: string,
  ): Promise<void> {
    const entry = this.configStore
      ?.getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    const host = entry?.host ?? LOCAL_HOST;
    const worktree = entry?.worktree;
    let changes: { files: number; commits: number } | null = null;
    if (worktree) {
      try {
        await this.ensureClientFor(host);
        changes = (await this.utilityClientFor(host).request(
          "getWorktreeChanges",
          { path: worktree.path, baseBranch: worktree.baseBranch },
        )) as { files: number; commits: number } | null;
      } catch (error) {
        console.warn(
          `[DesktopHost] worktree 改动检查失败 host=${host} path=${worktree.path}:`,
          error,
        );
      }
    }
    this.postMessage({
      command: "desktopWorktreeChanges",
      sessionId,
      requestId,
      changes,
    });
  }

/**
   * Best-effort worktree removal via stdio (FR-053), routed to the entry's host.
   *
   * `removed: false` — the RPC answered, the directory is still there (a held
   * file, a permission problem) — is the case that used to vanish without a
   * trace: nothing throws, and the index entry that named this path is already
   * gone. Both failure shapes now land in the pending-removal ledger and are
   * retried by `retryPendingWorktreeRemovals()` (spec desktop-sessions.md
   * 「删除 worktree 会话失败后的自动回收」场景 2/3).
   */
  async removeWorktree(
    this: DesktopHost,
    host: string,
    params: {
      path: string;
      branch: string;
      repoRoot: string;
      hookBased?: boolean;
    },
  ): Promise<void> {
    try {
      // An older daemon omits `removed`; then "it did not report a survivor" is
      // the most this side can honestly say — the same reading
      // `daemon destroy --remove-worktree` uses for its own reply.
      const reply = (await this.utilityClientFor(host).request(
        "removeWorktree",
        params,
      )) as { removed?: boolean } | undefined;
      if (reply?.removed === false) {
        this.failWorktreeRemoval(host, params, "目录仍在磁盘上");
        return;
      }
      this.configStore.dropPendingWorktreeRemoval(host, params.path);
    } catch (error) {
      // The session is already gone, so this is the ledger's problem, not the
      // user's: no blocking error, just a record that outlives the failure.
      this.failWorktreeRemoval(
        host,
        params,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

/** One failed attempt: keep the record, count it, and hold it back (场景 6). */
  failWorktreeRemoval(
    this: DesktopHost,
    host: string,
    params: { path: string },
    reason: string,
  ): void {
    console.warn(
      `[DesktopHost] worktree 清理未完成，已记入待清理列表 host=${host} path=${params.path}: ${reason}`,
    );
    this.configStore.failPendingWorktreeRemoval(
      host,
      params.path,
      reason,
      DesktopHost.worktreeRecoveryBackoffMs,
    );
  }

/**
   * Startup + periodic retry of worktree removals that did not go through
   * (spec desktop-sessions.md「删除 worktree 会话失败后的自动回收」场景 5/6).
   */
  startWorktreeRecovery(this: DesktopHost): void {
    // Sweep on every call, arm the interval only once: the webview may report
    // ready more than once, and a repeat must not stack timers — but a repeat
    // is also the cheapest moment to pick up a record written since the last
    // pass.
    void this.retryPendingWorktreeRemovals();
    if (this.worktreeRecoveryTimer) return;
    this.worktreeRecoveryTimer = setInterval(() => {
      void this.retryPendingWorktreeRemovals();
    }, DesktopHost.worktreeRecoveryIntervalMs);
  }

/**
   * One pass over the ledger.
   *
   * - `nextAttemptAt` in the future = backoff, skip (场景 6).
   * - State "removing" = the previous attempt never reported back (quit or crash
   *   mid-flight), so it is retried like a failure (场景 7).
   * - A remote host that is not connected right now is skipped **without**
   *   counting an attempt: connecting from a background sweep would surface a
   *   connect prompt/progress for a host the user is not looking at, and an
   *   unreachable host is not a verdict about the directory (场景 8).
   */
  async retryPendingWorktreeRemovals(this: DesktopHost): Promise<void> {
    const records = this.configStore.listPendingWorktreeRemovals();
    if (records.length === 0) return;
    const now = Date.now();
    for (const record of records) {
      if (record.nextAttemptAt !== undefined && record.nextAttemptAt > now) {
        continue;
      }
      // Only sweep hosts that are connected right now: dialing a host from a
      // background sweep would surface connect progress for a host the user is
      // not looking at.
      if (record.host !== LOCAL_HOST && !this.remoteHosts.has(record.host)) {
        continue;
      }
      let leftover: boolean;
      try {
        // Unlike the RPC, this distinguishes "directory gone" from "host
        // unreachable" — the two answers the sweep must treat differently.
        leftover = await this.pathExistsOn(record.host, record.path);
      } catch (error) {
        console.warn(
          `[DesktopHost] 待清理 worktree 本轮跳过（主机不可达）host=${record.host} path=${record.path}:`,
          error,
        );
        continue;
      }
      if (!leftover) {
        // Worth the call even with the directory gone: the branch it was
        // created on can outlive it, and removal is idempotent by contract.
        console.info(
          `[DesktopHost] 待清理 worktree 目录已不在，只回收临时分支 host=${record.host} path=${record.path}`,
        );
      }
      await this.removeWorktree(record.host, {
        path: record.path,
        branch: record.branch,
        repoRoot: record.repoRoot,
        hookBased: record.hookBased,
      });
    }
  }
}
