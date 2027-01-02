/**
 * DesktopHost domain module: connections.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import type { DesktopHost } from "../../desktopHost";
import { dialog, nativeTheme, powerMonitor } from "electron";
import type { BrowserWindow } from "electron";
import * as fs from "fs";
import * as path from "path";
import type { StartupStage } from "@lewis617/lewis/host";
import { execFileAsyncHidden } from "@lewis617/lewis/host";
import { DesktopConfigData } from "../../configStore";
import { UpdateToast, DesktopHostOption } from "../../types/webview";
import { LOCAL_HOST, hostDisplayLabel, validateSshConnectionInput, newSshConnectionId, setSshConnections as installSshConnections, getSshConnections, readSshConfigHosts, isSshConnectionId, type SshConnection, type SshConnectionInput } from "../../sshHosts";
import { isWslHost, isWslSupportedPlatform, listWslDistros, parseWslHostId, wslHostId, assertWslDistroReady } from "../../wslHosts";
import { ensureRemoteDaemon, connectRemoteDaemon, RemoteHostUnreachableError } from "../../remoteHosts";
import { hostLog } from "../../hostLog";
import { parseCloneDeepLink, repoDirectoryName, CloneDeepLink } from "../../deepLink";
import { SessionMessageStat } from "../../memorySampler";
import { primeLoginShellEnv } from "../../loginShellEnv";
import { HOST_CHANNEL } from "../../channels";
import { DEEP_LINK_CLONE_TIMEOUT_MS, DEEP_LINK_DEDUPE_MS, formatGitError } from "../shared";
import { NotificationRouter } from "../../daemon/notificationRouter";
import { DaemonTransport, type RpcClient } from "../../daemon/transport";

export class ConnectionsDomain {
/**
   * 主窗口接进来（index.ts 建完窗口调一次；macOS 关窗后点 Dock 图标重建时会是
   * 一个新窗口，监听随旧窗口销毁一起走）。顺手挂上「用户回到前台」：任务栏
   * 闪烁 / Dock 弹跳到此为止（spec desktop-notifications.md 故事 4 场景 3）；
   * 角标不动 —— 等确认真的处理完才经 `close` 清零。
   */
  setMainWindow(this: DesktopHost, win: BrowserWindow): void {
    this.mainWindow = win;
    win.on("focus", () => this.notifications.stopAttention());
    // 窗口尺寸变化后重新分配可见分屏（spec desktop-split-pane.md「窗口变窄时
    // 分屏让位」）：放不下的分屏整体收起，变宽后原样放回。只改可见集合，不动
    // 会话、agent 与用户设的比例。
    win.on("resize", () => this.reflowPanes());
  }

/** Graceful shutdown for app quit (FR-015): destroy every live agent. */
  async dispose(this: DesktopHost): Promise<void> {
    nativeTheme.off("updated", this.onNativeThemeUpdated);
    powerMonitor.off("resume", this.onSystemResume);
    powerMonitor.off("suspend", this.onSystemSuspend);
    powerMonitor.off("on-battery", this.onPowerSourceChange);
    powerMonitor.off("on-ac", this.onPowerSourceChange);
    // 退出即释放空闲休眠的占用，不留下跨进程的 blocker（故事 2 场景 8）。
    this.keepAwake.dispose();
    // The app is quitting — that is not an accidental drop, so no reconnect
    // sequence may outlive this call (spec scenario 13).
    this.disposed = true;
    this.notifications.closeAll();
    this.terminalManager.killAll();
    this.htmlPreviewServer.dispose();
    // 开发服务器是**托管进程**：退出必须先收（场景 26），否则窗口没了、端口还
    // 占着。放在 agent 销毁之前 —— 它只跟 launch.json 和工作根有关，不依赖会话。
    await this.disposeDevServers();
    for (const t of this.paneThrottles.values()) {
      for (const timer of [
        t.streamingContentTimer,
        t.streamingReasoningTimer,
      ]) {
        if (timer) clearTimeout(timer);
      }
    }
    this.paneThrottles.clear();
    // Local agents die with the app; remote agents run on a daemon that must
    // survive this quit, so their sessions are left running (真后台).
    await Promise.allSettled(
      [...this.agents.values()]
        .filter((agent) => this.hostForAgent(agent) === LOCAL_HOST)
        .map((agent) => agent.destroy()),
    );
    this.agents.clear();
    this.agentHosts.clear();
    this.reportedMessageStats.clear();
    this.panes = [{ paneId: "pane-1", agent: null }];
    this.focusedPaneId = "pane-1";
    this.hostState.clear();
    this.client?.dispose();
    this.client = null;
    this.router = null;
    this.initPromise = null;
    for (const entry of this.remoteHosts.values()) {
      entry.client?.dispose();
      entry.close?.();
    }
    this.remoteHosts.clear();
    if (this.worktreeRecoveryTimer) {
      clearInterval(this.worktreeRecoveryTimer);
      this.worktreeRecoveryTimer = null;
    }
  }

/**
   * Effective theme for the preload's sync IPC — applied to <html data-theme>
   * before first paint so the initial frame already matches the resolved
   * appearance (OS or the user's fixed preference, FR-019, no flash on launch).
   */
  getInitialEffectiveTheme(this: DesktopHost): "light" | "dark" {
    return this.getCurrentEffectiveTheme();
  }

/** Resolved appearance: the OS colors under nativeTheme.themeSource, honoring
   *  a fixed 浅色/深色 preference when set ("system" follows the OS). */
  getCurrentEffectiveTheme(this: DesktopHost): "light" | "dark" {
    try {
      return nativeTheme.shouldUseDarkColors ? "dark" : "light";
    } catch {
      return "dark";
    }
  }

/**
   * Conversation volume each pane's **renderer** is holding, sampled alongside
   * the renderer memory reading (memorySampler.ts).
   *
   * Reported by the webview (`desktopReportMessageStats`) on every list change:
   * this host keeps no messages of its own (spec ui/message-rendering-system.md
   * 「宿主不保留消息内容，用的时候现取」), so it has nothing to count — and the
   * reading is about the renderer's heap anyway. A pane that has not reported yet
   * is left out (its count is unknown, not zero).
   */
  getMessageStats(this: DesktopHost): SessionMessageStat[] {
    const stats: SessionMessageStat[] = [];
    for (const pane of this.panes) {
      const agent = pane.agent;
      const reported = this.reportedMessageStats.get(pane.paneId);
      if (!agent || !reported) continue;
      stats.push({
        paneId: pane.paneId,
        sessionId: agent.sessionId,
        messages: reported.messages,
        blocks: reported.blocks,
        tokens: agent.latestTotalTokens,
      });
    }
    return stats;
  }

// ------------------------------------------------------------------

  postMessage(this: DesktopHost, message: unknown): void {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send(HOST_CHANNEL, message);
    }
  }

/**
   * Surface an event as a non-modal in-app toast (bottom-right).
   * Window-global: the webview shows it on the root instance only, so it never
   * becomes a chat message and never flips the pane out of the new-session
   * picker state.
   *
   * A caller that keeps a toast **up to date** passes a stable `id`: the webview
   * replaces a toast with the same id in place, which is how a long operation
   * ("正在导出…") turns into its result without stacking two rows.
   */
  showToast(this: DesktopHost, toast: Omit<UpdateToast, "id"> & { id?: string }): void {
    this.postMessage({
      command: "showToast",
      toast: {
        ...toast,
        id:
          toast.id ??
          `toast-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      },
    });
  }

/**
   * 把一段错误原因压成能塞进 toast 的一句话：折掉换行与连续空白（Node 的
   * `Error.stack` 与 RPC 报错常常多行），过长时**保留尾部** —— 原因通常写在
   * 最后（`... Caused by: ECONNREFUSED`），从前截断只会留下「是什么操作失败」
   * 而丢掉「为什么失败」。
   */
  errorSummary(this: DesktopHost, text: string, limit = 200): string {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length <= limit ? flat : `…${flat.slice(-limit)}`;
  }

/**
   * 打开外部链接失败（没有可用的浏览器、默认浏览器注册损坏等）时告知用户。
   * 系统层面打不开时不提示的话，点击看起来就是「毫无反应」——失败与「已在后台
   * 打开但没抢到焦点」无法区分。所有打开外部链接的入口都走这里。
   */
  reportExternalOpenFailure(this: DesktopHost, error: unknown): void {
    this.showToast({
      message: `打开外部链接失败：${error instanceof Error ? error.message : String(error)}`,
      type: "error",
    });
  }

/**
   * 推送 macOS 窗口全屏状态 (desktopFullScreen, spec「macOS 隐藏标题栏」场景 7)。
   * Window-global，无 paneId；webview 据此在全屏（红绿灯隐藏）时收起红绿灯让位。
   */
  notifyFullScreen(this: DesktopHost, fullScreen: boolean): void {
    this.postMessage({ command: "desktopFullScreen", fullScreen });
  }

/**
   * 真正在跑的**本地**会话数：退出确认的判据（spec desktop-shell.md「退出时
   * 保护运行中的会话」场景 1/6）。
   *
   * 取 `agents` 池里的实时运行态而非侧栏树快照——快照是上一次推送的留影，
   * 「刚结束还没推」「刚启动还没推」都会数错。运行中口径：正在流式生成、正在
   * 执行工具（两者都在 `isStreaming` 里，工具执行本身属于一个 turn），或正等待
   * 用户确认。空白会话没有 turn 在跑，自然不计（场景 5）；远端会话跑在远端
   * daemon 上，退出应用不会打断（场景 6）。同一会话显示在两个分屏时是同一个
   * agent 对象，只计一次（边界情况「多分屏」）。
   */
  countRunningLocalSessions(this: DesktopHost): number {
    const waiting = new Set(
      [...this.pendingConfirmations.values()].map((pending) => pending.agent),
    );
    let running = 0;
    for (const agent of this.agents.values()) {
      if (this.hostForAgent(agent) !== LOCAL_HOST) continue;
      if (agent.isStreaming || waiting.has(agent)) running += 1;
    }
    return running;
  }

sendWorkdirState(this: DesktopHost): void {
    const host = this.currentHost;
    // 本地缓存那份先发：它是同步可得的，且是旧版机器（没有 `getRecentWorkdirs`）
    // 唯一的来源。机器侧那份读到后紧跟着补一次，晚到的旧主机结果即弃（spec
    // core/recent-workdirs.md）。
    this.pushWorkdirState(
      host,
      this.configStore.getRecentWorkdirsForHost(host),
    );
    void this.readRecentWorkdirsFromHost(host).then((dirs) => {
      if (!dirs) return;
      if (this.currentHost !== host) return;
      this.pushWorkdirState(host, dirs);
    });
  }

pushWorkdirState(this: DesktopHost, host: string, recentWorkdirs: string[]): void {
    this.pushedRecentWorkdirs.set(host, recentWorkdirs);
    const connections = getSshConnections();
    this.postMessage({
      command: "desktopWorkdirState",
      workdir: this.workdir,
      host,
      // SSH host ids = connection library entry ids (the picker appends local
      // itself through hostOptions).
      hosts: connections.map((connection) => connection.id),
      hostOptions: this.hostOptions(),
      // Full entries so the connection dialog can prefill every field.
      sshConnections: connections,
      recentWorkdirs,
    });
  }

/**
   * Selectable hosts in display order. WSL 1 distros are listed but disabled
   * (场景 2): the session runs a Linux daemon inside the distro (on the managed
   * Node.js runtime), which WSL 1 cannot be relied on to provide — hiding them
   * outright would look like a missing install.
   */
  hostOptions(this: DesktopHost): DesktopHostOption[] {
    const options: DesktopHostOption[] = [
      { id: LOCAL_HOST, label: hostDisplayLabel(LOCAL_HOST), kind: "local" },
    ];
    for (const distro of this.wslDistros) {
      options.push({
        id: wslHostId(distro.name),
        // The menu already groups WSL entries under a "WSL" heading; the
        // "(WSL)" suffix lives in displayLabelForHost where there is no group.
        label: distro.name,
        kind: "wsl",
        ...(distro.version === 2
          ? {}
          : { disabled: true, hint: "WSL 1: not supported" }),
      });
    }
    for (const connection of getSshConnections()) {
      options.push({ id: connection.id, label: connection.name, kind: "ssh" });
    }
    return options;
  }

  /** Probe WSL distros, then re-push the picker state with the result. */
  async refreshWslDistros(this: DesktopHost): Promise<void> {
    if (!isWslSupportedPlatform()) {
      this.wslDistros = [];
      return;
    }
    this.wslDistros = await listWslDistros();
    this.repushHostState();
  }

  /**
   * Populate the SSH connection library from configStore; on first run import
   * ~/.ssh/config host aliases once (entries + migrated flag in one write).
   */
  loadSshConnections(this: DesktopHost): void {
    let connections = this.configStore.getSshConnections();
    if (!this.configStore.getSshConnectionsMigrated()) {
      const known = new Set(connections.map((connection) => connection.id));
      for (const alias of readSshConfigHosts()) {
        if (known.has(alias)) continue;
        known.add(alias);
        connections.push({ id: alias, name: alias, host: alias });
      }
      this.configStore.setSshConnections(connections, true);
      connections = this.configStore.getSshConnections();
    }
    installSshConnections(connections);
  }

/**
   * Re-push the picker state (host list, labels, recents) **without dialing a
   * host**: `sendWorkdirState` re-reads the recents from the machine, which
   * would connect to a host that is unreachable or mid-reconnect just to
   * refresh a list. Used after host-list or connection state changes.
   */
  repushHostState(this: DesktopHost): void {
    const host = this.currentHost;
    this.pushWorkdirState(
      host,
      this.pushedRecentWorkdirs.get(host) ??
        this.configStore.getRecentWorkdirsForHost(host),
    );
    // 定时任务快照里的主机表也来自这里（本机 + WSL + SSH）：探测完成、连接被
    // 删/改之后必须整份重推，否则界面还拿着旧表去判「这条任务的位置还能不能用」。
    // 任务还没启动时它自己会 return。
    this.postScheduledTasks();
  }

/**
   * 这台机器自己的最近打开目录（`~/.lewis/recent-workdirs.json`）。问不到就返回
   * `undefined` —— 调用方保留本地缓存那份，而不是把列表清空。
   */
  async readRecentWorkdirsFromHost(
    this: DesktopHost,
    host: string,
  ): Promise<string[] | undefined> {
    try {
      await this.ensureClientFor(host);
      const result = (await this.utilityClientFor(host).request(
        "getRecentWorkdirs",
        {},
      )) as { dirs?: unknown } | null;
      const dirs = result?.dirs;
      if (!Array.isArray(dirs)) return undefined;
      const list = dirs.filter((dir): dir is string => typeof dir === "string");
      // 机器那份是真相（含它自己的归一口径：工作树路径读出来就是仓库根），
      // 顺手把本地回退缓存对齐，避免主机再次不可达时显示一份过期的路径。
      this.configStore.setRecentWorkdirsForHost(host, list);
      return list;
    } catch {
      return undefined;
    }
  }

/** 把用户选定的目录记到**那台机器**上；失败静默（记不住不影响开会话）。 */
  async rememberWorkdirOnHost(
    this: DesktopHost,
    host: string,
    dir: string,
  ): Promise<void> {
    try {
      await this.ensureClientFor(host);
      await this.utilityClientFor(host).request("rememberRecentWorkdir", {
        workdir: dir,
      });
    } catch {
      // 旧版机器没有这个方法；本地缓存那份仍然记着（见 activateWorkdir）。
    }
  }

/**
   * 从最近打开列表里删掉一个目录（spec core/recent-workdirs.md 场景 6）。
   *
   * 必须**先落在那台机器上**：只删本地回退缓存的话，紧跟其后的
   * `sendWorkdirState` 重读机器那份就把条目带回来了——这正是「删不掉」。
   * 旧版机器没有 `forgetRecentWorkdir` 时降级为只清本地缓存（条目可能在下一次
   * 读取时重现，不报错）；主机不可达时按既有约束保留条目。
   */
  async forgetRecentDir(this: DesktopHost, host: string, dir: string): Promise<void> {
    try {
      await this.ensureClientFor(host);
      await this.utilityClientFor(host).request("forgetRecentWorkdir", {
        workdir: dir,
      });
    } catch {
      // Old daemons may not implement forgetRecentWorkdir; fall back to local.
    }
    // Picker-only hygiene: removing a recent dir never touches the
    // index-derived session tree (FR-006), so no refreshSessionTree here.
    this.configStore.removeRecentWorkdir({ host, path: dir });
    this.sendWorkdirState();
  }

// ------------------------------------------------------------------

  ensureClient(this: DesktopHost): Promise<void> {
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      // Connect to the shared lewis daemon over its unix socket / named pipe.
      // LewisDaemonClient auto-starts `lewis --daemon` when no daemon is up, on
      // the managed Node.js runtime, running the shared CLI copy at
      // `~/.lewis/cli` that DaemonTransport publishes from the app's bundled
      // `resources/cli` — the same copy the CLI and the Feishu bridge use.
      await primeLoginShellEnv();

      const client = new DaemonTransport();
      this.client = client;
      this.router = new NotificationRouter(client);
      this.registerHostGlobalHandlers(this.router, LOCAL_HOST);
      this.router.attach();
      client.onClosed((reason) => this.onLocalClientClosed(reason));
      await client.connect();
    })();

    this.initPromise.catch(() => {
      // Allow retry after a failed init.
      this.initPromise = null;
      this.client = null;
      this.router = null;
    });
    return this.initPromise;
  }

/**
   * 本地 lewis daemon 连接断开了（daemon 退出、崩溃或被 kill）。没有人在等
   * 它，所以不处理的话用户要等到下一次发消息才看到「发送消息失败」。
   *
   * 这里只做三件事：把本地主机的 agent 全部解绑（进程没了，它们也都没了）、把
   * 客户端三件套清掉 —— `initPromise = null` 正是既有那条懒重启路径的开关，下一次
   * 访问本地会话时 `ensureClient()` 会重新 spawn，不另造重启循环 —— 以及告诉用户
   * 发生了什么。stderr 尾巴只进日志：它可能很长（而且常常是 CLI 自己的堆栈），
   * toast 只留退出摘要。文案里不提「重启编辑器 / 重装 CLI」：本地进程由这个宿主
   * 自己重启，不需要用户手动操作。
   */
  onLocalClientClosed(this: DesktopHost, reason: string): void {
    if (this.disposed) return;
    hostLog.error("[DesktopHost] lewis daemon 连接已断开:", reason);
    this.dropHostAgents(LOCAL_HOST);
    this.initPromise = null;
    this.client = null;
    this.router = null;
    this.showToast({
      message: "lewis daemon 连接已断开，重新打开该会话将自动重连",
      type: "error",
    });
  }

  /**
   * User-requested restart of the LOCAL lewis daemon (command palette action).
   * Remote SSH/WSL daemons are deliberately untouched. The client tears the old
   * daemon down (shutdown → wait for the socket → kill fallback) and spawns a
   * fresh one through the existing connectWithStart path; active local sessions
   * are interrupted, which the initial toast states up front.
   */
  async handleRestartDaemon(this: DesktopHost): Promise<void> {
    if (this.disposed) return;
    if (this.restartDaemonPromise) return this.restartDaemonPromise;
    const run = (async () => {
      const running = this.countRunningLocalSessions();
      hostLog.info(
        "[DesktopHost] restarting local lewis daemon",
        running > 0
          ? "(" + running + " running local session(s) will be interrupted)"
          : "",
      );
      this.showToast({
        id: "daemon-restart",
        type: "info",
        message:
          running > 0
            ? "正在重启本地 lewis daemon…（将中断 " +
              running +
              " 个正在运行的本地会话）"
            : "正在重启本地 lewis daemon…",
      });
      try {
        await this.ensureClient();
        const client = this.client;
        if (!client) throw new Error("lewis daemon client not initialized");
        // Detach local agents first: the shutdown destroys every daemon-side
        // session, and their notifications must not race the teardown.
        this.dropHostAgents(LOCAL_HOST);
        await client.restartDaemon();
        this.refreshSessionTree();
        this.pushPanes();
        hostLog.info("[DesktopHost] local lewis daemon restarted");
        this.showToast({
          id: "daemon-restart",
          type: "success",
          message: "本地 lewis daemon 已重启",
        });
      } catch (error) {
        hostLog.error(
          "[DesktopHost] restarting local lewis daemon failed:",
          error,
        );
        this.showToast({
          id: "daemon-restart",
          type: "error",
          message:
            "重启本地 lewis daemon 失败：" +
            this.errorSummary(
              error instanceof Error ? error.message : String(error),
            ),
        });
      }
    })();
    this.restartDaemonPromise = run;
    try {
      await run;
    } finally {
      if (this.restartDaemonPromise === run) this.restartDaemonPromise = null;
    }
  }

/**
   * 订阅 CLI 侧的进程级事件：它们是这件事**只在这个进程里知道**、且早于任何会话
   * 绑定的，通知不带 sessionId，走全局处理器。
   *
   * - `startupStage`（spec ui/stdio-transport.md）：工具依赖下载与「正在启动
   *   会话…」；宿主管不了 CLI 报什么，只负责按主机归属到分屏。
   * - `hostNotice`：进程级提示（settings 解析失败、插件后台补装等）。桌面端按文案
   *   去重一次，文案取 CLI 给的原文、不自造；按 kind 决定提示级别（插件补装为
   *   info，其余为 error）。
   */
  registerHostGlobalHandlers(
    this: DesktopHost,
    router: NotificationRouter,
    host: string,
  ): void {
    router.registerGlobal("startupStage", (params) => {
      const stage = (params as { stage?: string })?.stage;
      if (typeof stage !== "string") return;
      this.reportStartupStage(host, stage as StartupStage);
    });
    router.registerGlobal("hostNotice", (params) => {
      const p = params as { kind?: string; message?: string };
      const message = typeof p?.message === "string" ? p.message.trim() : "";
      if (!message) return;
      if (this.lastHostNoticeToast === message) return;
      this.lastHostNoticeToast = message;
      // 插件后台补装的进度/完成提示是信息性的；其余（如配置解析失败）保持错误色。
      const informational =
        p?.kind === "pluginAutoInstalling" ||
        p?.kind === "pluginAutoInstalled";
      this.showToast({ message, type: informational ? "info" : "error" });
    });
  }

/**
   * Ensure the shared lewis daemon client for a host exists.
   *
   * 连接收口就是这台主机阶段流的终点（spec ui/stdio-transport.md 场景 9）：所有
   * 等它的人（分支查询、目录浏览、恢复、起会话）都从这条 promise 上醒来，所以清
   * 文案也挂在这里，而不是每个调用点各清一次。**不改返还的 promise**：旁挂一个
   * then 去清，等它的人拿到的还是原来那条链（多包一层 async 会让紧随其后的代码
   * 多让出一个微任务，启动期的时序因此变过）。
   */
  ensureClientFor(this: DesktopHost, host: string): Promise<void> {
    const ready =
      host === LOCAL_HOST
        ? this.ensureClient()
        : (() => {
            const distro = parseWslHostId(host);
            return distro
              ? this.ensureWslClient(host, distro)
              : this.ensureRemoteHostClient(host);
          })();
    const settle = () => this.clearPaneStagesForHost(host);
    void ready.then(settle, settle);
    return ready;
  }

  /**
   * WSL distro host. The distro lives on this machine, so there is no ssh
   * tunnel: a local endpoint proxy spawns one wsl.exe node bridge per desktop
   * connection, relaying to the lewis daemon socket inside the distro. CLI
   * provisioning reuses ensureRemoteDaemon unchanged (only the process that
   * carries each command differs: wsl.exe instead of ssh).
   */
  ensureWslClient(this: DesktopHost, host: string, distro: string): Promise<void> {
    const existing = this.remoteHosts.get(host);
    if (existing) return existing.initPromise;

    const entry: {
      client: DaemonTransport | null;
      router: NotificationRouter | null;
      close: (() => void) | null;
      initPromise: Promise<void>;
    } = {
      client: null,
      router: null,
      close: null,
      initPromise: Promise.resolve(),
    };
    this.remoteHosts.set(host, entry);

    entry.initPromise = (async () => {
      this.reportStartupStage(host, "connecting", distro);
      await assertWslDistroReady(distro);
      const { socketPath: daemonSocket, runtimePath } = await ensureRemoteDaemon(
        host,
        (message) => this.showToast({ message, type: "info" }),
        (stage) => this.reportStartupStage(host, stage),
      );
      const endpoint = await connectRemoteDaemon(host, daemonSocket, runtimePath);
      const client = new DaemonTransport({
        socketPath: endpoint.socketPath,
        autoStart: false,
      });
      const router = new NotificationRouter(client);
      this.registerHostGlobalHandlers(router, host);
      router.attach();
      entry.client = client;
      entry.router = router;
      entry.close = endpoint.close;
      let connected = false;
      client.onClosed(() => {
        if (!connected) return;
        this.onWslClientClosed(host, distro);
      });
      await client.connect();
      connected = true;
    })();

    entry.initPromise.catch(() => {
      // Allow retry after a failed init (distro started later, CLI push failed).
      entry.client?.dispose();
      entry.client = null;
      entry.router = null;
      entry.close?.();
      entry.close = null;
      if (this.remoteHosts.get(host) === entry) this.remoteHosts.delete(host);
    });
    return entry.initPromise;
  }

  /** The distro's daemon connection dropped; sessions stay on disk. */
  onWslClientClosed(this: DesktopHost, host: string, distro: string): void {
    if (this.disposed) return;
    const entry = this.remoteHosts.get(host);
    this.remoteHosts.delete(host);
    entry?.close?.();
    this.dropHostAgents(host);
    this.showToast({
      message:
        "WSL distro '" +
        distro +
        "' connection closed; reopen the session to reconnect",
      type: "error",
    });
  }

  /**
   * Ensure the remote host's lewis daemon is running (pushing the bundled CLI
   * when stale), then attach to it through the local endpoint proxy / tunnel.
   * Failed init deletes the entry so a later attempt can retry.
   */
  ensureRemoteHostClient(this: DesktopHost, host: string): Promise<void> {
    const existing = this.remoteHosts.get(host);
    if (existing) return existing.initPromise;

    const entry: {
      client: DaemonTransport | null;
      router: NotificationRouter | null;
      close: (() => void) | null;
      initPromise: Promise<void>;
    } = {
      client: null,
      router: null,
      close: null,
      initPromise: Promise.resolve(),
    };
    this.remoteHosts.set(host, entry);

    entry.initPromise = (async () => {
      this.reportStartupStage(host, "connecting", host);
      const { socketPath: daemonSocket, runtimePath } = await ensureRemoteDaemon(
        host,
        (message) => this.showToast({ message, type: "info" }),
        (stage) => this.reportStartupStage(host, stage),
      );
      const endpoint = await connectRemoteDaemon(host, daemonSocket, runtimePath);
      const client = new DaemonTransport({
        socketPath: endpoint.socketPath,
        autoStart: false,
      });
      const router = new NotificationRouter(client);
      this.registerHostGlobalHandlers(router, host);
      router.attach();
      entry.client = client;
      entry.router = router;
      entry.close = endpoint.close;
      let connected = false;
      client.onClosed(() => {
        if (!connected) return;
        this.onRemoteHostClientClosed(host);
      });
      await client.connect();
      connected = true;
    })();

    entry.initPromise.catch(() => {
      // Allow retry after a failed init (host unreachable, CLI push failed).
      entry.client?.dispose();
      entry.client = null;
      entry.router = null;
      entry.close?.();
      entry.close = null;
      if (this.remoteHosts.get(host) === entry) this.remoteHosts.delete(host);
    });
    return entry.initPromise;
  }

  /**
   * The remote connection dropped (network blip, host reboot). The remote
   * daemon keeps running; release the local entry and bound agents, and let
   * the next session open reconnect.
   */
  onRemoteHostClientClosed(this: DesktopHost, host: string): void {
    if (this.disposed) return;
    const entry = this.remoteHosts.get(host);
    this.remoteHosts.delete(host);
    entry?.close?.();
    this.dropHostAgents(host);
    this.showToast({
      message:
        "Connection to " +
        this.displayLabelForHost(host) +
        " closed; reopen the session to reconnect",
      type: "error",
    });
  }

/** Resolve the (client, router) pair for a host, throwing if not initialized. */
  clientFor(this: DesktopHost, host: string): {
    client: RpcClient;
    router: NotificationRouter;
  } {
    if (host === LOCAL_HOST) {
      if (!this.client || !this.router)
        throw new Error("lewis daemon client not initialized");
      return { client: this.client, router: this.router };
    }
    const entry = this.remoteHosts.get(host);
    if (!entry?.client || !entry.router)
      throw new Error("lewis daemon client not initialized for host " + host);
    return { client: entry.client, router: entry.router };
  }

/** Utility (non-session-scoped) client for a host — plugins, git, file RPCs. */
  utilityClientFor(this: DesktopHost, host: string): RpcClient {
    return this.clientFor(host).client;
  }

// ------------------------------------------------------------------

  async handleWebviewReady(this: DesktopHost): Promise<void> {
    try {
      const host = this.currentHost;
      // Best-effort WSL probe: non-Windows or WSL-less machines resolve to []
      // and the picker simply shows no WSL group.
      void this.refreshWslDistros();
      // Fresh-launch auto new-session — once per app run, at the first ready.
      // The launch is pristine when no workdir was chosen and no pane binds an
      // agent yet: treat it as one automatic 新对话 click so opening the app
      // lands on a usable new conversation at the most recent directory (when
      // recents exist) instead of a look-alike blank welcome. backOffOnRestore
      // reuses the delete-session guard: a historical session the user clicks
      // while this spawn is still initializing owns the pane, and the
      // just-spawned agent is discarded instead of clobbering their view.
      if (!this.autoNewSessionOnLaunchDone) {
        this.autoNewSessionOnLaunchDone = true;
        if (!this.workdir && this.panes.every((p) => !p.agent)) {
          await this.handleNewSession(this.focusedPaneId, true);
        }
      }
      if (!this.workdir) {
        // No workdir selected yet — ensure the lewis daemon client so
        // settings/recents RPCs work, but skip agent creation until the user
        // picks a workdir from the sidebar dropdown.
        await this.ensureClientFor(host);
      } else if (this.panes.every((p) => !p.agent)) {
        // First-time bootstrap only: spawn at the chosen workdir when NO pane
        // holds an agent yet. A repeat webviewReady (e.g. a new pane mounting
        // while another pane still runs a worktree session) must not re-spawn —
        // this.workdir may be a stale worktree path from the focused pane, and
        // the new pane's agent is already being spawned by handleNewSessionInNewPane.
        const agent = await this.spawnAgent({ host, workdir: this.workdir });
        this.bindAgentToPane(this.focusedPaneId, agent);
      }
      await this.pushInitialState();
      this.refreshSessionTree();
      // 定时任务（spec automation/scheduled-tasks.md）：界面起来、任务表能显示了
      // 之后再开闸。start() 里那一次 tick 就是「应用关着时错过了」的补跑，提前开
      // 的话用户看不到它的「运行中」。
      this.startScheduledTasks();
      // Worktree removals that did not go through are retried from here
      // (spec desktop-sessions.md「删除 worktree 会话失败后的自动回收」场景 5).
      this.startWorktreeRecovery();

    } catch (error) {
      console.error("[DesktopHost] 初始化智能体失败:", error);
      this.showToast({
        message: `初始化失败：${error instanceof Error ? error.message : String(error)}。可通过侧边栏切换工作目录重试，或重启应用`,
        type: "error",
      });
    }
  }

/**
   * Check a directory exists on a host. S1 only supports the local host (remote
   * hosts are deferred to S5); success is the verdict "usable directory" —
   * exactly what every caller (typed path, recent entry, repo root, restore)
   * needs.
   */
  async pathExistsOn(this: DesktopHost, host: string, dir: string): Promise<boolean> {
    if (host === LOCAL_HOST) return fs.existsSync(dir);
    try {
      await this.ensureClientFor(host);
    } catch (error) {
      throw error instanceof RemoteHostUnreachableError
        ? error
        : new RemoteHostUnreachableError(host, error);
    }
    try {
      await this.utilityClientFor(host).request("listDirectories", { dir });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The daemon answers "目录不存在或不可读" for a missing/unreadable dir —
      // that is a verdict about the path. Any other failure is the transport:
      // callers must not delete sessions or recents on a transient outage.
      if (message.includes("目录不存在或不可读")) return false;
      throw new RemoteHostUnreachableError(host, error);
    }
  }

/**
   * 切到某台主机后，若分屏还停在「新对话」状态，就在这台主机的默认目录上把会话建起来
   * （spec desktop/desktop-remote.md 场景 28）。
   *
   * 判据是分屏**没有 agent**。主机的最近目录只是选择器里的默认值，宿主这边并没有
   * 会话，于是分屏处在半残状态：工作目录显示着远端路径，输入 `/` 却拿不到命令
   * （斜杠弹层要过 agent 取命令，见 handleSlashCommandsRequest），直接发送消息会被
   * 「请先选择工作目录」拦下。本地新对话没这个问题——它绑着一个空白 agent；切主机把
   * 空白 agent 解绑之后补一个，两个入口就一致了：命令弹层、直接发送、`@` 文件搜索
   * 都立即可用。
   *
   * 失败静默：主机不可达时连接本身已有 toast，这里再推系统消息反而会把分屏踢出
   * 「新对话」状态（`pushSystemMessage` 算作会话内容），让用户连目录都选不了。
   */
  async openDefaultSessionOnHost(
    this: DesktopHost,
    paneId: string,
    host: string,
  ): Promise<void> {
    if (this.agentForPane(paneId) || this.pendingRestores.has(paneId)) return;
    // 目录取本机缓存那份（不额外发 RPC）：切主机本身已经在拉远端那份 recents，
    // 这里再要一次除了多一次往返，还会在隧道刚断开时把「空闲后不再重连」的重连
    // 序列又踢起来。会话一旦激活，`workdir` 就由那个 agent 决定（activateAgentInPane
    // → sendWorkdirState），选择器显示的就是实际工作的目录，不会与这里分叉。
    const dir = this.configStore.getRecentWorkdirsForHost(host)[0];
    if (!dir) return;
    try {
      const agent = await this.spawnAgent({ host, workdir: dir });
      // 建会话期间用户又切了主机、绑了别的会话、开始恢复、或把焦点移到了别的分屏
      // → 丢弃这次的空会话，绝不抢用户当前的视图与焦点。
      if (
        (this.hostState.get(paneId) ?? LOCAL_HOST) !== host ||
        this.focusedPaneId !== paneId ||
        this.agentForPane(paneId) ||
        this.pendingRestores.has(paneId)
      ) {
        await this.discardAgent(agent);
        return;
      }
      await this.activateAgentInPane(paneId, agent);
    } catch {
      // 见上：静默。
    }
  }

/**
   * Pick a host for the focused pane's new-session workdir picker. Only 本地,
   * a WSL distro, or one of the saved SSH connections is accepted; switching
   * host re-sends workdir state so the picker shows that host's recents (spec
   * scenario 1).
   */
  async handleSelectHost(this: DesktopHost, host: string): Promise<void> {
    if (host !== LOCAL_HOST && !isWslHost(host) && !isSshConnectionId(host)) {
      this.showToast({ message: "Unknown host: " + host, type: "error" });
      return;
    }
    if (isWslHost(host)) {
      // A distro may have been uninstalled since the list was probed — refuse
      // the switch rather than letting the failure surface at agent spawn.
      const distro = parseWslHostId(host) ?? "";
      if (
        !this.wslDistros.some(
          (d) => d.name.toLowerCase() === distro.toLowerCase(),
        )
      ) {
        this.showToast({
          message: "WSL distro '" + distro + "' is not available",
          type: "error",
        });
        void this.refreshWslDistros();
        return;
      }
    }
    const pid = this.focusedPaneId;
    const active = this.agentForPane(pid);
    if (
      active &&
      !this.hasMessageContent(active) &&
      this.hostForAgent(active) !== host
    ) {
      this.bindAgentToPane(pid, null);
      void this.pushPaneSessionState(pid);
    }
    this.hostState.set(pid, host);
    if (!this.agentForPane(pid)) {
      this.workdir = undefined;
      this.postMessage({
        command: "updateWorkdir",
        paneId: pid,
        workdir: undefined,
      });
    }
    this.ensureClientFor(host)
      .then(async () => {
        await this.openDefaultSessionOnHost(pid, host);
      })
      .catch((error) => {
        this.showToast({
          message:
            "Failed to connect to " +
            this.displayLabelForHost(host) +
            ": " +
            (error instanceof Error ? error.message : String(error)),
          type: "error",
        });
      });
    this.sendWorkdirState();
    this.pushPanes();
  }

/**
   * 主机显示名：连接条目的名称；已删除的条目在 id 后标「连接已删除」，让绑在
   * 它上面的分屏与侧栏分组看得出这台主机不能用了（spec 场景 31）。
   */
  /**
   * Save an SSH connection entry (create and edit share this command).
   * Validation is authoritative here (validateSshConnectionInput). Creating a
   * new entry selects it right away; editing only changes the parameters for
   * the next connection — bound sessions and recents are untouched.
   */
  async handleSaveSshConnection(
    this: DesktopHost,
    input: SshConnectionInput,
    requestId: string,
  ): Promise<void> {
    const reply = (ok: boolean, id?: string, error?: string): void => {
      this.postMessage({
        command: "desktopSshConnectionResult",
        requestId,
        id,
        ok,
        error,
      });
    };
    const existing = this.configStore.getSshConnections();
    const result = validateSshConnectionInput(input, existing);
    if (!result.ok) {
      reply(false, input.id, result.error);
      return;
    }
    const draft = result.value;
    // An id that is no longer in the library is treated as a new entry: never
    // resurrect a deleted connection.
    const editedId =
      draft.id && existing.some((connection) => connection.id === draft.id)
        ? draft.id
        : undefined;
    const entry: SshConnection = {
      id: editedId ?? newSshConnectionId(),
      name: draft.name,
      host: draft.host,
      ...(draft.port === undefined ? {} : { port: draft.port }),
      ...(draft.identityFile === undefined
        ? {}
        : { identityFile: draft.identityFile }),
    };
    this.configStore.setSshConnections(
      editedId
        ? existing.map((connection) =>
            connection.id === editedId ? entry : connection,
          )
        : [...existing, entry],
    );
    // setSshConnections logs a write failure instead of throwing — read back
    // to confirm the entry really landed on disk.
    const saved = this.configStore.getSshConnections();
    const persisted = saved.some(
      (connection) =>
        connection.id === entry.id &&
        connection.name === entry.name &&
        connection.host === entry.host &&
        connection.port === entry.port &&
        connection.identityFile === entry.identityFile,
    );
    if (!persisted) {
      reply(false, input.id, "Failed to save: the connection library could not be written to disk");
      return;
    }
    installSshConnections(saved);
    reply(true, entry.id);
    this.showToast({
      message:
        (editedId ? "Host saved: " : "Host added: ") + entry.name,
      type: "success",
    });
    if (!editedId) {
      await this.handleSelectHost(entry.id);
      return;
    }
    // Editing does not reconnect: new port/key take effect on the next
    // connection. Push the updated label/list to the UI.
    this.repushHostState();
    this.pushPanes();
  }

  /**
   * Delete a connection entry. Sessions bound to it, the session index and
   * that host's recent directories are left alone — the host may be added
   * back later.
   */
  async handleDeleteSshConnection(
    this: DesktopHost,
    id: string,
    requestId: string,
  ): Promise<void> {
    const reply = (ok: boolean, error?: string): void => {
      this.postMessage({
        command: "desktopSshConnectionResult",
        requestId,
        id,
        ok,
        error,
      });
    };
    const existing = this.configStore.getSshConnections();
    const target = existing.find((connection) => connection.id === id);
    const next = existing.filter((connection) => connection.id !== id);
    if (next.length === existing.length) {
      reply(false, "Connection not found");
      return;
    }
    this.configStore.setSshConnections(next);
    installSshConnections(next);
    const saved = this.configStore.getSshConnections();
    if (saved.some((connection) => connection.id === id)) {
      reply(false, "Failed to delete: the connection library could not be written to disk");
      return;
    }
    reply(true);
    // Release the live client/tunnel of the deleted host if one is running.
    const entry = this.remoteHosts.get(id);
    if (entry) {
      this.remoteHosts.delete(id);
      entry.client?.dispose();
      entry.close?.();
      this.dropHostAgents(id);
    }
    this.repushHostState();
    // Pane and sidebar labels are computed on push via displayLabelForHost:
    // repushing makes bound panes show "(connection deleted)" immediately.
    this.pushPanes();
    this.refreshSessionTree();
    if (target) {
      this.showToast({
        message: "Host deleted: " + target.name,
        type: "success",
      });
    }
  }

  displayLabelForHost(this: DesktopHost, host: string): string {
    return hostDisplayLabel(host);
  }

async handleSelectWorkdir(this: DesktopHost): Promise<void> {
    if (!this.mainWindow) return;
    const result = await dialog.showOpenDialog(this.mainWindow, {
      title: "选择工作目录",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return;
    // The OS dialog only picks local directories — the picker's host is
    // pinned to 本地 after a browse.
    this.hostState.set(this.focusedPaneId, LOCAL_HOST);
    await this.activateWorkdir({ host: LOCAL_HOST, dir: result.filePaths[0] });
  }

async handleSelectRecentWorkdir(
    this: DesktopHost,
    dir: string,
    host?: string,
  ): Promise<void> {
    const h = host ?? this.hostState.get(this.focusedPaneId) ?? LOCAL_HOST;
    let exists: boolean;
    try {
      exists = await this.pathExistsOn(h, dir);
    } catch (error) {
      if (error instanceof RemoteHostUnreachableError) {
        // Host unreachable: keep the recent entry, the directory may be fine.
        this.showToast({ message: error.message, type: "error" });
        return;
      }
      throw error;
    }
    if (!exists) {
      await this.forgetRecentDir(h, dir);
      this.showToast({
        message: `目录不存在：${dir}，已从最近列表移除`,
        type: "error",
      });
      return;
    }
    await this.activateWorkdir({ host: h, dir });
  }

/**
   * Remote workdir picked from the remote directory browser or typed as an
   * absolute path: validate it on the host, then activate it there. The local
   * OS directory dialog cannot reach a remote filesystem, so remote hosts use
   * this path instead of handleSelectWorkdir.
   */
  async handleSelectRemotePath(this: DesktopHost, host: string, path: string): Promise<void> {
    if (host === LOCAL_HOST || !path) return;
    if (!isWslHost(host) && !isSshConnectionId(host)) {
      this.showToast({ message: "Unknown host: " + host, type: "error" });
      return;
    }
    let exists: boolean;
    try {
      exists = await this.pathExistsOn(host, path);
    } catch (error) {
      if (!(error instanceof RemoteHostUnreachableError)) throw error;
      this.showToast({
        message:
          "Cannot connect to " +
          this.displayLabelForHost(host) +
          ", directory not verified",
        type: "error",
      });
      return;
    }
    if (!exists) {
      this.showToast({
        message: "Remote directory not found: " + path,
        type: "error",
      });
      return;
    }
    this.hostState.set(this.focusedPaneId, host);
    await this.activateWorkdir({ host, dir: path });
  }

/**
   * List the subdirectories of a remote path for the directory browser. The
   * reply (desktopRemoteDirList) carries the same requestId; errors go back in
   * the reply so the panel can show a retryable message instead of crashing.
   */
  async handleListRemoteDir(this: DesktopHost, host: string, path: string, requestId: string): Promise<void> {
    if (host === LOCAL_HOST || !path || !requestId) return;
    try {
      await this.ensureClientFor(host);
      const result = (await this.utilityClientFor(host).request(
        "listDirectories",
        { dir: path },
      )) as { resolvedPath: string; dirs: string[] };
      this.postMessage({
        command: "desktopRemoteDirList",
        host,
        requestId,
        ...result,
      });
    } catch (error) {
      this.postMessage({
        command: "desktopRemoteDirList",
        host,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

// ------------------------------------------------------------------

  async pushInitialState(this: DesktopHost): Promise<void> {
    // Prime the user-preference cache before the first config push: settings-page
    // values for language / contextLength / auto-memory come from the session
    // process's ~/.lewis/settings.json, not from the local config store.
    await this.readUserPreferences(this.currentHost);
    const configurationData = this.cachedConfigurationData();
    await this.pushPaneSessionState(this.focusedPaneId);
    this.pushAppLevelState(configurationData);
  }

/**
   * 窗口级（应用级）状态的启动下发——**不打 paneId**，与用户操作时的广播同一条
   * 通道：桌面端的 root 实例渲染窗口壳/侧边栏/设置页，而 root 在分屏 rows 可见时
   * 不消费带 paneId 的 setInitialState（forThisPane），所以这些值放进 pane 快照
   * 就永远送不到真正使用它们的实例（症状=重启后「接收 Beta 版更新」开关回落到
   * 默认关闭、主题选中项回落到跟随系统，spec desktop-distribution「接收 Beta 版更新」
   * 场景 3 /「主题设置」场景 1）。因此 theme/通知设置/全局配置一律
   * 走窗口级：desktopThemeChange / desktopThemeSource /
   * desktopNotificationSettings / configurationResponse。
   */
  pushAppLevelState(
    this: DesktopHost,
    configurationData: DesktopConfigData = this.cachedConfigurationData(),
  ): void {
    this.postMessage({
      command: "desktopThemeChange",
      effective: this.getCurrentEffectiveTheme(),
    });
    this.postMessage({
      command: "desktopThemeSource",
      source: this.configStore.getThemeSource(),
    });
    this.postMessage({
      command: "desktopNotificationSettings",
      levels: this.configStore.getNotificationLevels(),
      sound: this.configStore.getNotificationSound(),
      drawAttention: this.configStore.getNotificationDrawAttention(),
    });
    this.broadcastKeepAwakeSettings();
    this.postMessage({
      command: "configurationResponse",
      configurationData,
    });
  }

/**
   * Push one pane's cached state to the webview (tagged with paneId). Unlike
   * pushInitialState this does NOT re-query auth/config — used on session,
   * workdir and pane switches where only the view changes.
   *
   * Only pane-scoped data belongs here. Window-level state (theme / update
   * channel / global configuration) is pushed untagged via pushAppLevelState,
   * because the instances that render the shell, sidebar and settings page are
   * not the ones that consume this pane-tagged snapshot.
   */
  async pushPaneSessionState(this: DesktopHost, paneId: string): Promise<void> {
    const agent = this.agentForPane(paneId);
    // Workflow runs refresh in the background — a live remote session's RPC
    // round trip (SSH hop) must not delay the session switch. The cache shows
    // immediately; refreshWorkflowRuns supersedes it when the response lands.
    if (agent) {
      void this.refreshWorkflowRuns(paneId);
    }
    // 现取首屏那一页（spec ui/message-rendering-system.md「首屏一页，上翻按需
    // 取更早」）——回包直接进快照，宿主不留引用。更早的历史由用户上翻时按游标
    // 再来要（`loadEarlierMessages`）。
    //
    // 恢复还在路上（pending）时不拉：这一刻界面被遮罩盖着、绑定的是旧 agent，
    // 多一次 RPC 只会拖慢遮罩出现，而且这次快照的列表随后会被恢复落地那次整份
    // 替换 —— 所以让界面先留着现状（keepMessages）。
    //
    // 拉取失败同样让界面维持现状、**不推空列表**（那会被读成"这条会话没了"），
    // 恢复态也不清：下一次推送再试。
    const pending = this.pendingRestores.get(paneId);
    const pullTarget = pending ? undefined : agent;
    // 首屏只取一页（spec「首屏一页，上翻按需取更早」）：更早的内容由页面滚到顶时
    // 用 `loadEarlierMessages` 一页页往前面接。
    const pulled = pullTarget ? await this.pullMessages(pullTarget) : undefined;
    const page = pulled?.page;
    let messages = pullTarget ? page?.messages : pending ? undefined : [];
    let hasEarlier = page?.hasMore === true;
    // 转录超过上限时更早那段读不出来：界面据此在历史顶端说明一句（见
    // `MessageWindowResult.truncated`）。
    let truncated = page?.truncated === true;
    // The pane binding may have changed while the pull was in flight (a restore
    // completed / a new session selected). Re-read everything at send time so
    // the pushed message is self-consistent; the pending entry is also resolved
    // here so a stale overlay can never clobber a completed restore.
    const current = this.agentForPane(paneId);
    // 会话在 daemon 里已经不存在（另一个客户端把这条删了，或其它客户端
    // destroy 了它）：pool 里那个 agent 是僵尸，这条会话的条目与分屏绑定都得
    // 作废——否则每次点它都只是「读消息失败 → keepMessages」，界面看不出任何
    // 反应，条目还永远留在侧边栏。清理后由下面的新会话推送收尾。
    if (
      pullTarget &&
      pullTarget === current &&
      pulled?.error !== undefined &&
      !this.configRecreateInFlight &&
      this.isUnrecoverableSessionError(
        pulled.error instanceof Error
          ? pulled.error.message
          : String(pulled.error),
      )
    ) {
      await this.forgetVanishedSession(pullTarget);
      return;
    }
    // The pull came from an agent this pane no longer shows: sending that list
    // would paint the incoming conversation with the outgoing one's history.
    // Leave the list out (keepMessages) instead — the rebind that won the race
    // pushes the right one.
    if (pullTarget && current !== pullTarget) {
      messages = undefined;
      hasEarlier = false;
      truncated = false;
    }
    const keepMessages = messages === undefined;
    const pendingConfirmations = Array.from(this.pendingConfirmations.entries())
      .filter(([, p]) => p.agent === current)
      .map(([confirmationId, p]) => ({
        confirmationId,
        toolName: p.toolName,
        confirmationType: p.confirmationType,
        toolInput: p.toolInput,
        planContent: p.planContent,
        suggestedPrefix: p.suggestedPrefix,
        permissionMode: p.permissionMode,
        outsideSafeZoneDirectory: p.outsideSafeZoneDirectory,
        oldContent: p.oldContent,
      }));

    this.postMessage({
      command: "setInitialState",
      paneId,
      // keepMessages: the list is left out of the payload and the renderer keeps
      // what it already has — only for the two cases above (a restore in
      // flight, or a failed pull). Every other caller sends the real list.
      messages: messages ?? [],
      hasEarlier,
      truncated,
      ...(keepMessages ? { keepMessages: true } : {}),
      tasks: current?.tasks ?? [],
      backgroundTasks: current?.backgroundTasks ?? [],
      workflowRuns: this.workflowRuns.get(paneId) ?? [],
      inputContent: this.inputDrafts.get(this.draftKeyForPane(paneId)) ?? "",
      isStreaming: current?.isStreaming ?? false,
      isCompacting: current?.isCompacting ?? false,
      // While a restore is pending the pane already shows the target session,
      // so the session override comes from the pending target, not the
      // still-bound old agent (which only feeds the overlay's underlying view).
      isRestoring: !!pending,
      session: pending
        ? {
            id: pending.sessionId,
            sessionType: "main",
            workdir: pending.workdir,
            lastActiveAt: new Date(),
            latestTotalTokens: 0,
            // The restored transcript isn't loaded yet — backfill the header title
            // from the session index like the post-restore push does.
            firstMessage:
              this.configStore
                .getSessionIndex()
                .find((e) => e.sessionId === pending.sessionId)?.title ||
              undefined,
            // 恢复落地前就要把「目录缺失」带给渲染端：点进一条目录没了的
            // 会话时，扫光遮罩下面/落地之后都该是恢复提示，而不是一个能打字的
            // 输入框（spec「会话目录缺失后的恢复」场景 3）。
            ...(this.folderMissingFor(
              this.hostState.get(paneId) ?? LOCAL_HOST,
              pending.workdir,
            ) === true
              ? { folderMissing: true }
              : {}),
          }
        : current?.sessionId
          ? {
              id: current.sessionId,
              sessionType: "main",
              workdir: this.sessionRootOf(current),
              lastActiveAt: new Date(),
              latestTotalTokens: current.latestTotalTokens,
              // Backfill the header title from the session index: after compaction
              // the pushed messages start at the compact boundary, so the webview
              // can no longer derive the first user message itself.
              firstMessage:
                this.configStore
                  .getSessionIndex()
                  .find((e) => e.sessionId === current.sessionId)?.title ||
                undefined,
              ...(this.folderMissingFor(
                this.hostForAgent(current),
                this.sessionRootOf(current),
              ) === true
                ? { folderMissing: true }
                : {}),
            }
          : undefined,
      pendingConfirmations,
      permissionMode: current?.getPermissionMode(),
      queuedMessages: current?.queuedMessages ?? [],
      workdir: current?.currentWorkdir,
    });

    // 恢复已经收口（这一次推送里 isRestoring 为假）——启动进度文案到此为止。显式
    // 清一次，覆盖「最后一步没报成 / 工具依赖失败但加载态还在」的窗口：界面上的
    // 那行文字不能跟着停在 100% 之前的某一步。
    if (!pending) this.setPaneStage(paneId, null);
  }

/**
   * Handle one `lewis://` URL. Called from all three platform receive paths
   * (macOS `open-url`, Windows/Linux cold-start argv, `second-instance`), so it
   * must tolerate being invoked before the window exists.
   *
   * An identical URL arriving twice in quick succession is one intent, not two:
   * a double click on the link would otherwise raise two clone flows (and, once
   * the first clone lands, a "目录已存在" on top of it).
   */
  handleDeepLink(this: DesktopHost, rawUrl: string): Promise<void> {
    const now = Date.now();
    if (
      this.lastDeepLink &&
      this.lastDeepLink.url === rawUrl &&
      now - this.lastDeepLink.at < DEEP_LINK_DEDUPE_MS
    ) {
      return Promise.resolve();
    }
    this.lastDeepLink = { url: rawUrl, at: now };

    this.deepLinkChain = this.deepLinkChain.then(() =>
      this.processDeepLink(rawUrl).catch((error) => {
        // The individual rejection paths already reported themselves; this is
        // the last-resort net so a broken link can never poison the chain and
        // swallow every later one.
        console.error("[DesktopHost] Deep link failed:", error);
        this.showToast({
          message: `打开链接失败：${formatGitError(error)}`,
          type: "error",
        });
      }),
    );
    return this.deepLinkChain;
  }

async processDeepLink(this: DesktopHost, rawUrl: string): Promise<void> {
    let link: CloneDeepLink;
    try {
      link = parseCloneDeepLink(rawUrl);
    } catch (error) {
      this.showToast({
        message: `无法打开链接：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
      return;
    }

    const host = LOCAL_HOST;
    await this.ensureClientFor(host);

    if (!(await this.confirmDeepLinkClone(link))) return;

    const target = await this.pickCloneTarget(link.repo);
    if (!target) return;

    await this.cloneAndStartSession(link, target);
  }

/**
   * The dialog is the only human checkpoint in this flow. Any web page can
   * build such a link (and on Windows any app can register the scheme), so what
   * is about to happen must be legible before it happens: which repository,
   * which branch, and the prompt — in full — that is about to be sent.
   */
  async confirmDeepLinkClone(this: DesktopHost, link: CloneDeepLink): Promise<boolean> {
    const win = this.mainWindow;
    if (!win) return false;
    const result = await dialog.showMessageBox(win, {
      type: "question",
      buttons: ["继续", "取消"],
      defaultId: 0,
      cancelId: 1,
      title: "从链接克隆仓库",
      message: "是否克隆以下仓库并开始开发？",
      detail: [
        `仓库：${link.repo}`,
        `分支：${link.ref ?? "（默认分支）"}`,
        "",
        "将自动发送的提示词：",
        link.prompt ?? "（无）",
      ].join("\n"),
    });
    return result.response === 0;
  }

/**
   * Ask for the *parent* directory and derive the destination from the
   * repository name, so a link can never name an absolute path. An existing
   * destination is never overwritten; the picker simply reopens.
   */
  async pickCloneTarget(this: DesktopHost, repo: string): Promise<string | undefined> {
    const win = this.mainWindow;
    if (!win) return undefined;
    const dirName = repoDirectoryName(repo);
    if (!dirName) {
      this.showToast({
        message: `无法从仓库地址推导目录名：${repo}`,
        type: "error",
      });
      return undefined;
    }
    for (;;) {
      const picked = await dialog.showOpenDialog(win, {
        title: "选择仓库克隆位置",
        buttonLabel: "克隆到此处",
        properties: ["openDirectory", "createDirectory"],
      });
      if (picked.canceled || picked.filePaths.length === 0) return undefined;
      const target = path.join(picked.filePaths[0], dirName);
      if (!fs.existsSync(target)) return target;
      const retry = await dialog.showMessageBox(win, {
        type: "warning",
        buttons: ["重新选择", "取消"],
        defaultId: 0,
        cancelId: 1,
        message: `目录已存在：${target}`,
        detail: "已存在的目录不会被覆盖，请另选一个位置。",
      });
      if (retry.response !== 0) return undefined;
    }
  }

/**
   * Clone into `target`, then hand the user to a fresh session there.
   * S1 uses the user's normal git credential setup (no custom helper).
   */
  async cloneAndStartSession(
    this: DesktopHost,
    link: CloneDeepLink,
    target: string,
  ): Promise<void> {
    this.showToast({
      message: `正在克隆 ${path.basename(target)}…`,
      type: "info",
    });
    try {
      await execFileAsyncHidden(
        "git",
        [
          "clone",
          ...(link.ref ? ["--branch", link.ref] : []),
          "--",
          link.repo,
          target,
        ],
        {
          cwd: path.dirname(target),
          // Belt to the helper's braces: a missing credential must fail the
          // operation, never park it on an interactive prompt nobody can answer.
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          timeout: DEEP_LINK_CLONE_TIMEOUT_MS,
        },
      );
    } catch (error) {
      // A half-cloned directory must not survive (spec 场景 10). The target was
      // verified absent before the clone started, so removing it can only
      // delete what this clone created.
      try {
        fs.rmSync(target, { recursive: true, force: true });
      } catch (cleanupError) {
        console.warn("[DesktopHost] Failed to clean up", target, cleanupError);
      }
      this.showToast({
        message: `克隆失败：${formatGitError(error)}`,
        type: "error",
      });
      return;
    }

    await this.activateWorkdir({ host: LOCAL_HOST, dir: target });
    if (link.prompt) {
      await this.handleSendMessage(link.prompt);
    }
  }
}
