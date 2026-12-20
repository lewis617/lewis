/**
 * DesktopHost — Electron main-process session/host coordinator.
 *
 * The former 12k-line monolith is split by domain under host/domains (mixed
 * into DesktopHost.prototype below) and host/dispatch (webview message
 * routing). This file owns only shared fields, accessors, the constructor and
 * the mixin wiring.
 */
import { app, nativeTheme, powerMonitor, powerSaveBlocker } from "electron";
import type { BrowserWindow } from "electron";
import type { Task, BackgroundTaskSummary, SerializableWorkflowRun, QueuedMessage, PermissionMode, UserPreferenceSettingsView, ContextUsage } from "@lewis617/lewis/host";
import { ConfigStore } from "./configStore";
import { NotificationService } from "./notificationService";
import { DevServerManager } from "./devServers/manager";
import { LOCAL_HOST } from "./sshHosts";
import type { WslDistro } from "./wslHosts";
import { hostLog } from "./hostLog";
import { ScheduledTaskScheduler } from "./scheduledTasks/scheduler";
import { TerminalManager } from "./terminal";
import { HtmlPreviewServer } from "./htmlPreviewServer";
import { KeepAwakeService } from "./keepAwake";
import { MessageStats } from "./memorySampler";
import { PanelKind } from "./menu";
import { PendingConfirmation, WorktreeInfo, Pane, PaneThrottle } from "./host/shared";
import { StdioAgent } from "./daemon/stdioAgent";
import { NotificationRouter } from "./daemon/notificationRouter";
import { DaemonTransport } from "./daemon/transport";
import { StateDomain } from "./host/domains/state";
import { PanesDomain } from "./host/domains/panes";
import { MessagesDomain } from "./host/domains/messages";
import { AgentsDomain } from "./host/domains/agents";
import { PermissionsDomain } from "./host/domains/permissions";
import { SessionsDomain } from "./host/domains/sessions";
import { ScheduledDomain } from "./host/domains/scheduled";
import { ConfigDomain } from "./host/domains/config";
import { FilesDomain } from "./host/domains/files";
import { DevserversDomain } from "./host/domains/devServers";
import { ConnectionsDomain } from "./host/domains/connections";
import { WebviewDispatchDomain } from "./host/dispatch/webview";

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- mixin pattern: methods are copied onto prototype below
export class DesktopHost {
mainWindow: BrowserWindow | null = null;

/**
   * Serializes `lewis://` deep links. Each one runs a user-gated flow (confirm →
   * pick a directory → clone), so two links arriving at once — a double click,
   * or the cold-start queue draining — must queue up rather than stack two
   * dialogs on top of each other.
   */
  deepLinkChain: Promise<void> = Promise.resolve();

/** Last deep link accepted, for the double-click guard (see DEEP_LINK_DEDUPE_MS). */
  lastDeepLink: { url: string; at: number } | undefined;

/**
   * Memoised `getWorkspaceDiff` replies, keyed by host + workdir + commit +
   * scope (see WORKSPACE_DIFF_MEMO_TTL_MS). The value is the in-flight promise,
   * so a rail card and a diff panel asking in the same frame share one RPC.
   */
  readonly workspaceDiffMemo = new Map<
    string,
    { at: number; reply: Promise<unknown> }
  >();

// stdio infrastructure
  client: DaemonTransport | null = null;

router: NotificationRouter | null = null;

initPromise: Promise<void> | null = null;

/** Serializes user-requested local daemon restarts (command palette action). */
restartDaemonPromise: Promise<void> | null = null;

/**
   * Per-remote-host daemon clients (SSH hosts and WSL distros), keyed by host
   * id. The local host keeps using client / router above.
   */
  remoteHosts = new Map<
    string,
    {
      client: DaemonTransport | null;
      router: NotificationRouter | null;
      /** Tears down tunnel / local endpoint proxy for this host. */
      close: (() => void) | null;
      initPromise: Promise<void>;
    }
  >();

/** Probed WSL distros on this machine (empty off Windows or without WSL). */
  wslDistros: WslDistro[] = [];

/**
   * 上一条已弹过的宿主提示文案（`hostNotice`：配置解析失败等进程级提示）。
   * 窗口级 toast 只留一条，文案相同就不再弹。
   */
  lastHostNoticeToast: string | null = null;

/** Set by dispose: no reconnect sequence may be started or continued. */
  disposed = false;
  lastResumeAt = 0;

readonly onSystemResume = () => {
    this.lastResumeAt = Date.now();
    // 睡眠会打断保活的连续性：按当前电源与设置重判（spec desktop-keep-awake
    // 故事 3 场景 5）。
    this.keepAwake.noteSystemResumed();
  };

readonly onSystemSuspend = () => {
    // 这一次保活期间系统睡过了——结束后不弹「刚才为你保持了」（故事 4 场景 2）。
    this.keepAwake.noteSystemSuspended();
  };

readonly onPowerSourceChange = () => {
    this.keepAwake.refresh();
  };

// background.
  agents = new Map<string, StdioAgent>();

/** Side table: agent → host (local or an ssh config host name). */
  agentHosts = new Map<StdioAgent, string>();

/**
   * 侧栏「有后台任务在跑」蓝点（spec desktop-sessions.md 场景 26）的账本：这些
   * agent 名下此刻还有 running 的后台任务（后台化的 shell / 子代理 / 工作流）。
   * 只有 `onBackgroundTasksChange` 维护它——它推的正是「这个会话当前的任务清单」，
   * 而且与 agent 同生命周期（任务活不过它所属的进程）。
   *
   * 与 SDK `Agent.hasRunningBackgroundWork` 的差别：那边还把「活跃子代理实例」
   * 算进来，这里只有进了后台任务清单的那些。侧栏要回答的是「前台空下来了、还有
   * 活在跑」，清单口径足够，也省掉每会话一次 RPC。
   */
  backgroundWorkAgents = new Set<StdioAgent>();

/**
   * Agents that have delivered at least one message event (user / assistant /
   * compact summary block / background-task notification).
   *
   * This is the whole of what this host remembers about a conversation's
   * content (spec ui/message-rendering-system.md「宿主不保留消息内容，用的时候
   * 现取」): the list itself is pulled per use and dropped. The mark answers the
   * one question that cannot be answered by a pull — "is this agent a brand-new
   * session's scaffolding (never had a message) or a real conversation whose
   * list happens to hold nothing right now?" — see `hasMessageContent`.
   */
  everReceivedMessage = new WeakSet<StdioAgent>();

/**
   * Per-pane message volume as reported by the renderer (`desktopReportMessageStats`),
   * sampled alongside the renderer memory reading (memorySampler.ts). The host has
   * no array of its own to count any more, and the renderer's heap is what the
   * reading is about — so the number comes from the process that holds it.
   */
  reportedMessageStats = new Map<string, MessageStats>();

// 同一次推送（spec desktop/desktop-session-rail.md「上下文卡」）。
  contextUsageByAgent = new WeakMap<StdioAgent, ContextUsage>();

/**
   * Tail of the agent-recreation promise chain (see updateAgentConfig). Config
   * and plugin applies destroy + recreate every live session on the CLI, and
   * the bridge removes a session while it is being recreated — an overlapping
   * run on the same session would hit "Session not found" and leave the entry
   * permanently missing. Chaining makes recreates strictly serial.
   */
  configRecreateTail: Promise<unknown> = Promise.resolve();

/**
   * How many agent recreations are in flight (see updateAgentConfig). The
   * bridge removes a session's registry entry while it rebuilds it, so a read
   * aimed at that session during the rebuild answers "Session not found" — the
   * same string a session deleted by another client answers. While this is
   * non-zero, such an error must NOT be read as "the session is gone"
   * (that would drop a live entry from the sidebar mid-reload).
   */
  configRecreateInFlight = 0;

/** Pending host selected in each pane's new-session workdir picker. */
  hostState = new Map<string, string>();

/**
   * Recent workdirs last pushed per host. Re-pushing the picker (the WSL probe
   * landing) must not re-read them from the host — that round trip runs
   * `ensureClientFor`, which would dial a host that is down/reconnecting.
   */
  pushedRecentWorkdirs = new Map<string, string[]>();

// the 新对话 action. Always at least one pane.
  panes: Pane[] = [{ paneId: "pane-1", agent: null }];

focusedPaneId = "pane-1";

paneCounter = 1;

// deduct the preview from the chat area in min-pane-width checks.
  previewWidthPx = 0;

/** Top row's height as a fraction of the pane area; undefined while there is a single row. */
  topRowHeight?: number;

inputDrafts = new Map<string, string>();

// keyed by `session:<sessionId>` or `new:<paneId>`
  agentWorktreeInfo = new Map<StdioAgent, WorktreeInfo>();

workdir: string | undefined;

/**
   * 插件视图的锚点工程（spec ecosystem/plugin A-018）：最近一次 listPlugins 时
   * 的当前工程。`scope` 呈现与写操作（安装 / 更换作用域 / 卸载）都必须用同一个
   * 锚点——写操作读「此刻的当前工程」会在用户切走对话后写进别的工程。
   */
  pluginAnchorWorkdir: string | undefined;

// StdioAgent cache); only fields the agent does not cache live here.
  workflowRuns = new Map<string, SerializableWorkflowRun[]>();

// keyed by paneId
  sessionTree: Array<{
    host: string;
    hostLabel: string;
    workdir: string;
    sessions: Array<{
      sessionId: string;
      title: string;
      lastActiveAt: number;
      hasWorktree: boolean;
      running: boolean;
      /** 前台回合结束、后台任务还在跑（侧栏蓝点）。只按需带 true，见 tree 构建处。 */
      runningBackgroundWork?: boolean;
      waitingConfirmation: boolean;
      newCompleted: boolean;
      /** 探测结果（只有本地会话才下结论）：目录已不存在，行上标「目录缺失」。 */
      folderMissing?: boolean;
    }>;
  }> = [];

/** 正在导出的会话 id（`/export`）：同一会话再点一次直接拒，避免两个 `tar` 并发写同一个路径。 */
  exportingSessionIds = new Set<string>();

pendingConfirmations = new Map<string, PendingConfirmation>();

/** Agents whose waiting-for-confirmation toast has been shown this wait cycle
   *  (spec「后台会话确认提醒」scenario 4): cleared once the agent has no pending
   *  confirmations left, so a later request starts a fresh cycle. */
  confirmationToastAgents = new WeakSet<StdioAgent>();

/**
   * 保活（spec docs/specs/desktop/desktop-keep-awake.md）：会话在工作时用
   * `powerSaveBlocker.start("prevent-app-suspension")` 阻止系统**空闲休眠**——
   * 不阻止显示器关闭、也不阻止合盖。三层开关与三道安全阀都在 KeepAwakeService
   * 里，这里只负责把「哪个 agent 正在工作」喂进去，并把结束统计转成提示条。
   */
  readonly keepAwake: KeepAwakeService;

/** agent → 保活来源 key。sessionId 会随新会话变化（首条消息前后不同），用对象身份稳定指代。 */
  readonly keepAwakeKeys = new WeakMap<StdioAgent, string>();

keepAwakeKeySeq = 0;

/** 反查：保活来源 key → agent，提示条据此挂回会话（故事 4 场景 1）。 */
  readonly keepAwakeAgentByKey = new Map<string, StdioAgent>();

/**
   * 系统通知（spec desktop-notifications.md 故事 1 / 2）：上面那条 toast、确认
   * 框、侧边栏状态点与「已完成未读」绿点都要窗口在眼前才看得见，用户切走后
   * 同时失效 —— 窗口不可见 / 失焦 / 最小化时，确认请求与回合结束各再走一条
   * OS 通知。应用内通道的规则一个字不变，这是它们盖不到的那段的补充通道。
   * 窗口还没建 / 已销毁按「没人在看」处理，判在 service 里。
   */
  readonly notifications = new NotificationService({
    getWindow: () =>
      this.mainWindow && !this.mainWindow.isDestroyed()
        ? this.mainWindow
        : null,
    isSessionLive: (session) => this.isSessionLive(session),
    // 等级与提示音每次发通知时现读本地偏好（故事 3 场景 6「即时生效」）：设置页
    // 改完不用再通知 service 一声，下一条通知自然按新值走。
    getLevel: (channel) => this.configStore.getNotificationLevels()[channel],
    // 设置里是「系统提示音 / 无」两档，service 只认布尔：映射在这一层做。
    getSound: () => this.configStore.getNotificationSound() === "system",
    // 「通知时提醒我」：关着就不闪 / 弹（故事 3 场景 6、故事 4 场景 2）。
    getDrawAttention: () => this.configStore.getNotificationDrawAttention(),
    // 故事 4：任务栏闪烁 / Dock 弹跳 / 角标。service 对每个调用都单独 try/catch
    // （场景 6「静默降级」），这里不包；窗口已销毁 / 没有 dock 按没事处理。
    attention: {
      flashFrame: (on) => {
        const win = this.mainWindow;
        if (win && !win.isDestroyed()) win.flashFrame(on);
      },
      bounce: () => {
        this.dockBounceId = app.dock?.bounce("informational");
      },
      cancelBounce: () => {
        if (this.dockBounceId === undefined) return;
        app.dock?.cancelBounce(this.dockBounceId);
        this.dockBounceId = undefined;
      },
      setBadgeCount: (count) => {
        app.setBadgeCount(count);
      },
    },
  });

/**
   * macOS Dock 弹跳的请求 id：`app.dock.bounce()` 返回它，`cancelBounce(id)` 才
   * 停得掉那一次弹跳。service 只看见 `bounce()` / `cancelBounce()` 两个无参
   * 函数，id 是这边的实现细节；Linux / Windows 上 `app.dock` 不存在，恒为
   * undefined。informational 弹跳一秒自停，所以 service 每个事件都调 `bounce()`，
   * 这里直接覆盖上一个 id：旧请求在应用激活时自然结束，不用逐个撤。
   */
  dockBounceId: number | undefined;

/** Agents whose current turn the user aborted (stop button / denied a
   *  confirmation). Consumed by onLoadingChange(false): an aborted turn never
   *  lights the sidebar「已完成未读」green dot. */
  userAbortedAgents = new WeakSet<StdioAgent>();

/** Agents that streamed at least once (loading:true observed). Only their
   *  loading:false can be a real turn finishing — restore re-attach replays
   *  the settled loading state as a snapshot (agentBridge.restoreSession
   *  re-attach branch), and for an idle session that snapshot is loading:false
   *  without a preceding loading:true. Treating the snapshot as a completion
   *  lights the sidebar green dot for every historical session the user clicks.
   *  Consumed (deleted) by each loading:false; a fresh loading:true re-adds for
   *  the next turn. */
  streamedAgents = new WeakSet<StdioAgent>();

/**
   * Agents whose **current** turn ended in an error: `noticeAdded` with
   *  `level: "error"` **and** `scope: "turn"`. An error notice without that
   *  scope is non-blocking (a hook or a compaction failed; the turn ran on)
   *  and must not turn 已完成 into 任务出错 (spec desktop-notifications.md 故事 2
   *  场景 3). Same lifecycle as the two sets above: set from onNoticeAdded,
   *  cleared when a new turn starts (an earlier turn's error is stale),
   *  consumed (deleted) by onLoadingChange(false). A user abort (AbortError)
   *  also ends the turn and its notice carries `scope: "turn"` too, so this
   *  set alone cannot tell the two apart — `userAbortedAgents` is read
   *  alongside it and wins (an aborted turn is never reported as 任务出错).
   */
  erroredTurnAgents = new WeakSet<StdioAgent>();

/**
   * Agents whose last real turn finished while no pane displayed the session —
   * drives the sidebar「已完成未读」green dot (DesktopSessionEntry.newCompleted,
   * Figma 13656:5470) — 2026-09-10 拍板后这是「已完成」的唯一提醒通道（不再弹
   * toast）。Set in onLoadingChange(false) on exactly the background-completion
   * boundary: a real finished turn (loading: true observed), not an abort or a
   * restore-replayed idle snapshot. Cleared
   * once the session is opened/focused in a pane (bindAgentToPane — the single
   * path that brings a session into view) or starts a new turn, so a session
   * the user already viewed never re-lights just because they switched away.
   * Weak keys: entries die with the agent.
   */
  newCompletedAgents = new WeakSet<StdioAgent>();

/**
   * Optimistic session restores in flight (spec「历史会话即时进入与恢复加载动画」):
   * keyed by paneId, holding the target session + a monotonic token. While an
   * entry exists the pane's webview already shows the target session (header +
   * sidebar highlight) behind the sweep loading overlay; the old agent stays
   * bound underneath until the restore finishes. A newer selection/activation/
   * close bumps the token, which the in-flight restore detects and aborts.
   */
  pendingRestores = new Map<
    string,
    { sessionId: string; workdir: string; token: number }
  >();

/**
   * 用户在**还没有会话**的分屏里选过的权限档位（paneId → mode）。
   *
   * `setPermissionMode` 那条命令只能打在活的 agent 上，没有 agent 时以前是静默
   * 丢弃：新对话里先切「跳过权限确认」、再发第一条消息，会话却是按配置默认档建
   * 起来的（用户上报的现象）。这里按分屏记着，会话绑上来时补上
   * （`applyPendingPermissionMode`）。
   */
  pendingPermissionModes = new Map<string, PermissionMode>();

restoreToken = 0;

/**
   * 每个分屏那一行进度文案（spec ui/stdio-transport.md「首次启动的进度文案」）。
   * paneId → 文案。
   *
   * 为什么要存一份而不是只转发：阶段是**主机级**的（同一台主机的连接、运行时、
   * CLI 只做一次），而文案是**分屏级**的。归属靠这张表 + `hostState` 反查「此刻
   * 绑在这台主机上的分屏」。
   *
   * 文案有两个落点（同一份值）：恢复中分屏由扫光动画下方那行用，新会话分屏由
   * 「分支加载中…」那一行用。所以**生灭也跟着两个落点**：恢复走
   * `pushPaneSessionState` 的收口（`isRestoring` 为假时清），新会话走
   * `handleListGitBranches` 回包与 `ensureClientFor` 的连接收口。
   */
  paneStages = new Map<string, string>();

  // Per-pane streaming throttle state, created lazily (see throttleFor).
  paneThrottles = new Map<string, PaneThrottle>();

/**
   * Once-per-launch fresh-launch auto new-session (spec desktop-sessions.md
   * 「会话管理」scenario 2): the very first time the UI reports ready this app
   * run, when the launch is still pristine (no workdir chosen, no pane binds an
   * agent) the host behaves exactly as if the user clicked 新对话 once. With
   * recents that spawns a conversation in the most recent directory instead of
   * the look-alike blank welcome; without recents it stays on the blank
   * choose-a-directory state. Set unconditionally on the first webviewReady so
   * later ones (webview reload, a new pane mounting, settings round-trips
   * remounting ChatApp) never spawn a second automatic agent.
   */
  autoNewSessionOnLaunchDone = false;

/**
   * 用户偏好（语言 / 上下文长度 / 自动记忆）per host：真源是会话所在进程的用户级
   * `~/.lewis/settings.json`，经 `getUserSettings` RPC 读取。缓存只为 `getStatus`
   * 这类同步回包路径服务（设置页展示值走 `getConfiguration` 的实时读取）。
   */
  userPreferencesByHost = new Map<string, UserPreferenceSettingsView>();

/** 待清理 worktree 的重试周期（spec desktop-sessions.md「删除 worktree 会话失败后的
   *  自动回收」场景 5/6）：启动后跑一次，之后每 30 分钟。Static so tests can shrink it. */
  static worktreeRecoveryIntervalMs = 30 * 60 * 1000;

/** 同一条记录两次重试之间的最短间隔（场景 6）。 */
  static worktreeRecoveryBackoffMs = 24 * 60 * 60 * 1000;

worktreeRecoveryTimer: NodeJS.Timeout | null = null;

/** Latest panel toggle state reported by each pane's webview (drives the 面板 menu). */
  panePanelState = new Map<string, PanelKind[]>();

/** Fired when the focused pane's panel state (or the focus itself) changes — rebuilds the app menu. */
  onPanelStateChanged: ((checked: PanelKind[]) => void) | null = null;

/** PTY terminals keyed by webview termId (one per pane). */
  terminalManager = new TerminalManager({
    onData: (termId, data) =>
      this.postMessage({ command: "desktopTerminalData", termId, data }),
    onExit: (termId, info) =>
      this.postMessage({ command: "desktopTerminalExit", termId, ...info }),
  });

/**
   * 开发服务器（spec desktop/desktop-dev-servers.md）：进程托管在本机、按会话工作
   * 根归属。状态与日志都**广播**给所有 pane（不带 paneId）—— 每个 webview 按
   * `entry.workdir` 自己过滤，宿主不需要维护 pane→工作根的反查表。
   */
  devServers = new DevServerManager({
    onServersChange: (servers) => this.pushDevServers(servers),
    onLogAppend: (serverId, lines) =>
      this.postMessage({ command: "devServerLogAppend", serverId, lines }),
  });

/** 工作根 → 被跳过的坏配置条目数（随快照下发，卡片底部灰字）。 */
  devServerUnavailable = new Map<string, number>();

/** 工作根 → 停止轮询配置文件（场景 24 热更新：改完 launch.json 自动生效）。 */
  devServerWatchers = new Map<string, () => void>();

/** Loopback static server re-hosting local .html files for the preview pane
   *  (spec: desktop-preview.md「本地 HTML 文件预览」); dies with its last tab. */
  htmlPreviewServer = new HtmlPreviewServer();

/**
   * Posted to the renderer whenever the effective appearance flips so it can
   * swap the `data-theme` attribute and the inlined `--lewis-*` variable set
   * without a reload (FR-018). The appearance is either the OS appearance
   * ("system") or the user's fixed preference from the settings page
   * (浅色/深色) — both resolve through nativeTheme.themeSource.
   */
  readonly onNativeThemeUpdated = () => {
    this.postMessage({
      command: "desktopThemeChange",
      effective: this.getCurrentEffectiveTheme(),
    });
  };

/**
   * 定时任务（spec automation/scheduled-tasks.md）：调度器自己持有任务表、计时器
   * 与「同一时刻只跑一个」的锁，宿主只给它两条腿 —— 起会话、把变化推给界面。
   *
   * 为什么不复用会话里的 /loop：那个排在 CLI 会话里，会话一关就没了；定时任务
   * 要跨会话、跨工作位置活着。反过来，这也正是规格说的「应用没在运行的那段时间
   * 不会触发」—— 计时器在桌面主进程里，进程没了就没有 tick。
   */
  scheduledTasks: ScheduledTaskScheduler | null = null;

/**
   * 定时任务起的会话 → 那次运行记录。那个会话要权限 / 要答问时靠它把「等你处理」
   * 写回任务列表（规格故事「到点执行」场景 11）：会话没被打开时确认框不弹，
   * 列表是唯一说得清「它卡住了」的地方。
   */
  readonly scheduledRunBySession = new Map<string, string>();

/**
   * Menu enablement hook — index.ts assigns this to reflect pane/streaming
   * state in the application menu (新对话 / 关闭分屏).
   */
  onMenuStateChange?: (state: {
    canNewSession: boolean;
    canClosePane: boolean;
  }) => void;

/**
   * Cycle the active session through the flattened sidebar tree order (FR-038)
   * — the keyboard/menu counterpart of clicking a session entry, so it
   * delegates to handleSelectSession for identical semantics (FR-020 click
   * behavior; background sessions keep streaming, FR-031). Next/previous wrap
   * around at the edges; when the current session is not in the tree (a fresh
   * unregistered session), next lands on the first entry and previous on the
   * last. Empty tree or cycling onto the current session is a no-op (the
   * handleSelectSession early-return).
   *
   * The order is frozen in a snapshot at cycle start and dropped as soon as
   * anything outside the cycle changes the current session (click, new
   * session, delete…), falling back to a fresh derivation. The tree itself is
   * creation-ordered and stable, so the snapshot only guards against sessions
   * being created or deleted mid-cycle.
   */
  sessionCycleSnapshot: Array<{
    workdir: string;
    sessionId: string;
  }> | null = null;

sessionCycleIndex = -1;

/** Image extensions the file panel can inline. */
  readonly FILE_PANEL_IMAGE_EXTS = new Set([
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "svg",
    "bmp",
    "ico",
  ]);

/** Mime per extension for the inline data URL. */
  readonly IMAGE_MIME_BY_EXT: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    bmp: "image/bmp",
    ico: "image/x-icon",
  };

/** Focused pane's agent — the default target for unscoped webview commands. */
  get activeAgent(): StdioAgent | null {
    return (
      this.panes.find((p) => p.paneId === this.focusedPaneId)?.agent ?? null
    );
  }

/**
   * Host in effect for the whole host selector: the focused pane's agent host
   * (a live session pins the picker to its host), else the focused pane's
   * pending picker host. Defaults to 本地.
   */
  get currentHost(): string {
    if (this.activeAgent) return this.hostForAgent(this.activeAgent);
    return this.hostState.get(this.focusedPaneId) ?? LOCAL_HOST;
  }

// Message content is deliberately absent: see `everReceivedMessage`.
  get tasks(): Task[] {
    return this.activeAgent?.tasks ?? [];
  }

get backgroundTasks(): BackgroundTaskSummary[] {
    return this.activeAgent?.backgroundTasks ?? [];
  }

get messageQueue(): QueuedMessage[] {
    return this.activeAgent?.queuedMessages ?? [];
  }

get sessionId(): string | undefined {
    return this.activeAgent?.sessionId;
  }

get isStreaming(): boolean {
    return this.activeAgent?.isStreaming ?? false;
  }

get isCommandRunning(): boolean {
    return this.activeAgent?.isCommandRunning ?? false;
  }

constructor(readonly configStore: ConfigStore) {
    // Apply the persisted appearance preference (system/light/dark) before
    // anything reads nativeTheme, so the first frame and initial snapshots
    // already match the user's choice (no flash, FR-019).
    nativeTheme.themeSource = configStore.getThemeSource();
    nativeTheme.on("updated", this.onNativeThemeUpdated);
    // A drop caused by a system sleep is not a failure: the sequence reads the
    // resume mark to hold the first dial until the network is back (spec
    // scenarios 5/6).
    powerMonitor.on("resume", this.onSystemResume);
    powerMonitor.on("suspend", this.onSystemSuspend);
    // 插拔电要立刻重判保活（spec desktop-keep-awake 故事 3 场景 3/4）。
    powerMonitor.on("on-battery", this.onPowerSourceChange);
    powerMonitor.on("on-ac", this.onPowerSourceChange);
    this.keepAwake = new KeepAwakeService({
      // 开关每次现读：设置页改完不需要重启服务，下一次判定就是新值。
      getSettings: () => this.configStore.getKeepAwakeSettings(),
      startBlocker: () => powerSaveBlocker.start("prevent-app-suspension"),
      stopBlocker: (id) => powerSaveBlocker.stop(id),
      isOnBatteryPower: () => powerMonitor.isOnBatteryPower(),
      getSystemIdleMs: () => powerMonitor.getSystemIdleTime() * 1000,
      log: (event, detail) => {
        hostLog.info("[desktop] keep-awake", event, detail);
      },
      onStayedAwake: (notice) => this.showStayedAwakeNotice(notice),
    });
    // Populate the SSH host library from configStore (importing ~/.ssh/config
    // aliases once) before any picker state is pushed.
    this.loadSshConnections();
  }
}

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- mixin pattern: merges domain method types onto DesktopHost
export interface DesktopHost
  extends StateDomain, PanesDomain, MessagesDomain, AgentsDomain, PermissionsDomain, SessionsDomain, ScheduledDomain, ConfigDomain, FilesDomain, DevserversDomain, ConnectionsDomain,
    WebviewDispatchDomain {}

function applyMixins(target: { prototype: object }, sources: Array<{ prototype: object }>): void {
  for (const source of sources) {
    for (const name of Object.getOwnPropertyNames(source.prototype)) {
      if (name === "constructor") continue;
      const descriptor = Object.getOwnPropertyDescriptor(source.prototype, name);
      if (descriptor) Object.defineProperty(target.prototype, name, descriptor);
    }
  }
}

applyMixins(DesktopHost, [
  StateDomain, PanesDomain, MessagesDomain, AgentsDomain, PermissionsDomain, SessionsDomain, ScheduledDomain, ConfigDomain, FilesDomain, DevserversDomain, ConnectionsDomain,
  WebviewDispatchDomain,
]);
