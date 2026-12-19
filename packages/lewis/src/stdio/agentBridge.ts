/**
 * AgentBridge — wraps the SDK Agent and translates between the daemon's
 * JSON-RPC protocol (`lewis --daemon <socket>`) and Agent method calls /
 * callbacks.
 *
 * Multi-tenant: maintains a Map<sessionId, SessionEntry> so a single daemon
 * process can host multiple sessions. Session-scoped requests carry
 * `sessionId` on the JSON-RPC envelope for routing; host-level requests
 * (listAllSessions / renameSession / worktrees) don't require it.
 *
 * Responsibilities:
 * - Route incoming requests to the appropriate Agent method (by sessionId)
 * - Translate AgentCallbacks into outgoing notifications (with sessionId)
 * - Implement the canUseTool permission flow over the protocol
 */

import {
  Agent,
  type AgentCallbacks,
  type AgentOptions,
  type BackgroundTask,
  type BackgroundTaskSummary,
  type Message,
  type PermissionDecision,
  OPERATION_CANCELLED_BY_USER,
  type PermissionMode,
  type ToolPermissionContext,
  type Task,
  type QueuedMessage,
  type SessionMetadata,
  type McpServerConfig,
  listAllSessions,
  readSessionWorkdir,
  setSessionCustomTitle,
  generateRandomName,
  getDefaultRemoteBranch,
  PromptHistoryManager,
  validateWorktreeRemovalPath,
  normalizeEntrypoint,
  type UserImage,
} from "../core/index.js";
import {
  type ClientNotificationMethod,
  type JsonRpcError,
  type RequestMethod,
  type ServerNotificationMethod,
  INVALID_PARAMS as PROTOCOL_INVALID_PARAMS,
  INTERNAL_ERROR as PROTOCOL_INTERNAL_ERROR,
  METHOD_NOT_FOUND as PROTOCOL_METHOD_NOT_FOUND,
} from "./protocol.js";
import { existsSync, writeFileSync } from "node:fs";
import { open, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createWorktree,
  deriveWorktreeInfo,
  removeWorktree,
  worktreeCreationBranch,
  type DerivedWorktree,
} from "../utils/worktree.js";
import { logger } from "../utils/logger.js";
import {
  InvalidMessageWindowError,
  normalizeMessageWindow,
  type MessageWindow,
  type MessageWindowResult,
} from "./messageWindow.js";
import {
  ringPercentOf,
  toBackgroundTaskSummaries,
  wireShapes,
} from "./wireShapes.js";
import { messageForUi, messagesForUi } from "./uiPayload.js";
import { StreamNotificationCoalescer } from "./streamNotifications.js";

export type NotificationEmitter = (
  method: ServerNotificationMethod,
  params: unknown,
  sessionId?: string,
) => void;

export interface AgentBridgeOptions {
  emit: NotificationEmitter;
  /** Invoked by the `shutdown` RPC after every session has been destroyed —
   * the daemon tears down its socket and exits. Without it `shutdown` answers
   * "Method not found". */
  onShutdownRequest?: () => void;
}

interface InitializeParams {
  workdir?: string;
  restoreSessionId?: string;
  apiKey?: string;
  baseURL?: string;
  defaultHeaders?: Record<string, string>;
  model?: string;
  fastModel?: string;
  permissionMode?: PermissionMode;
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
  pluginDirs?: string[];
  mcpServers?: Record<string, McpServerConfig>;
  worktreeName?: string;
  isNewWorktree?: boolean;
  /**
   * Which host the session belongs to → the `app.entrypoint` attribute. A raw
   * string: it arrives over the wire, from clients this process does not compile
   * against. Narrowed to the known table below before it reaches the SDK.
   */
  entrypoint?: string;
}

interface SessionEntry {
  agent: Agent;
  /**
   * The workdir the session was CREATED in — an immutable identity, unlike the
   * live `agent.currentWorkdir`, which drifts as the session `cd`s (bash tool
   * / worktree switches). Hosted-session consumers (destroy --remove-worktree's
   * worktree resolution, list) read this instead of the live value so a session
   * that moved out of its worktree into the main repo is still cleaned up at
   * the right place. Recovered from the transcript's creation-time metadata
   * header when the session is re-attached from disk after a daemon restart.
   */
  createdWorkdir: string;
  /**
   * The branch the worktree in `createdWorkdir` was CREATED on
   * (`worktree-<name>`), recorded once at initialize alongside it. Undefined
   * when the session was not created in a linked git worktree.
   *
   * Removal needs this snapshot because the worktree itself stops being a
   * record of it: `deriveWorktreeInfo` reads the worktree's HEAD, which an
   * in-session `git checkout <other-branch>` moves to a branch that belongs to
   * the user (and may hold commits reachable from nowhere else). Deleting that
   * one is the bug this snapshot prevents, and it is unrecoverable once
   * deleted — `git worktree list` has no memory of the original checkout
   * either (it reports each worktree's current HEAD too).
   */
  createdWorktreeBranch?: string;
  /**
   * Coalescer for this session's streaming notifications. Disposed when the
   * session is destroyed so buffered deltas never flush after teardown.
   */
  streamNotifications?: StreamNotificationCoalescer;
}

/**
 * Mutable holder so callbacks/canUseTool (created before Agent.create resolves)
 * can reference the agent and its registered sessionId after creation.
 * `registeredSessionId` is the sessionId the client knows about; it's used as
 * the envelope sessionId for outgoing notifications so the client's router can
 * demultiplex correctly. It's updated atomically when onSessionIdChange fires.
 */
interface SessionContext {
  agent?: Agent;
  registeredSessionId?: string;
  streamNotifications?: StreamNotificationCoalescer;
}

export class AgentBridge {
  private sessions = new Map<string, SessionEntry>();
  /** Pending approval requests, keyed by requestId. Stored with the resolve +
   * context so a re-attached client can list and respond to them: approvals
   * outlive any single connection. */
  private pendingPermissions = new Map<
    string,
    {
      resolve: (decision: PermissionDecision) => void;
      sessionId?: string;
      context: ToolPermissionContext;
    }
  >();
  private permissionCounter = 0;
  private emit: NotificationEmitter;
  private onShutdownRequest: (() => void) | undefined;

  constructor(options: AgentBridgeOptions) {
    this.emit = options.emit;
    this.onShutdownRequest = options.onShutdownRequest;
  }

  // ── Public API ────────────────────────────────────────────────

  async handleRequest(
    method: RequestMethod,
    params: unknown,
    sessionId?: string,
  ): Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    switch (method) {
      // ── Lifecycle ──
      case "initialize":
        return this.initialize(p as unknown as InitializeParams);
      case "destroy":
        return this.destroy(sessionId, {
          removeWorktree: p.removeWorktree === true,
        });
      case "restoreSession":
        return this.restoreSession(p.sessionId as string, sessionId);
      case "listAllSessions":
        // Every project on this host (no session required): the session list
        // must offer sessions this daemon never created.
        return this.listAllSessions();
      case "renameSession":
        // Host-level like listAllSessions: the target session may have no live
        // agent (it is renamed from the session list, and a restored one is not
        // running), so the id/workdir come from the caller instead of the bound
        // session.
        return this.renameSession(
          p.sessionId as string,
          p.workdir as string,
          p.title as string,
        );
      case "getSessionInfo":
        return this.getSessionInfo(sessionId);
      case "listPendingPermissions":
        return this.listPendingPermissions();
      case "listDaemonSessions":
        return this.listDaemonSessions();
      case "shutdown":
        // Daemon-level graceful exit (`lewis daemon stop` / `restart`): destroy
        // every session first (each agent saves its transcript and drains
        // auto-memory), then hand the process exit to the transport owner.
        if (!this.onShutdownRequest) {
          throw new RpcError(
            PROTOCOL_METHOD_NOT_FOUND,
            "Method not found: shutdown",
          );
        }
        await this.destroyAll();
        this.onShutdownRequest();
        return null;

      // ── Messages ──
      case "sendMessage":
        return this.sendMessage(
          p as unknown as {
            text: string;
            images?: UserImage[];
            force?: boolean;
          },
          sessionId,
        );
      case "abortMessage":
        return this.abortMessage(
          {
            clearQueue: p.clearQueue as boolean | undefined,
            resumeQueue: p.resumeQueue as boolean | undefined,
          },
          sessionId,
        );
      case "getMessages":
        return this.getMessages(sessionId, {
          since: p.since as string | undefined,
          // 上翻取更早的锚点。漏了这一行，SDK 会退回「首屏」分支——每次都答
          // 同一份内存尾部，客户端永远接不上更早的页。
          before: p.before as string | undefined,
          // 大纲点未加载刻度时的起点锚点（含）。同样必须原样转进去：漏掉它，
          // SDK 会答一份尾页，客户端「跳过去」实际落到了会话末尾。
          from: p.from as string | undefined,
          limit: p.limit as number | undefined,
        });

      // ── Git / worktree (host-level — no session required) ──
      case "createWorktree":
        return this.createWorktreeSession(
          p as unknown as {
            workdir: string;
            baseBranch?: string;
            name?: string;
          },
        );
      case "removeWorktree":
        return this.removeWorktreeSession(
          p as unknown as {
            path: string;
            branch: string;
            repoRoot: string;
            hookBased?: boolean;
          },
        );

      default: {
        // Type-level exhaustiveness, both directions: a union member without a
        // `case` lands here as a non-`never` and fails to compile, and a `case`
        // naming something outside the union fails to compile at the `case`
        // itself. Runtime behaviour is unchanged — `method` can still be an
        // arbitrary string once the transport boundary cast it.
        const _exhaustive: never = method;
        throw new RpcError(
          PROTOCOL_METHOD_NOT_FOUND,
          "Method not found: " + String(method),
        );
      }
    }
  }

  handleNotification(method: ClientNotificationMethod, params: unknown): void {
    if (method === "permissionResponse") {
      const p = params as {
        requestId: string;
        decision: PermissionDecision;
      };
      // requestId is process-level unique; lookup doesn't need sessionId
      const entry = this.pendingPermissions.get(p.requestId);
      if (entry) {
        this.pendingPermissions.delete(p.requestId);
        entry.resolve(p.decision);
        // 不带反馈的拒绝 = 用户关掉了确认卡（关闭键 / Esc），本轮在用户这边就
        // 结束：与 Claude Code 的 `cancelAndAbort`（无 feedback 直接 abort 整轮）
        // 一致。**带 message 的拒绝不中断**——那是用户给出理由后拒绝这一次工具
        // 调用，模型要照反馈继续或改问。中断本身不阻塞回包，失败（会话已销毁）
        // 也不影响这次拒绝已经生效，因此静默。
        const rejectionFeedback = p.decision?.message?.trim();
        if (
          p.decision?.behavior === "deny" &&
          !rejectionFeedback &&
          entry.sessionId
        ) {
          const session = this.sessions.get(entry.sessionId);
          if (session) session.agent.abortMessage();
        }
      }
    }
  }

  // ── Lifecycle ─────────────────────────────────────────────────

  private async initialize(params: InitializeParams): Promise<{
    sessionId: string;
    currentWorkdir: string;
    sessionCwd: string;
    repoRoot?: string;
    worktree?: {
      path: string;
      branch?: string;
      repoRoot: string;
      hookBased: boolean;
    };
    permissionMode: PermissionMode;
    latestTotalTokens: number;
  }> {
    // Re-attach (daemon mode): if the target session is already live in this
    // process, reuse it instead of creating a second agent writing to the same
    // transcript. The live agent keeps running across client detach/attach.
    if (params.restoreSessionId) {
      const live = this.sessions.get(params.restoreSessionId);
      if (live) {
        return this.initializeReply(
          live.agent,
          live.createdWorkdir,
          deriveWorktreeInfo(live.createdWorkdir),
          live.createdWorktreeBranch,
        );
      }
    }

    const ctx: SessionContext = {};
    const callbacks = this.createCallbacks(ctx);

    const entrypoint = normalizeEntrypoint(params.entrypoint);
    if (params.entrypoint !== undefined && entrypoint === undefined) {
      // A host that ships a value this version does not know (an older client,
      // a hand-written frame) is treated as if it had declared nothing: an
      // unrecognised value must not mint a series of its own.
      logger?.warn(
        `Unknown entrypoint: ${String(params.entrypoint)}, ignoring`,
      );
    }

    const options: AgentOptions = {
      callbacks,
      logger,
      // Only a restore can name a directory other than the caller's, and the
      // lookup must stay off the fresh-session path: hosts expect
      // `Agent.create` to be under way as soon as `initialize` is entered.
      workdir: params.restoreSessionId
        ? await this.restoreWorkdirFor(params, params.restoreSessionId)
        : params.workdir,
      restoreSessionId: params.restoreSessionId,
      apiKey: params.apiKey,
      baseURL: params.baseURL,
      defaultHeaders: params.defaultHeaders,
      model: params.model,
      fastModel: params.fastModel,
      permissionMode: params.permissionMode,
      tools: params.tools,
      allowedTools: params.allowedTools,
      disallowedTools: params.disallowedTools,
      plugins: params.pluginDirs?.map((path) => ({ type: "local", path })),
      mcpServers: params.mcpServers,
      worktreeName: params.worktreeName,
      isNewWorktree: params.isNewWorktree,
      entrypoint,
      canUseTool: (context: ToolPermissionContext) =>
        this.canUseTool(context, ctx),
    };

    const agent = await Agent.create(options);
    ctx.agent = agent;
    ctx.registeredSessionId = agent.sessionId;

    // Record where the session was created (see SessionEntry.createdWorkdir).
    // A fresh session's initialize workdir IS the creation dir. A from-disk
    // re-attach was already anchored on the session's own directory by
    // `restoreWorkdirFor` when the agent was created just above, so the agent's
    // transcript is the recorded one: the header read here confirms it and
    // supplies the creation branch.
    let createdWorkdir: string;
    let transcriptBranch: string | undefined;
    if (params.restoreSessionId) {
      const header = await readTranscriptHeader(agent.sessionFilePath);
      createdWorkdir = header.workdir ?? agent.currentWorkdir;
      transcriptBranch = header.gitBranch;
    } else {
      createdWorkdir = params.workdir ?? agent.currentWorkdir;
    }

    const worktree = deriveWorktreeInfo(createdWorkdir);
    const createdWorktreeBranch = this.creationBranchOf(worktree, {
      transcriptBranch,
      restored: Boolean(params.restoreSessionId),
    });

    this.sessions.set(agent.sessionId, {
      agent,
      createdWorkdir,
      createdWorktreeBranch,
      streamNotifications: ctx.streamNotifications,
    });

    return this.initializeReply(
      agent,
      createdWorkdir,
      worktree,
      createdWorktreeBranch,
    );
  }

  /**
   * The directory a session being restored belongs to.
   *
   * `initialize`'s `workdir` is the **client's** directory, not the session's.
   * For a fresh session the two are the same by definition, but a from-disk
   * re-attach (daemon restarted — killed / CLI 升级重启 / reboot — then
   * `status`/`send`/`wait` re-hosts the session) sends whatever cwd the
   * re-attaching client happens to run in. Anchoring the agent there silently
   * drops the session's own directory: a `create --worktree` session keeps the
   * cwd of whoever attached first, its next turn (and its Bash tool) runs in the
   * host repo instead of the worktree, and `destroy --remove-worktree` then
   * resolves the wrong tree.
   *
   * The transcript's `metadata` header records the creation dir and is
   * append-only (a Bash `cd`, an EnterWorktree and a re-host from another cwd
   * all leave it alone), so it wins whenever it is readable **and** the
   * directory still exists. A directory that is gone (worktree deleted by hand,
   * project moved) is reported and the caller's directory is used instead —
   * degenerate, but it is the only anchor left and must not abort the attach.
   */
  private async restoreWorkdirFor(
    params: InitializeParams,
    restoreSessionId: string,
  ): Promise<string | undefined> {
    const callerWorkdir = params.workdir ?? process.cwd();
    const recorded = await readSessionWorkdir(restoreSessionId, callerWorkdir);
    if (!recorded || recorded === callerWorkdir) {
      return params.workdir;
    }
    if (!(await isDirectory(recorded))) {
      logger?.warn(
        `Session ${restoreSessionId} was created in ${recorded}, which no longer exists; restoring it in ${callerWorkdir} instead`,
      );
      return params.workdir;
    }
    return recorded;
  }

  /**
   * The branch the session's worktree was created on — recorded once, at
   * initialize (see `SessionEntry.createdWorktreeBranch`).
   *
   * Only a session created inside a linked git worktree has one: a session in
   * the main working tree returns undefined, and so does a WorktreeCreate
   * hook-managed worktree (its branches are not git's).
   *
   * Records, best first:
   *
   * 1. the transcript header's `gitBranch` — the creation-time record a
   *    re-attached session recovers after a daemon restart;
   * 2. the path layout `<repoRoot>/.lewis/worktrees/<name>`
   *    (`worktreeCreationBranch`) — the same answer, from the one thing that
   *    always survives;
   * 3. the worktree's HEAD — fresh sessions only, where nothing has had the
   *    chance to check anything else out yet. Never for a re-attach: by then
   *    HEAD may be a branch the user checked out, and that is the branch
   *    removal must leave alone.
   */
  private creationBranchOf(
    worktree: DerivedWorktree | undefined,
    options: { transcriptBranch?: string; restored: boolean },
  ): string | undefined {
    if (!worktree || worktree.hookBased) return undefined;
    return (
      options.transcriptBranch ||
      worktreeCreationBranch(worktree) ||
      (options.restored ? undefined : worktree.branch || undefined)
    );
  }

  /**
   * The `initialize` reply.
   *
   * The current cwd and the session root travel as two separate facts on
   * purpose. A re-attached session may have bash-`cd`'d away from where it was
   * created, so `agent.currentWorkdir` answers "where is it now" while
   * `createdWorkdir` answers "which project does this conversation belong to".
   * Callers key durable things (project grouping, project-scoped config,
   * `@file` scope) off the latter; deriving both from one `workingDirectory`
   * field moves a resumed conversation into the wrong project group.
   *
   * `repoRoot` closes the worktree case: a session created inside a linked git
   * worktree belongs to the repo it was forked from. It is derived the same way
   * `listDaemonSessions` derives each row's `worktree`, i.e. from the
   * filesystem, without shelling out to git.
   */
  private initializeReply(
    agent: Agent,
    sessionCwd: string,
    // Derived once by the caller: this reply and the creation-branch snapshot
    // both need it, and it reads config files.
    worktree = deriveWorktreeInfo(sessionCwd),
    /** Branch the worktree was created on — what removal may delete. */
    createdBranch?: string,
  ): {
    sessionId: string;
    currentWorkdir: string;
    sessionCwd: string;
    workspaceRoot: string;
    repoRoot?: string;
    worktree?: {
      path: string;
      branch?: string;
      repoRoot: string;
      hookBased: boolean;
    };
    permissionMode: PermissionMode;
    latestTotalTokens: number;
  } {
    return {
      sessionId: agent.sessionId,
      currentWorkdir: agent.currentWorkdir,
      sessionCwd,
      // Which working tree the session works in right now — differs from
      // `sessionCwd` only after a mid-session EnterWorktree, and hosts use it
      // for the surfaces that follow the user's workspace (diff panel, file
      // tree, `@` search).
      workspaceRoot: agent.workspaceRoot,
      ...(worktree ? { repoRoot: worktree.repoRoot } : {}),
      // The full record, not just the root: a host with no creation record of
      // its own (a `/resume` pick off disk) has nothing else to remove the
      // checkout and its branch with when the user deletes that session.
      ...(worktree
        ? {
            worktree: {
              path: worktree.path,
              ...(createdBranch ? { branch: createdBranch } : {}),
              repoRoot: worktree.repoRoot,
              hookBased: worktree.hookBased,
            },
          }
        : {}),
      permissionMode: agent.getPermissionMode(),
      latestTotalTokens: agent.latestTotalTokens,
    };
  }

  /**
   * Destroy one hosted session (idempotent: an unknown id is a no-op).
   *
   * `params.removeWorktree` (optional, default false) additionally removes the
   * git worktree the session was **created** in — what a caller sends when the
   * user confirms 「删除会话与工作树」. Two rules keep the caller from naming an
   * arbitrary path:
   *
   * 1. The worktree is resolved here, from `entry.createdWorkdir` — the same
   *    anchor `lewis daemon destroy --remove-worktree` resolves from (and for the
   *    same reason: an in-session `cd` must not move the target). Nothing in the
   *    request is trusted as a path, which is why the session-scoped method is
   *    the only one a caller is given.
   * 2. It runs **after** `agent.destroy()` resolves. The agent's cwd is the
   *    worktree path and destroy flushes the session file (resolving that path
   *    via realpath); deleting the directory first makes the save fail ENOENT
   *    and drops the trailing messages.
   *
   * "Cannot resolve a worktree" is never a reason to fail the delete: the
   * session is still destroyed and the reply says `worktreeRemoved: false`. That
   * covers a plain (non-worktree) session, a worktree that is already gone, and
   * a removal that threw — the caller only ever needs to know whether the
   * directory is gone.
   *
   * **The worktree removal is not awaited** (2026-11-04). The reply goes out
   * once the registry entry is gone and `agent.destroy()` has settled; removing
   * the directory then runs in the background and the reply says
   * `worktreeRemoval: "pending"`. Reason: clients time every request out at
   * 20s, while deleting a worktree that contains `node_modules` on Windows is a
   * **minute-scale** operation — `git worktree remove` cannot delete pnpm's
   * junctions (it exits 0 and leaves the directory), so it falls back to a
   * recursive `fs.rmSync`. Awaiting that made every delete report a timeout even
   * though the session was already gone. The ordering above still holds: the
   * background removal hangs off `agent.destroy()`'s promise, it is not
   * concurrent with it.
   *
   * The return shape grew from `null` to `{worktreeRemoved}` to
   * `{worktreeRemoved, worktreeRemoval}`; callers that pass no params (the
   * CLI's own `lewis daemon destroy`) read nothing and are unaffected. The CLI's
   * `--remove-worktree` keeps its own client-side path (getSessionInfo +
   * removeWorktree + destroy) — deliberately unchanged.
   */
  private async destroy(
    sessionId?: string,
    params?: { removeWorktree?: boolean },
  ): Promise<{
    worktreeRemoved: boolean;
    worktreeRemoval: "none" | "pending";
  }> {
    let createdWorkdir: string | undefined;
    let createdWorktreeBranch: string | undefined;
    // Was the session still in the registry at all? One of the answers the
    // accounting line at the bottom has to tell apart from "not a worktree".
    const entryFound = sessionId ? this.sessions.has(sessionId) : false;
    if (sessionId) {
      const entry = this.sessions.get(sessionId);
      if (entry) {
        // Drop the registry entry BEFORE awaiting the teardown. Agent.destroy()
        // aborts the in-flight turn, which pushes `loadingChange:false` — the
        // exact notification a finished turn pushes — and the teardown itself is
        // not instant (transcript save, subagent/mcp cleanup, auto-memory drain).
        // A client blocked in `wait` that is woken by that push re-reads the
        // registry for the verdict: with the entry still listed (isLoading now
        // false) it settles as exit 0 on an intermediate snapshot — a false
        // "finished" for a session that is being removed. With the entry gone the
        // existence check wins and it reports "no longer exists" (exit 1).
        // Removed first also means a throwing teardown cannot leave a
        // half-destroyed agent listed (destroyAll() below clears the map first
        // for the same reason).
        this.sessions.delete(sessionId);
        createdWorkdir = entry.createdWorkdir;
        createdWorktreeBranch = entry.createdWorktreeBranch;
        entry.streamNotifications?.dispose();
        await entry.agent.destroy();
      }
    }

    // fs-only and cheap (no git): deciding "is there a worktree at all" before
    // the reply is what keeps `none` honest for plain sessions instead of
    // reporting a removal that was never going to happen. Resolved once, outside
    // the branch, so the accounting line below names the same answer.
    const removalRequested = params?.removeWorktree === true;
    const worktreeToRemove = createdWorkdir
      ? deriveWorktreeInfo(createdWorkdir)
      : undefined;
    let worktreeRemoval: "none" | "pending" = "none";
    if (removalRequested && worktreeToRemove && createdWorkdir) {
      // Backgrounded, not awaited: see the note above. The `.then` is the
      // ordering guarantee — `removeSessionWorktree` starts only once
      // `agent.destroy()` (awaited above) settled.
      worktreeRemoval = "pending";
      void this.removeSessionWorktree(createdWorkdir, createdWorktreeBranch)
        .then((removed) => {
          if (!removed) {
            logger.warn(
              `destroy: session ${sessionId ?? "(none)"} deleted, but its ` +
                `worktree at ${createdWorkdir} survived removal`,
            );
          }
        })
        .catch((e: unknown) => {
          logger.warn(
            `destroy: background worktree removal failed for ` +
              `${createdWorkdir}: ${(e as Error).message}`,
          );
        });
    }
    // Accounting line for every destroy, never skipped. On disk, "nobody asked
    // for the worktree to be removed" and "the removal ran and succeeded" leave
    // the same trace: the three diagnostics added in #3280 only exist once a
    // removal has started, so a session deleted from a host with its worktree
    // quietly left behind looks exactly like a clean
    // success. Naming the caller's intent, whether the session was still in the
    // registry and whether the directory even is a linked worktree turns
    // 「删了会话却没清工作树」 into a rate instead of a guess.
    let removalSkipped: string | undefined;
    if (!removalRequested) removalSkipped = "not-requested";
    else if (!sessionId) removalSkipped = "no-session-id";
    else if (!entryFound) removalSkipped = "unknown-session";
    else if (!createdWorkdir) removalSkipped = "no-session-workdir";
    else if (!worktreeToRemove) removalSkipped = "not-a-worktree";
    logger.info(
      `destroy: session ${sessionId ?? "(none)"} removeWorktree=${removalRequested} ` +
        `entryFound=${entryFound} createdWorkdir=${createdWorkdir ?? "(none)"} ` +
        `isWorktree=${Boolean(worktreeToRemove)} removal=${worktreeRemoval}` +
        (removalSkipped ? ` skipped=${removalSkipped}` : ""),
    );
    // Pending means "the directory may still be there when this reply lands, and
    // that is not a failure" — the caller must not read it as "removal failed".
    return { worktreeRemoved: false, worktreeRemoval };
  }

  /**
   * Remove the linked worktree a session was created in. Returns whether the
   * directory is actually gone (not whether we asked): `removeWorktree` is
   * best-effort and leaves the directory behind when git and the fs fallback
   * both fail, and for a hook-based worktree with no WorktreeRemove hook it
   * deliberately leaves it in place. Never throws — the caller has already
   * deleted the session.
   *
   * `createdBranch` is the branch the worktree was created on, snapshotted by
   * the caller. It is **not** `worktree.branch`: that field is the worktree's
   * current HEAD, which an in-session `git checkout` moves to a branch the user
   * owns. Falls back to the path layout (`worktreeCreationBranch`) — a
   * candidate only, `removeWorktree` confirms it against git — and to deleting
   * no branch at all when neither can name one.
   */
  private async removeSessionWorktree(
    sessionDir: string,
    createdBranch?: string,
  ): Promise<boolean> {
    const worktree = deriveWorktreeInfo(sessionDir);
    if (!worktree) return false;
    const branch = createdBranch || worktreeCreationBranch(worktree) || "";
    if (!branch) {
      logger.warn(
        `removeSessionWorktree: cannot tell which branch ${worktree.path} was ` +
          `created on — keeping every branch instead of deleting the one it ` +
          `has checked out (${worktree.branch || "detached"})`,
      );
    }
    try {
      await removeWorktree({
        name: "",
        path: worktree.path,
        branch,
        repoRoot: worktree.repoRoot,
        hasUncommittedChanges: false,
        hasNewCommits: false,
        isNew: false,
        hookBased: worktree.hookBased,
      });
    } catch (e) {
      logger.warn(
        `removeSessionWorktree: failed to remove ${worktree.path}: ${(e as Error).message}`,
      );
      return false;
    }
    return !existsSync(worktree.path);
  }

  /**
   * Destroy every hosted session agent. Each Agent.destroy() saves its
   * transcript, drains in-flight auto-memory extraction, and cleans up
   * background tasks/subagents. Best-effort: one failing destroy must not
   * block the rest of the shutdown.
   */
  public async destroyAll(): Promise<void> {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    for (const entry of entries) entry.streamNotifications?.dispose();
    await Promise.all(
      entries.map((entry) => entry.agent.destroy().catch(() => {})),
    );
  }

  /**
   * Re-attach the bound session to another transcript on disk; asking for the
   * session that is already current re-pushes the state a freshly attached
   * client missed (its router registered only after initialize returned).
   */
  private async restoreSession(
    restoreId: string,
    sessionId?: string,
  ): Promise<null> {
    const entry = this.requireSession(sessionId);
    // Re-attach to a live session: the SDK restore would no-op (target is
    // already current).
    if (entry.agent.sessionId === restoreId) {
      // The re-attached client also missed the loading state that settled
      // before its router registered — replay it or the client's
      // isStreaming/running indicator stays false while the live session
      // keeps generating.
      this.emit(
        "loadingChange",
        {
          loading: entry.agent.isLoading,
          latestTotalTokens: entry.agent.latestTotalTokens,
        },
        entry.agent.sessionId,
      );
      return null;
    }
    await entry.agent.restoreSession(restoreId);
    return null;
  }

  /**
   * Current context-usage percentage of a session, or undefined when there is
   * nothing to report yet (no tokens) or the model exposes no limit. Rides the
   * `getMessages` reply so a client that attached long after the last token
   * change can still show the ring without a per-host cache.
   */
  private contextUsagePercentOf(agent: Agent): number | undefined {
    const tokens = agent.latestTotalTokens;
    const max = agent.getContextWindow();
    if (tokens > 0 && max > 0) {
      return ringPercentOf(tokens, max);
    }
    return undefined;
  }

  /**
   * All main sessions across every project directory of this host, newest
   * first (deduplicated by session id). Each entry carries the session's real
   * `workdir`, which is what a caller needs to resume it.
   */
  private async listAllSessions(): Promise<{ sessions: SessionMetadata[] }> {
    const sessions = await listAllSessions();
    return { sessions };
  }

  /**
   * Set a session's user-visible title. Works for any session on this host —
   * the target does not need to be the bound one, or even live.
   */
  private async renameSession(
    sessionId: string,
    workdir: string,
    title: string,
  ): Promise<void> {
    // A session this host is running keeps the title in memory and writes it
    // back at its next flush point (exit, compaction, resume, rewind), so a
    // file-only write here would be clobbered by the stale in-memory value.
    // Route through the agent; fall back to the file for sessions that are not
    // bound to this host's process.
    const bound = this.sessions.get(sessionId)?.agent;
    if (bound) {
      await bound.renameSession(title);
      return;
    }
    await setSessionCustomTitle(sessionId, workdir, title);
  }

  // ── Worktrees ──

  private async createWorktreeSession(params: {
    workdir: string;
    baseBranch?: string;
    name?: string;
  }): Promise<{
    name: string;
    path: string;
    branch: string;
    repoRoot: string;
    baseBranch: string;
    isNew: boolean;
    hookBased: boolean;
  }> {
    if (!params.workdir) {
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, "workdir is required");
    }
    const name = params.name?.trim() || generateRandomName();
    try {
      const session = await createWorktree(name, params.workdir, {
        baseBranch: params.baseBranch,
      });
      return {
        name: session.name,
        path: session.path,
        branch: session.branch,
        repoRoot: session.repoRoot,
        baseBranch: params.baseBranch ?? getDefaultRemoteBranch(params.workdir),
        isNew: session.isNew,
        hookBased: session.hookBased ?? false,
      };
    } catch (e) {
      throw new RpcError(PROTOCOL_INTERNAL_ERROR, (e as Error).message);
    }
  }

  /**
   * `removed` answers "is the directory gone", not "did we ask": removal is
   * best-effort and leaves the directory (and its branch) behind when git and
   * the fs fallback both fail — the one thing a caller may not do is print a
   * success line for that. Callers that ignore it are unaffected.
   */
  private async removeWorktreeSession(params: {
    path: string;
    branch: string;
    repoRoot: string;
    hookBased?: boolean;
  }): Promise<{ ok: true; removed: boolean }> {
    // Hook-based worktrees are owned by the WorktreeRemove hook; the git-root
    // containment check does not apply to them.
    if (!params.hookBased) {
      // Align with Claude Code v2.1.216+: refuse to remove a worktree whose
      // path is a symlink or resolves outside the repo root. Already-removed
      // (missing) paths pass validation so removal stays idempotent.
      try {
        validateWorktreeRemovalPath(params.path, params.repoRoot);
      } catch (e) {
        throw new RpcError(PROTOCOL_INTERNAL_ERROR, (e as Error).message);
      }
    }

    // removeWorktree is best-effort/idempotent: already-removed worktrees or
    // branches only log, never throw. Hook-based worktrees go through the
    // WorktreeRemove hook inside removeWorktree.
    const removed = await removeWorktree({
      name: "",
      path: params.path,
      branch: params.branch,
      repoRoot: params.repoRoot,
      hasUncommittedChanges: false,
      hasNewCommits: false,
      isNew: false,
      hookBased: params.hookBased,
    });
    return { ok: true, removed };
  }

  private async getSessionInfo(sessionId?: string): Promise<{
    sessionId: string;
    sessionCwd: string;
    worktreeBranch?: string;
    latestTotalTokens: number;
    permissionMode: PermissionMode;
    availableTools: string[];
    tasks: Task[];
    isCompacting: boolean;
    isCommandRunning: boolean;
    queuedMessages: QueuedMessage[];
    backgroundTasks: BackgroundTaskSummary[];
  }> {
    const entry = this.requireSession(sessionId);
    return {
      sessionId: entry.agent.sessionId,
      // The recorded creation workdir, not the live agent.currentWorkdir:
      // destroy --remove-worktree resolves the session's worktree from this
      // value, and it must not drift when the session cd'd out of the worktree.
      sessionCwd: entry.createdWorkdir,
      // Same reason one level down: the branch to delete is the one the
      // worktree was CREATED on, not the one it has checked out now.
      ...(entry.createdWorktreeBranch
        ? { worktreeBranch: entry.createdWorktreeBranch }
        : {}),
      latestTotalTokens: entry.agent.latestTotalTokens,
      permissionMode: entry.agent.getPermissionMode(),
      availableTools: entry.agent.getAvailableToolNames(),
      // The session-state family a client re-reads when it attaches: the todo
      // list — file-backed in the SDK, hence the await — plus compaction, command
      // running and the outbound queue, all read off the agent itself so the
      // reply is the current value, never a transition the client may have
      // missed.
      tasks: await entry.agent.getTasks(),
      isCompacting: entry.agent.isCompacting,
      isCommandRunning: entry.agent.isCommandRunning,
      queuedMessages: entry.agent.queuedMessages,
      // Background tasks join the family for the same reason the todo list is
      // here: the `/tasks` dialog opens on whatever the machine holds, and
      // `backgroundTasksChange` only reports *changes* — a task that started
      // before the client attached would otherwise be invisible until it finished.
      backgroundTasks: toBackgroundTaskSummaries(
        entry.agent.getBackgroundTasks(),
      ),
    };
  }

  // ── Messages ──

  private async sendMessage(
    params: {
      text: string;
      images?: UserImage[];
      force?: boolean;
    },
    sessionId?: string,
  ): Promise<null> {
    const entry = this.requireSession(sessionId);
    // Save prompt to history
    try {
      await PromptHistoryManager.addEntry(
        params.text,
        entry.agent.sessionId,
        {},
        entry.agent.currentWorkdir,
      );
    } catch {
      // Best-effort; don't block message sending on history save failure
    }
    if (params.force) {
      // "Send now" for one queued item: interrupt the running turn but keep the
      // rest of the queue — the host removes the picked item separately, and
      // everything it did not touch must still be delivered afterwards.
      //
      // `resumeQueue: false` because this call is itself the sender of the next
      // message: resuming the queue inside the abort would start the *next*
      // queued item's turn first and push the picked one to the tail. The abort
      // must be immediately followed by `sendMessage` with nothing awaited in
      // between — the abort resets the loading flag, which is the gate a queued
      // item waits behind (realhost smoke: with a history write between the
      // abort and the send, a `deleteQueuedMessageById` landing in that gap
      // started the remaining message immediately).
      entry.agent.abortMessage({ resumeQueue: false });
    }
    await entry.agent.sendMessage(
      params.text,
      this.persistDataUrlImages(params.images),
    );
    return null;
  }

  /**
   * Clients send pasted images as inline
   * data URLs — there is no local file behind them. Write each to a temp file
   * so the model gets a real path it can reference with tools (aligned with
   * Claude Code's `[Image source: <path>]` metadata), and **keep the data URL
   * as the image's value**: the bytes stay in the message block (and therefore
   * in memory and in the transcript), so any GUI can preview the picture
   * without asking its host for a file. Real paths pass through untouched; unparseable data URLs
   * pass through as-is and are skipped by the SDK rather than blocking the
   * message.
   */
  private persistDataUrlImages(images?: UserImage[]): UserImage[] | undefined {
    if (!images || images.length === 0) return images;
    return images.map((img) => {
      if (!img.path.startsWith("data:")) return img;
      const match = /^data:([^;,]+);base64,(.*)$/s.exec(img.path);
      if (!match) return img;
      try {
        const mimeType = match[1];
        const ext = mimeType.split("/")[1]?.replace("jpeg", "jpg") || "png";
        const filePath = join(
          tmpdir(),
          `lewis-image-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`,
        );
        writeFileSync(filePath, Buffer.from(match[2], "base64"));
        return { ...img, mimeType, filePath };
      } catch (error) {
        logger.warn("Failed to persist pasted image to temp file:", error);
        return img;
      }
    });
  }

  private async abortMessage(
    params: { clearQueue?: boolean; resumeQueue?: boolean } | undefined,
    sessionId?: string,
  ): Promise<null> {
    const entry = this.requireSession(sessionId);
    // 中断 = 这一轮作废，挂在它身上的待审批也一起作废，否则 listPendingPermissions
    // 里会一直留着一条没人会再答的请求。
    //
    // promise 也必须答掉：`toolManager.execute` 正 await 它，不 resolve 的话这次
    // 工具调用永远停在「跑着」，而回合的收尾（上下文落盘、turn 结束、队列续跑）
    // 全排在那个 await 之后 —— 中断看着生效了，会话却卡在半轮里。答案按「用户中止」
    // 给（`deny` + 那句取消文案），与点掉卡片同一语义，遥测照旧记成 user_abort。
    // 待审批记录的 `sessionId` 就是 `ctx.registeredSessionId`（= `agent.sessionId`），
    // 而 `sessions` 也按它做键 —— 走到这里的 `sessionId` 正是这个键。
    for (const [requestId, pending] of [...this.pendingPermissions]) {
      if (pending.sessionId !== sessionId) continue;
      this.pendingPermissions.delete(requestId);
      pending.resolve({
        behavior: "deny",
        message: OPERATION_CANCELLED_BY_USER,
      });
    }
    entry.agent.abortMessage(params);
    return null;
  }

  /**
   * Read a session's display messages.
   *
   * With no parameters this returns the whole list the agent holds, read once
   * and cached nowhere. The parameters pick one page instead:
   *
   * - `limit` — the newest `limit` messages (首屏；按单帧预算给 100).
   * - `before` — the page just above that id, read from the transcript
   *             (上翻取更早；压缩之前的历史走这条). Comes back with `hasMore`
   *             so the page knows when it reached the start of the session.
   * - `since` — everything appended after the given message id (catching up
   *             after a reconnect).
   *
   * `since` / `before` are positions, not version numbers: message ids are
   * stable, so a caller can name its last known message without the list
   * carrying a sequence number. The one failure that matters is the anchor
   * having been truncated away (rewind / clear) — there is no seq/version in
   * the store that could detect it otherwise — and that comes back as
   * `reset: true` (for `since`) or `anchorLost: true` (for `before`) so the
   * caller re-pulls / retries instead of guessing.
   *
   * Ids can repeat (old transcripts re-appended the preserved rounds at each
   * compact point), so anchors are resolved to their **last** occurrence:
   * "after `since`" means after the newest copy the caller could have seen.
   */
  private async getMessages(
    sessionId?: string,
    window?: MessageWindow,
  ): Promise<MessageWindowResult> {
    const entry = this.requireSession(sessionId);
    const contextUsagePercent = this.contextUsagePercentOf(entry.agent);

    // The validation lives in `messageWindow.ts` because the reconciliation
    // rules belong to the wire contract, not to this registry: every host must
    // answer identically.
    let normalized: MessageWindow | undefined;
    try {
      normalized = normalizeMessageWindow(window);
    } catch (err) {
      if (err instanceof InvalidMessageWindowError) {
        throw new RpcError(PROTOCOL_INVALID_PARAMS, err.message);
      }
      throw err;
    }
    // The totals ride along with the window: the list starts at the last
    // compaction, so this reply is the only place a host can learn the
    // thread's size and its first user message (the session-title fallback).
    const threadSummary = entry.agent.getThreadSummary();
    // Trimmed on the way out, never in the agent's own list: no UI renders tool
    // pictures, and the agent has to keep them for the next request. The trim is
    // copy-on-write, so a message with no picture keeps its identity.
    if (!normalized) {
      return {
        // `Agent.messages` already hands back a copy, so this reply is a
        // single-pass view for the host that asked once — do not copy again
        // (a long session makes this O(n) per call).
        messages: messagesForUi(entry.agent.messages),
        contextUsagePercent,
        threadSummary,
      };
    }
    const page = await entry.agent.getMessagePage(normalized);
    return {
      ...page,
      messages: messagesForUi(page.messages),
      contextUsagePercent,
      threadSummary,
    };
  }

  // ── Permissions ──

  /**
   * Park an approval until a client answers it (see `listPendingPermissions` /
   * the `permissionResponse` notification). A request outlives any single client
   * connection: that is what the daemon's attach semantics rest on.
   */
  private canUseTool(
    context: ToolPermissionContext,
    ctx: SessionContext,
  ): Promise<PermissionDecision> {
    const requestId = `perm_${++this.permissionCounter}`;
    return new Promise<PermissionDecision>((resolve) => {
      this.pendingPermissions.set(requestId, {
        resolve,
        sessionId: ctx.registeredSessionId,
        context,
      });
    });
  }

  /** Attach snapshot: re-surface approvals that are still pending after a
   * client disconnected (daemon mode). Responding to any listed requestId
   * resolves the in-process promise. */
  private listPendingPermissions(): {
    requests: Array<{
      requestId: string;
      sessionId?: string;
      context: ToolPermissionContext;
    }>;
  } {
    return {
      requests: [...this.pendingPermissions.entries()].map(
        ([requestId, entry]) => ({
          requestId,
          sessionId: entry.sessionId,
          context: entry.context,
        }),
      ),
    };
  }

  // ── Daemon session registry ──

  /** Daemon list: expose the in-memory session registry (live sessions only,
   * not disk-scanning). Registration order is preserved. The working directory
   * shown is the session's recorded creation workdir (stable identity), not the
   * live value that drifts with in-session `cd`.
   *
   * `hasRunningBackgroundWork` / `hasPendingMessages` are the other two halves of
   * the idle predicate `wait` / `status` share with `lewis -p` (print mode): a
   * session whose foreground turn has ended can still own a running background
   * bash task or subagent, and the last such task flips to `completed` before its
   * completion notification is enqueued for the main agent's follow-up turn —
   * reading only `isLoading` reports "done" in both cases. They are read from the
   * live agent here rather than tracked separately.
   *
   * The three label fields are additive (an older CLI simply ignores them) and
   * exist for hosts that list **this process's** sessions — the only ones they
   * can actually open — and cannot read the machine's disk, so the title
   * material and the ordering key have to come off the live agent rather than
   * from `listSessions`, which reads jsonl and would offer sessions that are not
   * loaded here. */
  private listDaemonSessions(): {
    sessions: Array<{
      sessionId: string;
      sessionCwd: string;
      isLoading: boolean;
      hasRunningBackgroundWork: boolean;
      hasPendingMessages: boolean;
      messageCount: number;
      /** User-set title; wins over `firstMessage` in the UI. */
      customTitle?: string;
      /** First real user message — the label when no custom title is set. */
      firstMessage?: string;
      /** Last display message's timestamp: the session list's ordering key. */
      lastActiveAt?: string;
      /**
       * The linked git worktree this session was created in, when it was.
       * Present only for worktree sessions — absent means "not a worktree, or
       * cannot tell", and a client reads it as "deleting this session will not
       * touch a worktree". Change counts are deliberately NOT here:
       * they cost git calls per row, and the list is rebuilt on every reconnect
       * / snapshot / page open.
       */
      worktree?: {
        path: string;
        branch: string;
        repoRoot: string;
        hookBased: boolean;
      };
    }>;
  } {
    return {
      sessions: [...this.sessions.entries()].map(([sessionId, entry]) => {
        const customTitle = entry.agent.customTitle;
        // Totals come from the agent's counters, not from `displayMessages`:
        // that is only the resident tail now, so its length and its first
        // message are no longer the thread's.
        const summary = entry.agent.getThreadSummary();
        const firstMessage = summary.firstUserText;
        const lastActiveAt = summary.lastActiveAt;
        // Derived from the creation workdir (not the live one) and fs-only —
        // see `deriveWorktreeInfo` for why this must not shell out to git.
        const worktree = deriveWorktreeInfo(entry.createdWorkdir);
        return {
          sessionId,
          sessionCwd: entry.createdWorkdir,
          isLoading: entry.agent.isLoading,
          hasRunningBackgroundWork: entry.agent.hasRunningBackgroundWork,
          hasPendingMessages: entry.agent.hasPendingMessages,
          messageCount: summary.messageCount,
          ...(customTitle ? { customTitle } : {}),
          ...(firstMessage ? { firstMessage } : {}),
          ...(lastActiveAt ? { lastActiveAt } : {}),
          ...(worktree ? { worktree } : {}),
        };
      }),
    };
  }

  /**
   * The agent callbacks the daemon protocol carries. Only the notifications a
   * daemon client actually reads are emitted here (see
   * `ServerNotificationMethod`); everything else a client needs it pulls over
   * an RPC (`getMessages`, `getSessionInfo`, `listDaemonSessions`).
   *
   * Streaming callbacks (`onAssistantContentUpdated`, `onToolBlockUpdated`)
   * go through `StreamNotificationCoalescer`: token-level chunks are merged
   * into ~100 ms frames, while non-streaming notifications flush pending
   * deltas first so wire order still matches callback order.
   */
  private createCallbacks(ctx: SessionContext): AgentCallbacks {
    const stream = new StreamNotificationCoalescer((method, params) => {
      this.emit(method, params, ctx.registeredSessionId);
    });
    ctx.streamNotifications = stream;
    return {
      onUserMessageAdded: () => {
        stream.flush();
        const msg = this.findLastUserMessage(ctx.agent);
        if (msg)
          this.emit(
            "userMessageAdded",
            { message: messageForUi(msg) },
            ctx.registeredSessionId,
          );
      },
      onAssistantMessageAdded: (messageId: string) => {
        stream.flush();
        const msg = ctx.agent?.messages.find((m) => m.id === messageId);
        if (msg)
          this.emit(
            "assistantMessageAdded",
            { message: messageForUi(msg) },
            ctx.registeredSessionId,
          );
      },
      onAssistantMessageDiscarded: (messageId: string) => {
        stream.discardAssistantMessage(messageId);
      },
      onAssistantContentUpdated: (params) => {
        stream.pushContent(params);
      },
      onToolBlockUpdated: (params) => {
        stream.pushToolBlock(params);
      },
      onNoticeAdded: (notice) => {
        stream.pushNotice(notice);
      },
      onLoadingChange: (loading: boolean) => {
        // A turn end must never overtake the text/tool frames it closes.
        stream.flush();
        this.emit(
          "loadingChange",
          wireShapes.loadingChange(loading, ctx.agent?.latestTotalTokens),
          ctx.registeredSessionId,
        );
      },
      onBackgroundTasksChange: (tasks: BackgroundTask[]) => {
        stream.flush();
        this.emit(
          "backgroundTasksChange",
          { tasks: toBackgroundTaskSummaries(tasks) },
          ctx.registeredSessionId,
        );
      },
      onSessionIdChange: (newSessionId: string) => {
        const oldSessionId = ctx.registeredSessionId;
        // Flush under the old envelope before the client learns the new id.
        stream.flush();
        // Emit with the OLD sessionId so the client's router can deliver it
        this.emit("sessionIdChange", { sessionId: newSessionId }, oldSessionId);
        // Update the sessions Map key atomically (single-threaded, no await)
        if (oldSessionId && oldSessionId !== newSessionId) {
          const entry = this.sessions.get(oldSessionId);
          if (entry) {
            this.sessions.delete(oldSessionId);
            this.sessions.set(newSessionId, entry);
          }
        }
        ctx.registeredSessionId = newSessionId;
      },
    };
  }

  private findLastUserMessage(agent?: Agent): Message | undefined {
    const userMessages = agent?.messages.filter((m) => m.role === "user") ?? [];
    return userMessages[userMessages.length - 1];
  }

  // ── Utils ─────────────────────────────────────────────────────

  /** The session entry a request addresses, or a protocol error naming what is
   * missing. */
  private requireSession(sessionId?: string): SessionEntry {
    if (!sessionId) {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        "sessionId is required for this request",
      );
    }
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw new RpcError(
        PROTOCOL_INTERNAL_ERROR,
        "Session not found: " + String(sessionId),
      );
    }
    return entry;
  }
}

// ── Error class for protocol errors ─────────────────────────────

export class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }

  toJsonRpcError(): JsonRpcError {
    return { code: this.code, message: this.message };
  }
}

/** Whether `path` exists and is a directory (a missing path simply answers false). */
async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Read the creation-time facts from a session transcript's metadata header —
 * the first line `{"type":"metadata","workdir":...,"createdAt":...,"gitBranch":...}`
 * the SDK writes once at session creation. The header is append-only, so it
 * records where the session was created even after the live working directory
 * drifted (in-session `cd`) or after a daemon restart re-anchored the agent at
 * a client's cwd, and its `gitBranch` records the branch that directory was on
 * at creation. Returns an empty object when the file is missing, legacy (no
 * header), or unreadable. Only the header line is read (transcripts can grow
 * large); a 4KiB read covers any realistic header.
 */
async function readTranscriptHeader(transcriptPath?: string): Promise<{
  workdir?: string;
  gitBranch?: string;
}> {
  if (!transcriptPath) return {};
  try {
    const handle = await open(transcriptPath, "r");
    try {
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead === 0) return {};
      const newline = buffer.indexOf(0x0a);
      const firstLine = buffer
        .subarray(0, newline === -1 ? bytesRead : newline)
        .toString("utf8");
      const header = JSON.parse(firstLine) as {
        type?: string;
        workdir?: unknown;
        gitBranch?: unknown;
      };
      if (header.type !== "metadata") return {};
      return {
        workdir:
          typeof header.workdir === "string" ? header.workdir : undefined,
        gitBranch:
          typeof header.gitBranch === "string" && header.gitBranch
            ? header.gitBranch
            : undefined,
      };
    } finally {
      await handle.close();
    }
  } catch {
    return {};
  }
}
