/**
 * DesktopHost domain module: panes.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import type { DesktopHost } from "../../desktopHost";
import type { Task, BackgroundTaskSummary, StartupStage } from "@lewis617/lewis/host";
import { SessionIndexEntry } from "../../configStore";
import { LOCAL_HOST } from "../../sshHosts";
import { PanelKind } from "../../menu";
import { Pane, PaneThrottle, MIN_PANE_WIDTH_PX, MIN_PANE_ROW_HEIGHT_PX, SIDEBAR_WIDTH_PX, WIDTH_EPSILON } from "../shared";
import { startupStageText } from "../startupStage";
import { StdioAgent } from "../../daemon/stdioAgent";

export class PanesDomain {
/** 对话 → 新对话 (CmdOrCtrl+N): new session in the focused pane, same as the sidebar button. */
  async newSessionInFocusedPane(this: DesktopHost): Promise<void> {
    await this.handleNewSession(this.focusedPaneId);
  }

/** 对话 → 并排新对话 (CmdOrCtrl+Shift+N): new session in a fresh pane. */
  async newSessionInNewPane(this: DesktopHost): Promise<void> {
    await this.handleNewSessionInNewPane();
  }

/**
   * 对话 → 关闭分屏 (CmdOrCtrl+W): close the focused pane. With multiple panes
   * this matches the pane close button; on the sole pane it resets that pane
   * to a fresh session. The detached agent is never destroyed — the session
   * keeps running in the background and stays in the sidebar.
   */
  async closeFocusedPane(this: DesktopHost): Promise<void> {
    // 「还能不能关」看的是**看得见**的分屏：被收起的分屏不能再被关掉，否则
    // 分屏区会空出来（spec desktop-split-pane.md「窗口变窄时分屏让位」场景 5）。
    if (this.visiblePanes().length > 1) {
      this.handleClosePane(this.focusedPaneId);
      return;
    }
    const pane = this.panes[0];
    // Closing a sole empty session is a no-op — it already is the fresh
    // session that closing would reset to (and 新对话 / Cmd+N always spawn
    // instead, so the button is never a dead click).
    if (pane?.agent && this.hasMessageContent(pane.agent)) {
      await this.handleNewSession(pane.paneId);
    }
  }

/** Toggle a panel on the focused pane — menu items and shortcuts share this path. */
  toggleFocusedPanePanel(this: DesktopHost, kind: PanelKind): void {
    this.postMessage({
      command: "desktopTogglePanel",
      paneId: this.focusedPaneId,
      kind,
    });
  }

/**
   * Open the permission-mode dropdown in the focused pane. Triggered by the
   * 对话 → 权限模式… menu item and the Cmd/Ctrl+Shift+M shortcut; the webview
   * renders the existing dropdown via its triggerShortcut bridge.
   */
  openPermissionModeMenu(this: DesktopHost): void {
    this.postMessage({
      command: "triggerShortcut",
      paneId: this.focusedPaneId,
      name: "open-permission-mode",
    });
  }

emitPanelState(this: DesktopHost): void {
    this.onPanelStateChanged?.(
      this.panePanelState.get(this.focusedPaneId) ?? [],
    );
  }

/** 此刻真正占着布局的分屏（被收起的不算）。 */
  visiblePanes(this: DesktopHost): Pane[] {
    return this.panes.filter((p) => p.parked !== true);
  }

/**
   * 一行能并排放几个分屏：聊天区宽度（窗口内容宽 − 侧边栏 − 预览面板）按最小宽度
   * 360px 取整，至少 1 个（最后一个分屏不能被收成 0 个）。
   *
   * 与 canAddPane 同一个口径；侧边栏收起时这里仍按 240px 扣，偏保守（既有行为）。
   */
  paneColumnCapacity(this: DesktopHost): number {
    if (!this.mainWindow) return Number.POSITIVE_INFINITY;
    const [windowWidth] = this.mainWindow.getContentSize();
    if (!windowWidth) return Number.POSITIVE_INFINITY;
    const chatArea = windowWidth - SIDEBAR_WIDTH_PX - this.previewWidthPx;
    return Math.max(
      1,
      Math.floor((chatArea + WIDTH_EPSILON) / MIN_PANE_WIDTH_PX),
    );
  }

/**
   * 按当前窗口尺寸重排可见分屏：放不下的从所在行右端收起，放得下的放回来。
   * 返回这次被放回来的分屏 —— 它们的 ChatApp 在收起期间已卸载，要重新推一次
   * 会话快照（转录 / 草稿 / 排队消息）才能显示。
   *
   * `park: false` 只放回、不收起：插入与移动是用户的显式动作，不做宽度拒绝
   * （行内容量不足时横向滚动，见 insertNewPane / handleMovePane），只有窗口或
   * 内容区尺寸变化才允许把放不下的分屏收起来。
   */
  applyPaneFits(this: DesktopHost, park: boolean): {
    changed: boolean;
    restored: string[];
  } {
    const columns = this.paneColumnCapacity();
    const rows = this.canSplitRows() ? 2 : 1;
    const used = [0, 0];
    const restored: string[] = [];
    let changed = false;
    for (const pane of this.panes) {
      const row = pane.row ?? 0;
      const fits = row < rows && used[row] < columns;
      if (fits) used[row] += 1;
      const shouldPark = !fits;
      const wasParked = pane.parked === true;
      if (wasParked === shouldPark) continue;
      // 只放回，不收起的调用方：跳过「该收起」的分屏。
      if (shouldPark && !park) continue;
      pane.parked = shouldPark ? true : undefined;
      changed = true;
      if (wasParked) restored.push(pane.paneId);
    }
    return { changed, restored };
  }

/** 尺寸变化后把布局对齐到新尺寸，并把被收起的会话重新推给渲染端。 */
  reflowPanes(this: DesktopHost): void {
    const { changed, restored } = this.applyPaneFits(true);
    if (!changed) return;
    // 焦点不能停在被收起的分屏上（场景 3）。
    this.keepFocusOnVisiblePane();
    this.pushPanes();
    this.emitPanelState();
    this.reseedPanes(restored);
  }

/**
   * 关闭 / 挪动分屏后把腾出来的位置还给被收起的分屏（只放回、不收起）。
   */
  restoreParkedPanes(this: DesktopHost): void {
    const { changed, restored } = this.applyPaneFits(false);
    if (!changed) return;
    this.reseedPanes(restored);
  }

/**
   * 焦点所在分屏被收起时，把焦点交给仍可见的分屏：优先它左边那个，没有就取
   * 第一个可见分屏。
   */
  keepFocusOnVisiblePane(this: DesktopHost): void {
    if (this.visiblePanes().some((p) => p.paneId === this.focusedPaneId))
      return;
    const index = this.panes.findIndex((p) => p.paneId === this.focusedPaneId);
    const left = this.panes
      .slice(0, Math.max(0, index))
      .filter((p) => p.parked !== true);
    const next = left[left.length - 1] ?? this.visiblePanes()[0];
    if (!next) return;
    this.focusedPaneId = next.paneId;
    const dir = next.agent?.currentWorkdir;
    if (dir) this.workdir = dir;
    this.sendWorkdirState();
  }

/**
   * 被收起过又重新显示的分屏：ChatApp 是重挂载的，宿主不下发就一直是空会话
   * （spec desktop-split-pane.md 场景 2）。用法量指示同样按缓存补一次。
   */
  reseedPanes(this: DesktopHost, paneIds: string[]): void {
    for (const paneId of paneIds) {
      const agent = this.agentForPane(paneId);
      const usage = agent ? this.contextUsageByAgent.get(agent) : undefined;
      void this.pushPaneSessionState(paneId).then(() => {
        if (usage === undefined) return;
        this.postMessage({ command: "contextUsage", paneId, ...usage });
      });
    }
  }

/**
   * 一条会话只在一个分屏显示：被收起的分屏不算「看得见」，它上面的绑定在这里
   * 解掉，好让会话落到用户真正看得见的分屏里（场景 7）。不动焦点、不销毁
   * agent —— 会话继续在后台跑。
   */
  releaseParkedBinding(this: DesktopHost, sessionId: string): void {
    for (const pane of this.panes) {
      if (pane.parked !== true || pane.agent?.sessionId !== sessionId) continue;
      this.terminalManager.killForPane(pane.paneId);
      this.clearThrottleState(pane.paneId);
      this.workflowRuns.delete(pane.paneId);
      this.reportedMessageStats.delete(pane.paneId);
      pane.agent = null;
    }
  }

/** Push the pane layout (rows, order, session bindings, widths, focus) to the webview. */
  pushPanes(this: DesktopHost): void {
    // 被收起的分屏不占可见布局，所以宽度要按**各自可见行**重新归一化——行里剩下
    // 的分屏才会铺满整行；被收起那些的原比例留在宿主的 `width` 里，放回时原样
    // 还原（spec desktop-split-pane.md「窗口变窄时分屏让位」场景 1/2）。
    const visibleWidthSums = [0, 0];
    for (const pane of this.panes) {
      if (pane.parked === true) continue;
      visibleWidthSums[pane.row ?? 0] += pane.width ?? 0;
    }
    this.postMessage({
      command: "desktopPanes",
      panes: this.panes.map((p) => {
        const host = p.agent
          ? this.hostForAgent(p.agent)
          : (this.hostState.get(p.paneId) ?? LOCAL_HOST);
        const rowWidthSum = visibleWidthSums[p.row ?? 0];
        // 收起的分屏原样带上它收起前的比例（渲染端不渲染它，但契约说的是
        // 「收起前的比例」，除以可见行和会把它算成 1）。
        const width =
          p.parked !== true && p.width != null && rowWidthSum > WIDTH_EPSILON
            ? p.width / rowWidthSum
            : p.width;
        return {
          paneId: p.paneId,
          sessionId: p.agent?.sessionId,
          host,
          // Display form of the same host (WSL distros read as「Ubuntu (WSL)」,
          // a deleted connection is marked as such). Shipped alongside the raw
          // id so the renderer never has to parse one.
          hostLabel: this.displayLabelForHost(host),
          width,
          row: p.row ?? 0,
          // 让位收起（不是用户关闭）：渲染端不渲染它，宿主变宽时自动放回。
          parked: p.parked === true ? true : undefined,
          // 「这条会话有没有产生过消息」的唯一权威口径：渲染端据此区分「新会话」与
          // 「被 /rewind 打回第一条（或 /clear）后列表为空的老会话」——后者不能再走
          // 新会话规则（建 worktree、另开会话），见 `hasMessageContent`。
          hasContent: p.agent ? this.hasMessageContent(p.agent) : false,
          // 文件面板目录树的根、差异面板与 `@` 搜索的锚点：会话的工作根 ——
          // 起点是会话目录，agent 用 EnterWorktree/ExitWorktree 切工作树时随之
          // 切换，但 bash `cd` 不改变它（见 rules/workdir.md）。
          sessionCwd: p.agent ? this.sessionRootOf(p.agent) : undefined,
          workspaceRoot: p.agent ? this.workspaceRootOf(p.agent) : undefined,
          // 起点本身是工作树时（勾 worktree 新建 / 恢复的会话，CLI 起手就在工作树
          // 里）它 fork 出来的主仓：环境卡靠它认「起点目录」，否则会把工作树自己
          // 当成起点、工作树行整行不出现（spec desktop-session-rail.md 场景 39）。
          repoRoot: p.agent?.sessionRepoRoot,
        };
      }),
      // 行高只在可见布局真的有第二行时下发：整行被收起时界面只剩一行，
      // 行高比例留在宿主里等它放回来。
      rowHeights:
        this.topRowHeight != null &&
        this.visiblePanes().some((p) => p.row === 1)
          ? [this.topRowHeight, 1 - this.topRowHeight]
          : undefined,
      focusedPaneId: this.focusedPaneId,
    });
    this.emitMenuState();
  }

/** Menu enablement — index.ts reflects this in the application menu. */
  emitMenuState(this: DesktopHost): void {
    this.onMenuStateChange?.({
      // 新对话 is always available (like the sidebar button) — a streaming
      // session keeps generating in the background while the pane switches.
      canNewSession: true,
      // Multiple panes: close removes one. Sole pane: close resets it, which
      // is only meaningful while it still shows a session.
      canClosePane:
        this.visiblePanes().length > 1 || this.visiblePanes()[0]?.agent != null,
    });
  }

/** Focus a pane: it becomes the target for sidebar clicks and 新对话. */
  handleFocusPane(this: DesktopHost, paneId: string): void {
    // 被让位收起的分屏看不见，也不能成为焦点（专题：桌面端分屏「窗口变窄时
    // 分屏让位」场景 3）。
    if (!this.visiblePanes().some((p) => p.paneId === paneId)) return;
    if (this.focusedPaneId === paneId) return;
    this.focusedPaneId = paneId;
    const dir = this.activeAgent?.currentWorkdir;
    if (dir) this.workdir = dir;
    // Always push: switching panes may also switch the pane's host, and the
    // workdir picker must reflect the newly focused pane's recents.
    this.sendWorkdirState();
    this.pushPanes();
    this.emitPanelState();
    const host = this.hostForPane(paneId);
    this.ensureClientFor(host).catch((error) => {
      this.showToast({
        message: `连接主机 ${host} 失败：${error instanceof Error ? error.message : String(error)}`,
        type: "error",
      });
    });
  }

/**
   * Insert a fresh (unbound) pane into the layout and focus it. Shared by
   * the session-open path (handleOpenPane) and new-session-in-pane.
   * `opts.insertionIndex` inserts at a position within the target row;
   * `opts.row` picks the row (default: the focused pane's row); `opts.newRow`
   * ('above'|'below') splits the single row into two and puts the new pane
   * alone in the fresh row. Without an explicit target the pane spills into
   * the other row (or a fresh second row) when the focused row is full, and
   * the insertion is refused only when nothing fits. Existing panes in the
   * target row shrink proportionally so the layout keeps the user's manual
   * ratios. Returns the new paneId, or null when refused (a lightweight
   * system message has already been shown).
   */
  insertNewPane(
    this: DesktopHost,
    opts: {
      insertionIndex?: number;
      row?: 0 | 1;
      newRow?: "above" | "below";
    } = {},
  ): string | null {
    const { insertionIndex, row: optRow, newRow } = opts;
    // 只有可见布局里的第二行才算「已有两行」：整行被收起（高度不够）时再往里
    // 加分屏等于加到一个看不见的行里。
    const hasSecondRow = this.visiblePanes().some((p) => p.row === 1);
    const paneId = `pane-${++this.paneCounter}`;

    if (newRow && !hasSecondRow) {
      // Split the single row into two; the new pane is alone in its fresh row.
      if (!this.canSplitRows()) {
        this.showToast({
          message: "窗口高度不足，无法拆分为两行",
          type: "info",
        });
        return null;
      }
      if (newRow === "above")
        this.panes.forEach((p) => {
          p.row = 1;
        });
      this.panes.push({ paneId, agent: null, row: newRow === "above" ? 0 : 1 });
    } else {
      // A drag drop names its target row and skips the width gate; a click
      // overflows into the other row, a fresh second row, or a refusal.
      const named = optRow !== undefined;
      let targetRow =
        optRow ??
        (newRow === "above"
          ? 0
          : newRow === "below"
            ? 1
            : this.rowOfPane(this.focusedPaneId));
      if (!named && !this.canAddPane(targetRow)) {
        const otherRow = targetRow === 0 ? 1 : 0;
        if (hasSecondRow && this.canAddPane(otherRow)) {
          targetRow = otherRow;
        } else if (!hasSecondRow && this.canSplitRows()) {
          targetRow = 1;
        } else {
          this.showToast({
            message: hasSecondRow
              ? "窗口宽度不足，无法添加更多分屏"
              : "空间不足，无法添加更多分屏",
            type: "info",
          });
          return null;
        }
      }
      const rowPanes = this.panes.filter((p) => (p.row ?? 0) === targetRow);
      // 只有看得见的分屏让出宽度：被收起的保留原比例，放回来时还是它自己那份。
      const shown = rowPanes.filter((p) => p.parked !== true);
      const count = shown.length;
      const widths = shown.map((p) => p.width ?? 1 / count);
      shown.forEach((p, i) => {
        p.width = widths[i] * (count / (count + 1));
      });
      const at =
        insertionIndex === undefined
          ? rowPanes.length
          : this.rowInsertIndex(rowPanes, shown, insertionIndex);
      rowPanes.splice(at, 0, {
        paneId,
        agent: null,
        width: 1 / (count + 1),
        row: targetRow,
      });
      const others = this.panes.filter((p) => (p.row ?? 0) !== targetRow);
      this.panes =
        targetRow === 0 ? [...rowPanes, ...others] : [...others, ...rowPanes];
    }
    this.focusedPaneId = paneId;
    this.normalizePaneRows();
    this.pushPanes();
    this.emitPanelState();
    return paneId;
  }

/**
   * Min-width gate for adding a pane to a row: every pane in that row (current
   * + new) must fit at MIN_PANE_WIDTH_PX within the chat area (window minus
   * sidebar and the preview pane). The webview applies the same rule on its
   * measured row, so this is the authoritative backstop.
   */
  canAddPane(this: DesktopHost, row: 0 | 1): boolean {
    if (!this.mainWindow) return true;
    const [windowWidth] = this.mainWindow.getContentSize();
    if (!windowWidth) return true;
    const chatArea = windowWidth - SIDEBAR_WIDTH_PX - this.previewWidthPx;
    // 只数看得见的分屏：被收起的那些不占位置（有分屏被收起时这一行必然已经
    // 满了，所以准入判断的语义一个字没变，spec 场景 6）。
    const rowCount = this.panes.filter(
      (p) => (p.row ?? 0) === row && p.parked !== true,
    ).length;
    return chatArea / (rowCount + 1) >= MIN_PANE_WIDTH_PX - WIDTH_EPSILON;
  }

/** Min-height gate for splitting into two rows (each at least MIN_PANE_ROW_HEIGHT_PX). */
  canSplitRows(this: DesktopHost): boolean {
    if (!this.mainWindow) return true;
    const [, windowHeight] = this.mainWindow.getContentSize();
    if (!windowHeight) return true;
    return windowHeight / 2 >= MIN_PANE_ROW_HEIGHT_PX;
  }

/**
   * 把「该行第 n 个**可见**分屏的位置」翻成整份行列表里的下标 —— 渲染端的插入
   * 指示与拖拽下标数的都是看得见的分屏，被收起的不该参与（它们原地不动）。
   */
  rowInsertIndex(
    this: DesktopHost,
    rowPanes: Pane[],
    shown: Pane[],
    visibleIndex: number,
  ): number {
    const anchor = shown[Math.max(0, Math.min(shown.length, visibleIndex))];
    if (!anchor) return rowPanes.length;
    return rowPanes.indexOf(anchor);
  }

/** The row a pane sits in; unknown panes report the top row. */
  rowOfPane(this: DesktopHost, paneId: string): 0 | 1 {
    return this.panes.find((p) => p.paneId === paneId)?.row ?? 0;
  }

/**
   * Keep the layout invariant: panes sequenced row-major (row 0 first), a row
   * 1 without any row-0 pane is promoted to row 0, and the top-row height
   * fraction exists exactly while two rows do.
   */
  normalizePaneRows(this: DesktopHost): void {
    let row0 = this.panes.filter((p) => (p.row ?? 0) === 0);
    const row1 = this.panes.filter((p) => p.row === 1);
    if (row0.length === 0 && row1.length > 0) {
      row1.forEach((p) => {
        p.row = 0;
      });
      row0 = row1;
    }
    this.panes = row1.length > 0 && row1 !== row0 ? [...row0, ...row1] : row0;
    if (this.panes.some((p) => p.row === 1)) {
      if (this.topRowHeight == null) this.topRowHeight = 0.5;
    } else {
      this.topRowHeight = undefined;
    }
  }

/** Redistribute a row's widths so they sum to 1 (after a pane leaves it). */
  renormalizeRowWidths(this: DesktopHost, row: 0 | 1): void {
    // 只重排看得见的分屏：被收起的保留原比例，放回来时才知道自己原本多宽。
    const rowPanes = this.panes.filter(
      (p) => (p.row ?? 0) === row && p.parked !== true,
    );
    if (rowPanes.length === 0 || rowPanes.every((p) => p.width === undefined))
      return;
    const sum = rowPanes.reduce<number>(
      (total, p) => total + (p.width ?? 0),
      0,
    );
    if (sum > WIDTH_EPSILON)
      rowPanes.forEach((p) => {
        p.width = (p.width ?? 0) / sum;
      });
  }

/**
   * Move a pane (drag the pane header). `toRow`+`toIndex` inserts it at a
   * position within the target row (cross-row moves shrink the target row and
   * re-expand the source row proportionally); `newRow` ('above'|'below')
   * splits the single row into two with the pane alone in the fresh row.
   */
  handleMovePane(
    this: DesktopHost,
    paneId: string,
    opts: { toRow?: unknown; toIndex?: unknown; newRow?: unknown },
  ): void {
    const from = this.panes.findIndex((p) => p.paneId === paneId);
    if (from === -1) return;
    const fromRow = this.panes[from].row ?? 0;
    const newRow =
      opts.newRow === "above" || opts.newRow === "below"
        ? opts.newRow
        : undefined;
    const toRow = opts.toRow === 0 || opts.toRow === 1 ? opts.toRow : undefined;
    const toIndex =
      typeof opts.toIndex === "number" && Number.isFinite(opts.toIndex)
        ? Math.trunc(opts.toIndex)
        : undefined;
    // 行是否存在看**看得见**的分屏：整行被收起（高度不够）时，往里移等于把分屏
    // 移到一个看不见的行里。
    const visible = this.visiblePanes();
    const hasSecondRow = visible.some((p) => p.row === 1);

    // Split into two rows: the moved pane becomes the sole member of its row.
    const wantsSplit =
      (newRow != null && !hasSecondRow) ||
      (toRow != null &&
        toRow !== fromRow &&
        !visible.some((p) => (p.row ?? 0) === toRow));
    if (wantsSplit) {
      if (this.panes.length <= 1) return;
      if (!this.canSplitRows()) {
        this.showToast({
          message: "窗口高度不足，无法拆分为两行",
          type: "info",
        });
        return;
      }
      const targetRow = newRow != null ? (newRow === "above" ? 0 : 1) : toRow!;
      const [moved] = this.panes.splice(from, 1);
      moved.row = targetRow;
      moved.width = undefined;
      this.panes.forEach((p) => {
        p.row = targetRow === 0 ? 1 : 0;
      });
      this.renormalizeRowWidths(targetRow === 0 ? 1 : 0);
      this.panes.push(moved);
      this.normalizePaneRows();
      this.pushPanes();
      return;
    }
    if (toIndex === undefined) return;

    const targetRow = toRow ?? fromRow;
    const [moved] = this.panes.splice(from, 1);
    if (targetRow === fromRow) {
      const rowPanes = this.panes.filter((p) => (p.row ?? 0) === fromRow);
      const shown = rowPanes.filter((p) => p.parked !== true);
      const at = this.rowInsertIndex(rowPanes, shown, toIndex);
      rowPanes.splice(at, 0, moved);
      const others = this.panes.filter((p) => (p.row ?? 0) !== fromRow);
      this.panes =
        fromRow === 0 ? [...rowPanes, ...others] : [...others, ...rowPanes];
    } else {
      this.renormalizeRowWidths(fromRow);
      const rowPanes = this.panes.filter((p) => (p.row ?? 0) === targetRow);
      // 只有看得见的分屏让出宽度（被收起的保留原比例）。
      const shown = rowPanes.filter((p) => p.parked !== true);
      const count = shown.length;
      shown.forEach((p) => {
        p.width = (p.width ?? 1 / count) * (count / (count + 1));
      });
      moved.row = targetRow;
      moved.width = 1 / (count + 1);
      const at = this.rowInsertIndex(rowPanes, shown, toIndex);
      rowPanes.splice(at, 0, moved);
      const others = this.panes.filter((p) => (p.row ?? 0) !== targetRow);
      this.panes =
        targetRow === 0 ? [...rowPanes, ...others] : [...others, ...rowPanes];
    }
    this.restoreParkedPanes();
    this.pushPanes();
  }

/** Apply separator-drag widths for one row (ratios in that row's order, normalized here). */
  handleResizePanes(this: DesktopHost, widths: unknown, row: unknown): void {
    const r = row === 1 ? 1 : 0;
    // 渲染端拖的是看得见的分屏之间的分隔条，宽度列表也只含它们。
    const rowPanes = this.panes.filter(
      (p) => (p.row ?? 0) === r && p.parked !== true,
    );
    if (!Array.isArray(widths) || widths.length !== rowPanes.length) return;
    if (
      widths.some((w) => typeof w !== "number" || !Number.isFinite(w) || w <= 0)
    )
      return;
    const sum = widths.reduce((total: number, w: number) => total + w, 0);
    if (sum <= WIDTH_EPSILON) return;
    rowPanes.forEach((p, i) => {
      p.width = widths[i] / sum;
    });
    this.pushPanes();
  }

/** Apply row-separator drag heights ([top, bottom] px or ratios, normalized here). */
  handleResizePaneRows(this: DesktopHost, heights: unknown): void {
    if (!Array.isArray(heights) || heights.length !== 2) return;
    if (
      heights.some(
        (h) => typeof h !== "number" || !Number.isFinite(h) || h <= 0,
      )
    )
      return;
    if (!this.visiblePanes().some((p) => p.row === 1)) return;
    const sum = heights[0] + heights[1];
    this.topRowHeight = heights[0] / sum;
    this.pushPanes();
  }

/**
   * Close a pane. The bound agent is never destroyed — the session keeps
   * running in the background and stays in the sidebar. The last remaining
   * pane cannot be closed.
   */
  handleClosePane(this: DesktopHost, paneId: string): void {
    if (this.panes.length <= 1) return;
    const idx = this.panes.findIndex((p) => p.paneId === paneId);
    if (idx === -1) return;
    this.terminalManager.killForPane(paneId);
    this.clearThrottleState(paneId);
    const closedAgent = this.panes[idx].agent;
    const closedRow = this.panes[idx].row ?? 0;
    this.panes.splice(idx, 1);
    // Only the pane-scoped new-session draft dies with the pane — session
    // drafts belong to the conversation, which keeps running in the background.
    this.inputDrafts.delete(`new:${paneId}`);
    this.workflowRuns.delete(paneId);
    this.hostState.delete(paneId);
    this.reportedMessageStats.delete(paneId);
    // An in-flight restore for the closed pane is dead — its token check
    // discards the half-spawned agent.
    this.pendingRestores.delete(paneId);
    // A blank agent has no session to keep running in the background — destroy
    // it instead of leaving it orphaned in the pool. A real conversation keeps
    // running in its CLI process; nothing to release here.
    if (closedAgent && this.isBlankAgent(closedAgent)) {
      void this.discardAgent(closedAgent);
    }
    // The closed pane's width returns to its row-mates proportionally; an
    // untouched equal-split row (no explicit widths) stays equal-split.
    this.renormalizeRowWidths(closedRow);
    this.normalizePaneRows();
    this.panePanelState.delete(paneId);
    if (this.focusedPaneId === paneId) {
      // 邻居必须是**看得见**的分屏：右边那个（原位置之后）优先，没有就取左边
      // 最近的一个。被收起的分屏不能接手焦点（spec 场景 3）。
      const after = this.panes.slice(idx).find((p) => p.parked !== true);
      const before = this.panes
        .slice(0, idx)
        .reverse()
        .find((p) => p.parked !== true);
      const neighbor = after ?? before ?? this.panes[0];
      if (neighbor) {
        this.focusedPaneId = neighbor.paneId;
        const dir = neighbor.agent?.currentWorkdir;
        if (dir) this.workdir = dir;
        this.sendWorkdirState();
        this.postMessage({ command: "focusInput", paneId: neighbor.paneId });
        this.emitPanelState();
      }
    }
    // 腾出来的位置先还给被收起的分屏，再整份推布局。
    this.restoreParkedPanes();
    this.keepFocusOnVisiblePane();
    this.pushPanes();
  }

/**
   * Bind an existing session to a pane: reuse a live agent from the pool when
   * possible, otherwise start an optimistic restore (the pane switches to the
   * target behind the sweep overlay while the agent spawns + replays).
   */
  async bindSessionToPane(
    this: DesktopHost,
    paneId: string,
    workdir: string,
    sessionId: string,
  ): Promise<void> {
    const entry = this.configStore
      .getSessionIndex()
      .find((e) => e.sessionId === sessionId);
    const host = entry?.host ?? LOCAL_HOST;
    const agent = this.agents.get(this.agentKey(host, sessionId));
    if (agent) {
      this.hostState.set(paneId, host);
      await this.activateAgentInPane(paneId, agent);
      return;
    }
    // Worktree sessions are grouped under the repo root in the sidebar, but
    // their session files live at the worktree path — resolve the real
    // directory the same way handleSelectSession does, otherwise restore
    // looks in the wrong project store and the pane stays a new session.
    const targetDir = entry?.worktree ? entry.cwd : workdir;
    this.startPaneRestore(paneId, { sessionId, workdir: targetDir, host });
    void this.runPaneRestore(paneId, {
      sessionId,
      workdir: targetDir,
      host,
      entry,
    });
  }

/**
   * Mark a pane as "restoring a session": the webview immediately switches to
   * the target session (header + sidebar highlight + sweep overlay) while the
   * old agent stays bound underneath. pushPaneSessionState reads this entry to
   * override the session + set isRestoring. Returns the restore token, which
   * runPaneRestore uses to detect superseding actions.
   */
  startPaneRestore(
    this: DesktopHost,
    paneId: string,
    opts: { sessionId: string; workdir: string; host: string },
  ): void {
    this.pendingRestores.set(paneId, {
      sessionId: opts.sessionId,
      workdir: opts.workdir,
      token: ++this.restoreToken,
    });
    this.hostState.set(paneId, opts.host);
    // Refresh the pane's host label immediately — the pane is switching to the
    // target host while the restore (possibly a slow SSH connect) runs behind
    // the sweep overlay.
    this.pushPanes();
    void this.pushPaneSessionState(paneId);
  }

/**
   * 上报一个启动阶段（spec ui/stdio-transport.md「首次启动的进度文案」）。
   *
   * 阶段是**主机级**的（连接、运行时、CLI 同步一台主机只做一次），文案却是
   * **分屏级**的：只推给此刻绑在这台主机上的分屏，别的分屏（另一台主机）收不到。
   * 用户中途换点别的会话时，`pendingRestores` 已经换成新目标，先前那次连接的进度
   * 自然落不到当前分屏（场景 5：文案归属最新的目标，与加载态同一条归属规则）。
   *
   * 两个落点共用这条流（场景 2 / 9）：恢复中的分屏显示在扫光动画下方，新会话分屏
   * 显示在「分支加载中…」那一行——后者也在等同一个连接（分支查询要先等主机连上），
   * 只说「分支加载中」等于把几十秒的连接/安装时间说成了 git 的错。
   */
  reportStartupStage(
    this: DesktopHost,
    host: string,
    stage: StartupStage,
    target?: string,
  ): void {
    const text = startupStageText(stage, target);
    if (!text) return;
    for (const pane of this.panes) {
      if ((this.hostState.get(pane.paneId) ?? LOCAL_HOST) !== host) continue;
      this.setPaneStage(pane.paneId, text);
    }
  }

/**
   * 推一行阶段文案给分屏；`null` = 这条阶段流结束了（收口时清，避免文案停在
   * 最后一步上）。同一个值不重复推。
   */
  setPaneStage(this: DesktopHost, paneId: string, text: string | null): void {
    if (text === null) {
      if (!this.paneStages.delete(paneId)) return;
    } else {
      if (this.paneStages.get(paneId) === text) return;
      this.paneStages.set(paneId, text);
    }
    this.postMessage({ command: "loadingStage", paneId, text });
  }

/**
   * 一台主机的连接收口 = 这条阶段流的终点：把这台主机下**没在恢复**的分屏文案清掉。
   * 恢复中的分屏不在这里清（它的流跟着恢复走，由 `pushPaneSessionState` 收口）——
   * 提前清会让扫光动画下方那行提前空掉。
   */
  clearPaneStagesForHost(this: DesktopHost, host: string): void {
    for (const pane of this.panes) {
      if ((this.hostState.get(pane.paneId) ?? LOCAL_HOST) !== host) continue;
      if (this.pendingRestores.has(pane.paneId)) continue;
      this.setPaneStage(pane.paneId, null);
    }
  }

/**
   * Background half of startPaneRestore: connect the host, spawn + restore the
   * agent, then activate it in the pane. Every step re-checks the restore
   * token — a newer selection, activation or pane close supersedes this
   * restore, in which case the freshly spawned agent is discarded.
   *
   * Returns true when the pane is settled (restored, or superseded by a newer
   * action), false when the restore failed and the caller should try again.
   * `silent` is set by the auto-reconnect sequence: a failed attempt is
   * retried in the background, so it must not write an error row into the
   * conversation (spec「SSH 远程会话断线自动重连」场景 2/14).
   */
  async runPaneRestore(
    this: DesktopHost,
    paneId: string,
    opts: {
      sessionId: string;
      workdir: string;
      host: string;
      entry?: SessionIndexEntry;
    },
    { silent = false }: { silent?: boolean } = {},
  ): Promise<boolean> {
    const token = this.pendingRestores.get(paneId)?.token;
    let agent: StdioAgent | undefined;
    try {
      agent = await this.spawnAgent({
        host: opts.host,
        workdir: opts.workdir,
        worktreeInfo: opts.entry?.worktree,
        sessionId: opts.sessionId,
      });
      if (this.pendingRestores.get(paneId)?.token !== token) {
        await this.discardAgent(agent);
        return true;
      }
      await agent.restoreSession(opts.sessionId);
      if (this.pendingRestores.get(paneId)?.token !== token) {
        await this.discardAgent(agent);
        return true;
      }
      // Restore is a bare RPC — the daemon does not deliver the transcript, and
      // this host keeps none. The list is pulled by the setInitialState push
      // that follows activation (`pushPaneSessionState`), so there is nothing
      // to pre-load here; the token check just has to stay after the last
      // await, and handleDeleteSession cancels a restore of a deleted session
      // by removing its pendingRestores entry — so re-check here, otherwise the
      // restore would re-register a conversation the user deleted mid-flight
      // (spec「恢复加载期间删除会话」: 会话索引以删除为准).
      if (this.pendingRestores.get(paneId)?.token !== token) {
        await this.discardAgent(agent);
        return true;
      }
      this.rekeyAgent(agent, opts.sessionId);
      // activateAgentInPane clears the pending entry — the pane is now live.
      await this.activateAgentInPane(paneId, agent);
      this.ensureSessionRegistered(agent);
      this.touchSessionInIndex(agent);
      this.refreshSessionTree();
      // Re-attach approvals the daemon held while no client was connected —
      // they resurface as the same dialogs a live session would show.
      if (opts.host !== LOCAL_HOST) {
        void this.attachPendingPermissionsForSession(
          opts.host,
          opts.sessionId,
          agent,
        );
      }
      return true;
    } catch (error) {
      console.error("[DesktopHost] 恢复会话失败:", error);
      // A superseded restore already cleaned up via its token checks.
      if (this.pendingRestores.get(paneId)?.token !== token) return true;
      this.pendingRestores.delete(paneId);
      // A failed restore leaves the previous agent bound (or nothing for a
      // fresh pane) — push that state so the overlay disappears. An agent
      // that never made it into a pane is destroyed.
      if (agent && this.paneIdForAgent(agent) !== paneId) {
        void this.discardAgent(agent);
      }
      await this.pushPaneSessionState(paneId);
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      if (this.isUnrecoverableSessionError(errorMessage)) {
        // The transcript is gone from disk (missing file, or a corrupt
        // transcript the CLI treats as nonexistent) — nothing can restore it.
        // Do NOT leave a permanently broken entry that re-fails on every
        // click, and do NOT dump the raw engine error into the chat stream
        // (spec「会话记录在磁盘上不存在或中段损坏」): drop the index entry +
        // its input draft, refresh the sidebar, and surface a toast. The
        // pane already fell back to its previous/new-session state above.
        // Recent workdirs are untouched — the directory itself is fine.
        this.configStore.removeSession(opts.sessionId);
        this.inputDrafts.delete(`session:${opts.sessionId}`);
        this.refreshSessionTree();
        this.showToast({
          message: "会话记录在磁盘上不存在或已损坏，无法恢复，已从列表移除",
          type: "error",
        });
      } else if (!silent) {
        this.pushSystemMessage(`恢复会话失败: ${errorMessage}`, paneId);
      }
      return false;
    }
  }

/**
   * True when the error message means the session cannot be recovered from
   * disk (missing file / corrupt transcript — the CLI reports both as "not
   * found on disk"). Mirrors agentBridge's isSessionRecoveryError. Anything
   * else (network, config validation, …) keeps the index entry for a retry.
   */
  isUnrecoverableSessionError(this: DesktopHost, errorMessage: string): boolean {
    return (
      errorMessage.includes("not found on disk") ||
      errorMessage.startsWith("Session not found")
    );
  }

/** Lazily-created per-pane throttle state. */
  paneThrottle(this: DesktopHost, paneId: string): PaneThrottle {
    let t = this.paneThrottles.get(paneId);
    if (!t) {
      t = {};
      this.paneThrottles.set(paneId, t);
    }
    return t;
  }

/** Clear a pane's throttle timers/pending slots (before rebind or close). */
  clearThrottleState(this: DesktopHost, paneId: string): void {
    const t = this.paneThrottles.get(paneId);
    if (!t) return;
    for (const timer of [t.streamingContentTimer, t.streamingReasoningTimer]) {
      if (timer) clearTimeout(timer);
    }
    this.paneThrottles.delete(paneId);
  }

tasksForPane(this: DesktopHost, paneId: string): Task[] {
    return this.agentForPane(paneId)?.tasks ?? [];
  }

backgroundTasksForPane(this: DesktopHost, paneId: string): BackgroundTaskSummary[] {
    return this.agentForPane(paneId)?.backgroundTasks ?? [];
  }

/** Bind an agent to a pane (replacing whatever it showed) and focus the pane. */
  bindAgentToPane(this: DesktopHost, paneId: string, agent: StdioAgent | null): void {
    const pane = this.panes.find((p) => p.paneId === paneId);
    if (!pane) return;
    // Panel groups follow the session, so the outgoing session's PTY dies with
    // the switch — the webview respawns one when the incoming session's group
    // has the terminal checked. A same-agent rebind keeps it alive.
    if (pane.agent !== agent) {
      this.terminalManager.killForPane(paneId);
      // The cached workflow runs belong to the outgoing session — drop them so
      // the incoming session never flashes a stale list.
      this.workflowRuns.delete(paneId);
      // The reported volume belongs to the outgoing session too.
      this.reportedMessageStats.delete(paneId);
    }
    const outgoing = pane.agent;
    this.clearThrottleState(paneId);
    pane.agent = agent;
    this.focusedPaneId = paneId;
    if (agent) {
      // The session is now displayed in a pane — its unread-completion dot is
      // cleared for real (not merely hidden by the webview's current/visible
      // filter), so switching away later does not re-light it without a fresh
      // completion.
      this.newCompletedAgents.delete(agent);
    }
    // Replacing or releasing a blank agent (worktree/workdir/host switch)
    // would otherwise leak it in the pool until the app quits. A real
    // conversation keeps streaming in the background; nothing to drop here —
    // the host never held its messages.
    if (outgoing && outgoing !== agent && this.isBlankAgent(outgoing)) {
      void this.discardAgent(outgoing);
    }
  }

/** Point a pane at an agent: sync workdir context, refresh sidebar, push its state. */
  async activateAgentInPane(
    this: DesktopHost,
    paneId: string,
    agent: StdioAgent,
  ): Promise<void> {
    // Any fresh activation supersedes an in-flight restore for this pane — the
    // restore's token check later discards its half-spawned agent.
    this.pendingRestores.delete(paneId);
    this.bindAgentToPane(paneId, agent);
    // 用户在会话建起来之前选过的档位在这里补上（见 pendingPermissionModes）：
    // 那条 `setPermissionMode` 当时没有 agent 可写，只剩这份记账。
    await this.applyPendingPermissionMode(paneId, agent);
    this.hostState.set(paneId, this.hostForAgent(agent));
    const dir = agent.currentWorkdir;
    if (dir && dir !== this.workdir) {
      // this.workdir follows the focused pane's real cwd (used by the file
      // list / diff / terminal panels). It is NOT the source for new-session
      // spawn cwd — that comes exclusively from the user's recents (see
      // handleNewSession). Session activation must never write recents: the
      // list reflects only directories the user deliberately opened, so a
      // session whose cwd drifted into a worktree path (e.g. bash cd) can't
      // pollute it. See desktop-sessions.md「会话管理」scenario 9.
      this.workdir = dir;
    }
    this.sendWorkdirState();
    this.refreshSessionTree();
    this.pushPanes();
    await this.pushPaneSessionState(paneId);
    // Replay the session's last known usage now that this pane shows the agent.
    // Without it the webview — which clears the ring on every conversation
    // switch to stay isolated (ChatApp usage-session effect) — stays empty
    // until the next turn reports fresh tokens. The cache covers both switch
    // paths: a pool-resident agent re-activated in place (no CLI round trip
    // fires a usage push at all) and a mid-restore replay that arrived before
    // the pane bound (spec「上下文用量指示器」场景 6). Must follow
    // pushPaneSessionState so the setInitialState lands first and the push is
    // attributed to the incoming session.
    const usage = this.contextUsageByAgent.get(agent);
    if (usage !== undefined) {
      this.postMessage({ command: "contextUsage", paneId, ...usage });
    }
    this.postMessage({ command: "scrollToBottom", paneId });
    this.postMessage({ command: "focusInput", paneId });
  }

/**
   * 把「会话建起来之前选过的档位」落到刚绑上来的会话上，并清掉这份记账。
   *
   * 只给**新会话**用：恢复出来的会话的档位来源是它自己的（CLI 选项 > 配置默认
   * 档），不该被空白态里的选择覆盖，所以有内容的会话直接放弃这次补写。
   */
  async applyPendingPermissionMode(
    this: DesktopHost,
    paneId: string,
    agent: StdioAgent,
  ): Promise<void> {
    const mode = this.pendingPermissionModes.get(paneId);
    if (!mode) return;
    this.pendingPermissionModes.delete(paneId);
    if (this.hasMessageContent(agent)) return;
    try {
      await agent.setPermissionMode(mode);
    } catch (error) {
      // 会话已经能用，只是档位没设上：如实提示，别把绑定一起搞失败
      // （agent 自己的 `permissionModeChange` 会让界面回到真实档位）。
      this.pushSystemMessage(`设置权限模式失败: ${error}`, paneId);
    }
  }

/**
   * Open a session in a new pane (the session row's 并排打开 menu item, or a
   * sidebar drag-drop). A session already visible in a pane focuses that pane
   * instead of duplicating it. Pane placement/overflow rules live in
   * insertNewPane; a drag drop passes an explicit target row/position and is
   * always honored — the row scrolls horizontally below the min width, same
   * as pane moves.
   */
  async handleOpenPane(
    this: DesktopHost,
    workdir: string,
    sessionId: string,
    opts?: unknown,
  ): Promise<void> {
    if (!sessionId) return;
    // 「已经在某个分屏里」只算看得见的：被收起的那个不算（用户看不见它，
    // 聚焦过去等于点了没反应，spec「窗口变窄时分屏让位」场景 7）。
    const existing = this.visiblePanes().find(
      (p) => p.agent?.sessionId === sessionId,
    );
    if (existing) {
      this.handleFocusPane(existing.paneId);
      this.postMessage({ command: "focusInput", paneId: existing.paneId });
      return;
    }
    this.releaseParkedBinding(sessionId);
    const o = (opts ?? {}) as {
      insertionIndex?: unknown;
      row?: unknown;
      newRow?: unknown;
    };
    const insertionIndex =
      typeof o.insertionIndex === "number" && Number.isFinite(o.insertionIndex)
        ? Math.trunc(o.insertionIndex)
        : undefined;
    const optRow = o.row === 0 || o.row === 1 ? o.row : undefined;
    const newRow =
      o.newRow === "above" || o.newRow === "below" ? o.newRow : undefined;
    const paneId = this.insertNewPane({ insertionIndex, row: optRow, newRow });
    if (!paneId) return;
    await this.bindSessionToPane(paneId, workdir, sessionId);
  }
}
