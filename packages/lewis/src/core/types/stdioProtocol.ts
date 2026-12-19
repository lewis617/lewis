/**
 * The daemon's JSON-RPC method namespace.
 *
 * This file is the **single** declaration of it, and it is load-bearing rather
 * than documentation: `AgentBridge.handleRequest` / `NotificationEmitter` are
 * typed with these unions, so the two ends of the wire cannot drift apart
 * silently.
 *
 * Both directions are compiler-enforced:
 * - a method the bridge implements but the union lacks → the `case` does not
 *   typecheck against the switch's subject (and the `never` check in the
 *   bridge's `default:` branch fails too);
 * - a union member the bridge forgot to implement → the same `never` check
 *   fails;
 * - a typo at a call site → does not compile.
 *
 * JSON-RPC `method` arrives as an untrusted string at the transport boundary;
 * the cast happens exactly there and nowhere else.
 *
 * The surface is what `lewis daemon …` (`src/daemon/commands.ts`) actually
 * calls: sessions are created, attached, inspected, driven and destroyed over
 * the socket, and everything a client renders it pulls over an RPC.
 */

// ── Client → Server request methods ─────────────────────────────

export type RequestMethod =
  | "initialize"
  | "destroy"
  | "restoreSession"
  | "listAllSessions"
  | "renameSession"
  | "getSessionInfo"
  | "sendMessage"
  | "abortMessage"
  | "getMessages"
  // Permissions (daemon attach: re-surface pending approvals after reconnect)
  | "listPendingPermissions"
  // Daemon (global — list in-memory session registry, no session required)
  | "listDaemonSessions"
  // Daemon-level graceful exit (`lewis daemon stop` / `restart`). Answered only
  // when the transport registered `onShutdownRequest`.
  | "shutdown"
  // Git / worktree (global — no session required)
  | "createWorktree"
  | "removeWorktree";

// ── Client → Server notification methods ────────────────────────

export type ClientNotificationMethod = "permissionResponse";

// ── Server → Client notification methods ────────────────────────

/**
 * The notifications a daemon client listens to. Everything a client can
 * re-read in full it pulls over an RPC (`getMessages`, `getSessionInfo`);
 * what a pull cannot recover is pushed: a streaming delta grows a reply the
 * client already holds, and an error notice is appended *inside* the last
 * message — the `since` anchor is that very message, so a signal would return
 * nothing and the change would never arrive. A notification nobody reads is a
 * frame nobody wants, so this union stays limited to what bridge clients
 * actually consume.
 */
export type ServerNotificationMethod =
  /** A message was appended to the conversation (the client re-reads or renders it). */
  | "userMessageAdded"
  | "assistantMessageAdded"
  /**
   * A half-streamed assistant message was discarded (streaming fallback):
   * `{ messageId }`. Clients drop whatever they buffered for that message.
   */
  | "assistantMessageDiscarded"
  /**
   * A pure-delta text chunk: `{ messageId, chunk, stage }`. `stage: "end"`
   * closes the block. The daemon pushes each chunk directly as its own frame
   * (no coalescing), since a delta cannot be reconstructed by a pull RPC.
   */
  | "assistantContentUpdated"
  /**
   * A tool block changed: a `ToolBlockUpdateCallbackParams` pick. Streaming
   * frames carry only `parametersChunk` (and omit `parameters`); images are
   * cut on every stage.
   */
  | "toolBlockUpdated"
  /** A human-facing notice was appended: `{ level, content, scope? }`. */
  | "noticeAdded"
  /** Turn/streaming state: `{ loading, latestTotalTokens? }`. */
  | "loadingChange"
  /** Conversation compaction started or ended: `{ isCompacting }`. */
  | "compactionStateChange"
  /** Background tasks changed: `{ tasks }` (summaries, not the live objects). */
  | "backgroundTasksChange"
  /** The bound session's id moved: `{ sessionId }`. */
  | "sessionIdChange";
