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
 * The notifications a daemon client listens to. Everything else a client needs
 * it pulls — a notification nobody reads is a frame nobody wants.
 */
export type ServerNotificationMethod =
  /** A message was appended to the conversation (the client re-reads or renders it). */
  | "userMessageAdded"
  | "assistantMessageAdded"
  /** Turn/streaming state: `{ loading, latestTotalTokens? }`. */
  | "loadingChange"
  /** Background tasks changed: `{ tasks }` (summaries, not the live objects). */
  | "backgroundTasksChange"
  /** The bound session's id moved: `{ sessionId }`. */
  | "sessionIdChange";
