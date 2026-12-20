/**
 * Shared types, constants and pure helpers for the desktop host domains.
 *
 * Split out of the former monolithic desktopHost.ts. No Electron / daemon
 * runtime state lives here — only shapes and dependency-free helpers.
 */

import * as path from "path";
import type {
  Message,
  PermissionDecision,
  PermissionMode,
  RequestMethod,
} from "@lewis617/lewis/host";
import type { StdioAgent } from "../daemon/stdioAgent";
import {
  NOTIFICATION_CHANNELS,
  isNotificationLevelFor,
} from "../configStore";
import type {
  NotificationChannel,
  NotificationLevel,
} from "../notificationService";

export type PluginMutationMethod =
  | "installPlugin"
  | "enablePlugin"
  | "disablePlugin"
  | "uninstallPlugin"
  | "updatePlugin";
export type MarketplaceMutationMethod = "addMarketplace" | "removeMarketplace";

export interface PendingConfirmation {
  /** `undefined` = 这条请求已经被另一个客户端答完了，本端不再回包。 */
  resolve: (decision?: PermissionDecision) => void;
  /** Daemon requestId — used to dedup re-attached snapshots and to send the
   *  response back over the daemon client for re-surfaced entries. */
  requestId: string;
  agent: StdioAgent;
  toolName: string;
  confirmationType: string;
  toolInput: unknown;
  planContent?: string;
  suggestedPrefix?: string;
  hidePersistentOption?: boolean;
  permissionMode?: PermissionMode;
  warning?: string;
  outsideSafeZoneDirectory?: string;
  /** Write 覆盖已有文件时的原文，用来在确认卡里渲染真实差异。 */
  oldContent?: string;
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  /**
   * Branch the worktree was created from. Absent for a session this app did not
   * create (a `/resume` pick): the engine knows the tree and its branch, not the
   * base, so the change check falls back to the repo's default branch.
   */
  baseBranch?: string;
  repoRoot: string;
  hookBased?: boolean;
}

/**
 * 「换文件夹继续」的搬迁 RPC（CLI 侧把转录搬到新目录并改写转录头，见
 * `packages/cli/src/stdio/agentBridge.ts`）。类型标成 `RequestMethod`，调用处
 * 不需要断言、方法名写错就是编译错误。
 */
export const RELOCATE_SESSION_TRANSCRIPT_RPC: RequestMethod =
  "relocateSessionTranscript";

/** `relocateSessionTranscript` 的成功回执（CLI 侧 `RelocateSessionResult`）。 */
export interface RelocateSessionResult {
  /** 真的搬了文件（`from` 与 `to` 不同且源存在）。 */
  relocated: boolean;
  /** 搬过去的文件数（正常 1；源不存在 0）。 */
  copiedFiles: number;
  /** 源转录的绝对路径（找不到时为 undefined）。 */
  from?: string;
  /** 目标转录的绝对路径。 */
  to: string;
  /** 转录头的 workdir 是否已改写成新目录。老转录没有 metadata 头时为 false —
   *  调用方据此告警「历史可能无法在重启后保留」。 */
  headerUpdated: boolean;
}

/** 三种**预期内**的拒绝（不是异常）：目标目录不在、会话还活着、转录找不到。 */
export interface RelocateSessionRefusal {
  ok: false;
  reason: "target_missing" | "busy" | "not_found";
}

/** 拒绝原因 → 人话（toast 文案里用，不把 `snake_case` 直接抛给用户）。 */
export const RELOCATE_REFUSAL_TEXT: Record<RelocateSessionRefusal["reason"], string> =
  {
    target_missing: "目标文件夹不可用",
    busy: "该会话仍在运行中，请稍后再试",
    not_found: "找不到该会话的会话记录",
  };

export function relocateRefusalText(reason: RelocateSessionRefusal["reason"]): string {
  // 写的是 `??`：wire 上的 reason 只是本端的一份约定，真收到没登记的值时宁可
  // 把原文抛出来，也不要显示 "undefined"。
  return RELOCATE_REFUSAL_TEXT[reason] ?? reason;
}

/** Upper bound on a deep-link clone before the child is killed. Generous: a
 *  large repository over a slow link is normal, a hung one is not. */
export const DEEP_LINK_CLONE_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * How long an identical link stays "already seen". A double-click sends two
 * platform events for one URL (spec: 同一条链接被重复触发不得产生重复的 clone),
 * while a genuine second attempt — sdd re-posting after a failure, or the user
 * clicking again minutes later — is well outside this window.
 */
export const DEEP_LINK_DEDUPE_MS = 3_000;

/**
 * How long a workspace-diff reply may be reused for the same
 * (host, workdir, commit, scope).
 *
 * Switching back and forth asks again for a workspace that has not changed.
 * The answer costs one CLI RPC plus
 * a dozen `git` processes wherever the session runs (1.3–1.4 s measured in this
 * repo, ~170 ms per git invocation), so the reply is memoised in the host and
 * dropped at turn boundaries, which is where the worktree actually goes dirty.
 * Claude Code's desktop host memoises the same query for 30 s and invalidates it
 * from a git watcher; ours is shorter because the invalidation signal is coarser
 * (turn edges, not file events).
 */
export const WORKSPACE_DIFF_MEMO_TTL_MS = 10_000;

/**
 * Pull the useful part out of a failed `git` invocation: the last few stderr
 * lines carry the real reason (auth rejected, host unreachable, no space), the
 * first line usually just names the command.
 */
export function formatGitError(error: unknown): string {
  if (error && typeof error === "object" && "stderr" in error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) {
      return stderr.trim().split("\n").slice(-3).join("\n");
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/** True when `child` is `parent` itself or lives under it. Both paths must
 *  already be absolute and resolved (no symlinks left to follow). */
export function isPathInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 字节数换成 MB（一位小数）——只用于「原始转录 62.3 MB」这类提示文案。 */
export function megabytes(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

/** Node fs errors read as "EACCES: permission denied, open '…'" — keep the
 *  human part, drop the syscall path (the panel already shows the path). */
export function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const { code, message } = error as NodeJS.ErrnoException;
    if (code === "EACCES" || code === "EPERM") return "没有写入权限";
    if (code === "EROFS") return "文件所在磁盘为只读";
    if (code === "ENOSPC") return "磁盘空间不足";
    if (code === "EISDIR") return "目标是一个目录";
    if (message) return message;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * The file panel's read failed because the path is gone. That is a state, not an
 * error: the webview keeps the tab, marks it unavailable and offers to close it
 * (spec desktop-file-panel.md 场景 13). The local read throws
 * `MissingPathError`; S5 remote hosts can surface the same phrase.
 */
export class MissingPathError extends Error {}

export function isMissingPathError(error: unknown): boolean {
  if (error instanceof MissingPathError) return true;
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("文件不存在");
}

export interface Pane {
  paneId: string;
  agent: StdioAgent | null;
  /** Width as a ratio of its row (sidebar/preview excluded); undefined = equal split. */
  width?: number;
  /** Pane row: 0 = top, 1 = bottom. Undefined = row 0. At most two rows. */
  row?: 0 | 1;
  /**
   * Parked by the layout reflow, not by the user: the window (or the chat area,
   * with the preview pane open) no longer fits this pane, so it gives up its
   * slot until there is room again (spec desktop-split-pane.md「窗口变窄时分屏
   * 让位」). Everything the pane owns is kept — session binding, width ratio,
   * row — and the webview does not render it. A pane the user closed is removed
   * from `panes` instead, which is how the two stay distinguishable.
   */
  parked?: boolean;
}

export interface PaneThrottle {
  streamingContentTimer?: NodeJS.Timeout;
  pendingStreamingContent?: { messageId: string; chunk: string };
  streamingReasoningTimer?: NodeJS.Timeout;
  pendingStreamingReasoning?: { messageId: string; chunk: string };
}
/** Minimum chat-pane width — mirrors the webview DesktopShell MIN_PANE_WIDTH. */
export const MIN_PANE_WIDTH_PX = 360;
/** Minimum height of a pane row — mirrors the webview DesktopShell MIN_ROW_HEIGHT. */
export const MIN_PANE_ROW_HEIGHT_PX = 280;
/** Fixed sidebar width — mirrors DesktopApp.css .desktop-sidebar. */
export const SIDEBAR_WIDTH_PX = 240;
/** Float tolerance for ratio-vs-minimum comparisons. */
export const WIDTH_EPSILON = 1e-9;


export interface PluginListRow {
  id?: string;
  name?: string;
  version?: string;
  latestVersion?: string;
}

/**
 * 「新建对话」的结果。调用方只在「还要不要接着做下一步」时需要区分成败，
 * 而两种失败要给用户的话不同，所以不是 boolean：
 * - `"ok"`：新 agent 已激活进 pane（后续动作可以继续，例：创作集往它预填提示词）；
 * - `"no-workdir"`：本机还没选过文件夹，pane 退回空白新会话态，要靠用户去左侧
 *   选目录（可操作、要提示）；
 * - `"failed"`：spawn / 激活失败、或 spawn 期间 pane 被别的会话抢走 —— 原因已在
 *   pane 里报过（`新建对话失败: …`），调用方只需别接着往下做。
 */
export type NewSessionOutcome = "ok" | "no-workdir" | "failed";

/**
 * 定时任务快照里的工作位置表（与 webview 的 ScheduledTaskHostOption 同形）。
 * 两个包各留一份：宿主不该为了一个类型去 import webview 的组件模块。
 */
export interface ScheduledHostOption {
  id: string;
  label: string;
  /** 任务还引用着、但这台机器上已经没有的位置。 */
  missing?: "connection" | "distro";
}

/** Trimmed to 30 chars (mirrors the webview header rule). */
export function sessionTitleFrom(firstUserText: string | undefined): string {
  if (!firstUserText) return "";
  return firstUserText.length > 30
    ? firstUserText.substring(0, 30) + "..."
    : firstUserText;
}

/**
 * The title a single user-message event can provide — the fallback used when the
 * thread summary has not been pulled yet (see `ensureSessionRegistered`). Meta
 * rows (injected reminders, hook context) and text-less ones (task
 * notifications) cannot label a conversation, so they yield nothing.
 */
export function firstUserTextOf(message: Message | undefined): string | undefined {
  if (!message || message.role !== "user" || message.isMeta) return undefined;
  const text = (message.blocks ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.content || "")
    .join(" ")
    .trim();
  return text || undefined;
}

/**
 * webview `setNotificationSettings.levels` 的守卫：在场的类别值都必须是合法
 * 等级，否则整项忽略（undefined）—— 不回退成默认值，那会把用户没碰的两档抹掉。
 * 未在场的类别不进 patch（合并写，保持现值）；未知键丢弃。
 */
export function parseNotificationLevelsPatch(
  raw: unknown,
): Partial<Record<NotificationChannel, NotificationLevel>> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const patch: Partial<Record<NotificationChannel, NotificationLevel>> = {};
  for (const channel of NOTIFICATION_CHANNELS) {
    const level = record[channel];
    if (level === undefined) continue;
    if (!isNotificationLevelFor(channel, level)) return undefined;
    patch[channel] = level;
  }
  return patch;
}
/**
 * S0 policy: the desktop no longer ships the CLI's preference label table.
 * Show the raw preference keys that failed to persist (joined with 、).
 */
export function describePreferencePatch(
  patch: Record<string, unknown>,
): string {
  return Object.keys(patch)
    .filter((key) => patch[key] !== undefined)
    .join("、");
}
