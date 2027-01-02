import { DaemonClientError } from "@lewis617/lewis/host";
import { TurnRenderer, formatNotice } from "./turnRenderer.js";
import { BRIDGE_DISALLOWED_TOOLS } from "./toolPolicy.js";
import {
  ProcessCard,
  buildProcessCard,
  type CardToolInfo,
  type TurnCardJson,
} from "./turnCard.js";
import { collapseWhitespace } from "./render.js";
import type { SessionStore } from "./sessions.js";
import type {
  AssistantContentUpdate,
  AssistantMessageAddedParams,
  AssistantMessageDiscardedParams,
  CompactionStateUpdate,
  FileAttachment,
  ImageAttachment,
  IncomingUserMessage,
  ListPendingPermissionsResult,
  Message,
  NoticeUpdate,
  PendingPermissionRequest,
  ToolBlockUpdate,
} from "./types.js";

export type Logger = (...args: unknown[]) => void;

/**
 * Transport surface the bridge needs. Implemented by `createBridgeDaemon`
 * (`bridgeDaemon.ts`, wrapping the shared `LewisDaemonClient`) and by in-memory
 * fakes in tests; carries no Feishu SDK knowledge.
 */
export interface BridgeDaemon {
  ensureConnected(): Promise<void>;
  request(
    method: string,
    params?: unknown,
    sessionId?: string,
    options?: { timeoutMs?: number },
  ): Promise<unknown>;
  notify(method: string, params?: unknown, sessionId?: string): void;
  onNotification(
    method: string,
    handler: (params: unknown, sessionId?: string) => void,
  ): void;
  onClosed(handler: () => void): void;
}

/** MCP server entry forwarded to daemon `initialize` (`mcpServers`). */
export interface ChatMcpServerConfig {
  type: "http" | "sse" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  alwaysLoad?: boolean;
}

export interface ChatBridgeOptions {
  daemon: BridgeDaemon;
  sessions: SessionStore;
  /** Channel adapter: send a text reply to one chat. */
  send: (chatId: string, text: string) => Promise<void>;
  /**
   * Channel adapter: send one interactive card, resolving to its message id.
   * Given together with `updateCard`, the tool calls between two assistant
   * texts share one card: it shows the latest tool plus elapsed time while they
   * run and is patched to the tool count once the text goes out.
   */
  sendCard?: (chatId: string, card: TurnCardJson) => Promise<string | undefined>;
  /** Channel adapter: replace a card message's content in place. */
  updateCard?: (messageId: string, card: TurnCardJson) => Promise<void>;
  /** Card heartbeat: how often an open card is rewritten (default 1000ms). */
  cardUpdateIntervalMs?: number;
  workdir: string;
  /**
   * Per-chat MCP servers passed to daemon `initialize` (both fresh sessions
   * and restores). Used to bind chat-scoped tools such as `sendFile` to the
   * chat without the model having to know its chat id. Empty/undefined omits
   * the field from `initialize`.
   */
  mcpServersForChat?: (
    chatId: string,
  ) => Record<string, ChatMcpServerConfig> | undefined;
  permissionMode?: string;
  entrypoint?: string;
  /**
   * Tools removed from every session the bridge opens (`disallowedTools` on
   * daemon `initialize`). Defaults to {@link BRIDGE_DISALLOWED_TOOLS}: the
   * interaction-requiring tools a chat session cannot serve.
   */
  disallowedTools?: string[];
  /**
   * Optional hard wall-clock cap on a whole turn (0 = disabled, the default).
   * Long tasks are not interrupted by wall clock; daemon liveness probing is
   * what detects a dead/hung daemon instead.
   */
  turnTimeoutMs?: number;
  /** How often an active turn probes daemon liveness (0 disables probing). */
  livenessProbeIntervalMs?: number;
  /** How long one liveness probe may take before it counts as a failure. */
  livenessProbeTimeoutMs?: number;
  /** Consecutive failed probes before the daemon is declared unresponsive. */
  livenessProbeMaxFailures?: number;
  logger?: Logger;
}

/** Default liveness probe cadence for an active turn. */
export const DEFAULT_LIVENESS_PROBE_INTERVAL_MS = 30_000;
/** Default per-probe timeout. */
export const DEFAULT_LIVENESS_PROBE_TIMEOUT_MS = 10_000;
/** Default consecutive probe failures that declare the daemon unresponsive. */
export const DEFAULT_LIVENESS_PROBE_MAX_FAILURES = 3;
/** Default card heartbeat: one refresh per second. */
export const DEFAULT_CARD_UPDATE_INTERVAL_MS = 1000;

/**
 * Lightweight, side-effect-free RPC used as the liveness probe: answered from
 * the daemon's in-memory pending-permission map, requires no session, and is
 * already part of the protocol this bridge depends on (so no daemon change and
 * older daemons that answer with a JSON-RPC error still prove liveness).
 */
const LIVENESS_PROBE_METHOD = "listPendingPermissions";

interface Turn {
  id: number;
  chatId: string;
  sessionId: string;
  /**
   * True for a turn the daemon started on its own (a background-task wake-up),
   * with no user message behind it: no sendMessage, no "no result" fallback.
   */
  auto: boolean;
  userMessageId?: string;
  /** Assistant message ids announced for this turn; filters stale frames. */
  assistantMessageIds: Set<string>;
  startedAt: number;
  aborted: boolean;
  finishing: boolean;
  finished: boolean;
  renderer: TurnRenderer;
  sendChain: Promise<void>;
  sentAnything: boolean;
  /** The process card currently open for this turn; absent between segments. */
  card?: OpenCard;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  livenessTimer?: ReturnType<typeof setInterval>;
  livenessFailures: number;
  livenessProbing: boolean;
  permissionTimers: Array<ReturnType<typeof setTimeout>>;
  deniedPermissions: Set<string>;
}

/** One process card while the tools of a segment are still running. */
interface OpenCard {
  state: ProcessCard;
  /** Set once the card message exists; every later write patches it. */
  messageId?: string;
  /** Serialized payload the channel accepted last, so repeats are skipped. */
  lastContent?: string;
  tick?: ReturnType<typeof setInterval>;
  /** The channel refused a write: stop updating, settle as a text summary. */
  failed: boolean;
}

interface ChatState {
  chatId: string;
  sessionId?: string;
  attached: boolean;
  loading: boolean;
  activeTurn?: Turn;
  /** Messages from this chat not yet handed to the daemon, in arrival order. */
  inbox: IncomingUserMessage[];
  draining: boolean;
}

/**
 * A turn still taking output: not ended, not aborted, and not winding down.
 *
 * `finishing` matters now that a queued message opens the next turn right
 * after the current one: `endTurn` awaits the outgoing send chain, and the
 * daemon's next turn can announce its assistant message during that await. A
 * finishing turn must not swallow that output — it has already produced its
 * own — so it stops counting as the turn output belongs to, and the next
 * notification opens the new turn instead.
 */
function turnIsLive(turn: Turn | undefined): turn is Turn {
  return Boolean(turn && !turn.finished && !turn.aborted && !turn.finishing);
}

/**
 * A tool's `running` notification is emitted just before the tool starts
 * executing, while some tools (e.g. Bash, after sandbox setup) reach their
 * permission gate a little later. Check immediately and then a few bounded
 * retries — this is not a turn-output poll, and it stops once the turn ends.
 */
const PERMISSION_CHECK_DELAYS_MS = [0, 250, 1000, 3000] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function preview(text: string): string {
  const flat = collapseWhitespace(text);
  return flat.length > 80 ? flat.slice(0, 80) + "…" : flat;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeIncomingMessage(
  message: IncomingUserMessage,
): IncomingUserMessage | undefined {
  const text = typeof message?.text === "string" ? message.text.trim() : "";
  const images: ImageAttachment[] = [];
  for (const image of Array.isArray(message?.images) ? message.images : []) {
    if (!image || !nonEmpty(image.path)) continue;
    images.push({
      path: image.path,
      mimeType: nonEmpty(image.mimeType) ? image.mimeType.trim() : "image/png",
    });
  }
  const files: FileAttachment[] = [];
  for (const file of Array.isArray(message?.files) ? message.files : []) {
    if (!file || !nonEmpty(file.path)) continue;
    files.push({
      path: file.path,
      ...(nonEmpty(file.name) ? { name: file.name } : {}),
      ...(nonEmpty(file.mimeType) ? { mimeType: file.mimeType } : {}),
    });
  }
  if (!text && images.length === 0 && files.length === 0) return undefined;
  return {
    text,
    ...(images.length > 0 ? { images } : {}),
    ...(files.length > 0 ? { files } : {}),
  };
}

function composeTurnText(message: IncomingUserMessage): string {
  const parts: string[] = [];
  const text = message.text.trim();
  if (text) parts.push(text);
  const fileLines = (message.files ?? []).map((file) => `附件: ${file.path}`);
  if (fileLines.length > 0) parts.push(fileLines.join("\n"));
  return parts.join("\n\n");
}

function buildSendParams(
  message: IncomingUserMessage,
): Record<string, unknown> {
  const params: Record<string, unknown> = { text: composeTurnText(message) };
  const images = (message.images ?? []).map((image) => ({
    path: image.path,
    mimeType: image.mimeType,
  }));
  if (images.length > 0) params.images = images;
  return params;
}

function previewIncoming(message: IncomingUserMessage): string {
  const text = preview(message.text);
  const extras: string[] = [];
  if (message.images?.length) extras.push(`images=${message.images.length}`);
  if (message.files?.length) extras.push(`files=${message.files.length}`);
  return [text, ...extras].filter(Boolean).join(" ");
}

/**
 * Platform-agnostic chat bridge: maps chats to daemon sessions, runs one turn
 * at a time per chat, streams rendered output back to the channel from daemon
 * notifications, and queues every message that arrives mid-turn — in arrival
 * order, never aborting the running turn: the daemon folds a plain prompt into
 * the running turn and starts the next turn for anything else.
 */
export class ChatBridge {
  private readonly options: ChatBridgeOptions;
  private readonly log: Logger;
  private readonly turnTimeoutMs: number;
  private readonly livenessProbeIntervalMs: number;
  private readonly livenessProbeTimeoutMs: number;
  private readonly livenessProbeMaxFailures: number;
  private readonly permissionMode: string;
  private readonly entrypoint: string;
  private readonly disallowedTools: string[];
  private readonly cardUpdateIntervalMs: number;
  private readonly chats = new Map<string, ChatState>();
  private readonly sessionToChat = new Map<string, string>();
  private turnCounter = 0;
  private stopped = false;

  constructor(options: ChatBridgeOptions) {
    this.options = options;
    this.log = options.logger ?? (() => {});
    this.turnTimeoutMs = options.turnTimeoutMs ?? 0;
    this.livenessProbeIntervalMs =
      options.livenessProbeIntervalMs ?? DEFAULT_LIVENESS_PROBE_INTERVAL_MS;
    this.livenessProbeTimeoutMs =
      options.livenessProbeTimeoutMs ?? DEFAULT_LIVENESS_PROBE_TIMEOUT_MS;
    this.livenessProbeMaxFailures =
      options.livenessProbeMaxFailures ?? DEFAULT_LIVENESS_PROBE_MAX_FAILURES;
    this.permissionMode = options.permissionMode ?? "bypassPermissions";
    this.entrypoint = options.entrypoint ?? "cli";
    this.disallowedTools =
      options.disallowedTools ?? BRIDGE_DISALLOWED_TOOLS;
    this.cardUpdateIntervalMs =
      options.cardUpdateIntervalMs ?? DEFAULT_CARD_UPDATE_INTERVAL_MS;

    const daemon = options.daemon;
    daemon.onNotification("userMessageAdded", (params, sessionId) =>
      this.onUserMessageAdded(params, sessionId),
    );
    daemon.onNotification("assistantMessageAdded", (params, sessionId) =>
      this.onAssistantMessageAdded(params, sessionId),
    );
    daemon.onNotification("assistantMessageDiscarded", (params, sessionId) =>
      this.onAssistantMessageDiscarded(params, sessionId),
    );
    daemon.onNotification("assistantContentUpdated", (params, sessionId) =>
      this.onAssistantContentUpdated(params, sessionId),
    );
    daemon.onNotification("toolBlockUpdated", (params, sessionId) =>
      this.onToolBlockUpdated(params, sessionId),
    );
    daemon.onNotification("noticeAdded", (params, sessionId) =>
      this.onNoticeAdded(params, sessionId),
    );
    daemon.onNotification("loadingChange", (params, sessionId) =>
      this.onLoadingChange(params, sessionId),
    );
    daemon.onNotification("compactionStateChange", (params, sessionId) =>
      this.onCompactionStateChange(params, sessionId),
    );
    daemon.onNotification("sessionIdChange", (params, sessionId) =>
      this.onSessionIdChange(params, sessionId),
    );
    daemon.onClosed(() => this.onDaemonClosed());
  }

  /** A chat is busy while a turn is active or queued text is being dispatched. */
  isBusy(chatId: string): boolean {
    const state = this.chats.get(chatId);
    if (!state) return false;
    return Boolean(
      state.draining ||
        state.inbox.length > 0 ||
        (state.activeTurn && !state.activeTurn.finished),
    );
  }

  /** Backwards-compatible text-only intake; delegates to handleIncomingMessage. */
  handleIncomingText(chatId: string, text: string): void {
    this.handleIncomingMessage(chatId, { text });
  }

  /**
   * Queued intake: every message is kept, in arrival order, attachments
   * included, and handed to the daemon in that order. A message arriving while
   * the session is busy never replaces another one and never aborts the
   * running turn.
   */
  handleIncomingMessage(
    chatId: string,
    message: IncomingUserMessage,
  ): void {
    if (this.stopped) return;
    const normalized = normalizeIncomingMessage(message);
    if (!normalized) return;
    const state = this.getChat(chatId);
    state.inbox.push(normalized);
    this.log("incoming", chatId, previewIncoming(normalized));
    if (!state.draining) void this.drainPending(state);
  }

  /** Stop timers and drop in-flight turns without sending anything further. */
  stop(): void {
    this.stopped = true;
    for (const state of this.chats.values()) {
      state.inbox = [];
      const turn = state.activeTurn;
      if (turn) this.abortTurn(turn);
      state.activeTurn = undefined;
    }
  }

  private getChat(chatId: string): ChatState {
    let state = this.chats.get(chatId);
    if (!state) {
      state = {
        chatId,
        attached: false,
        loading: false,
        inbox: [],
        draining: false,
      };
      this.chats.set(chatId, state);
    }
    return state;
  }

  private async drainPending(state: ChatState): Promise<void> {
    if (state.draining) return;
    state.draining = true;
    try {
      while (state.inbox.length > 0) {
        const message = state.inbox.shift();
        if (!message) continue;
        let sessionId: string;
        try {
          sessionId = await this.ensureSession(state);
        } catch (error) {
          this.log("session attach failed", state.chatId, errorMessage(error));
          await this.sendSafe(state.chatId, `无法连接 lewis：${errorMessage(error)}`);
          continue;
        }
        // Nothing is aborted and nothing is merged: a message that arrives
        // while a turn is running is handed to the daemon's queue in order. A
        // plain prompt folds into the running turn (its output renders inside
        // that turn); a slash/bang command waits for the turn to end, and the
        // turn the daemon opens for it afterwards is rendered by the
        // loadingChange path like any other run.
        if (this.sessionBusy(state)) {
          this.sendQueuedMessage(state, sessionId, message);
          continue;
        }
        this.startTurn(state, message, sessionId);
      }
    } finally {
      state.draining = false;
      if (state.inbox.length > 0 && !this.stopped) {
        void this.drainPending(state);
      }
    }
  }

  /** Whether the daemon is running a turn on this chat (or about to). */
  private sessionBusy(state: ChatState): boolean {
    if (state.loading) return true;
    const turn = state.activeTurn;
    return Boolean(turn && !turn.finished && !turn.aborted);
  }

  /**
   * Hand a message to a busy session's daemon queue. No Turn is opened for it:
   * the output belongs to the running turn (a folded prompt renders inside it)
   * or to the turn the daemon opens after that one ends, which
   * `outputTurnForSession` / `onLoadingChange` pick up as an auto turn.
   */
  private sendQueuedMessage(
    state: ChatState,
    sessionId: string,
    message: IncomingUserMessage,
    retries = 0,
  ): void {
    this.options.daemon
      .request("sendMessage", buildSendParams(message), sessionId)
      .then(
        () => undefined,
        (error: unknown) => {
          if (this.stopped) return;
          const failureMessage = errorMessage(error);
          if (retries === 0 && /Session not found/i.test(failureMessage)) {
            state.attached = false;
            void (async () => {
              try {
                const newSessionId = await this.ensureSession(state);
                this.sendQueuedMessage(state, newSessionId, message, retries + 1);
              } catch (retryError) {
                await this.sendSafe(
                  state.chatId,
                  `lewis 发送失败：${errorMessage(retryError)}`,
                );
              }
            })();
            return;
          }
          this.log("queued send failed", state.chatId, failureMessage);
          void this.sendSafe(
            state.chatId,
            `lewis 发送失败：${failureMessage}`,
          );
        },
      );
  }

  private async ensureSession(state: ChatState): Promise<string> {
    if (state.attached && state.sessionId) return state.sessionId;
    await this.options.daemon.ensureConnected();
    const stored = this.options.sessions.get(state.chatId)?.sessionId;
    let sessionId: string | undefined;
    if (stored) {
      sessionId = await this.tryRestoreSession(state, stored);
    }
    if (!sessionId) {
      const init = (await this.options.daemon.request("initialize", {
        workdir: this.options.workdir,
        permissionMode: this.permissionMode,
        entrypoint: this.entrypoint,
        disallowedTools: this.disallowedTools,
        ...this.mcpServersParams(state.chatId),
      })) as { sessionId?: unknown } | undefined;
      const freshId = typeof init?.sessionId === "string" ? init.sessionId : "";
      if (!freshId) throw new Error("initialize did not return a sessionId");
      sessionId = freshId;
      this.bindSession(state, sessionId);
      this.log("new session", state.chatId, sessionId);
    }
    this.persistSession(state);
    return sessionId;
  }

  private async tryRestoreSession(
    state: ChatState,
    storedSessionId: string,
  ): Promise<string | undefined> {
    const daemon = this.options.daemon;
    let init: { sessionId?: unknown } | undefined;
    try {
      init = (await daemon.request("initialize", {
        workdir: this.options.workdir,
        restoreSessionId: storedSessionId,
        permissionMode: this.permissionMode,
        entrypoint: this.entrypoint,
        disallowedTools: this.disallowedTools,
        ...this.mcpServersParams(state.chatId),
      })) as { sessionId?: unknown } | undefined;
    } catch (error) {
      this.log(
        "session restore failed, starting a fresh session",
        state.chatId,
        storedSessionId,
        errorMessage(error),
      );
      return undefined;
    }
    const sessionId = typeof init?.sessionId === "string" ? init.sessionId : "";
    if (!sessionId) return undefined;
    if (sessionId !== storedSessionId) {
      // initialize did not attach the requested transcript; discard whatever it
      // created and fall through to the explicit fresh-session path.
      await daemon.request("destroy", undefined, sessionId).catch((error) => {
        this.log("discard session failed", errorMessage(error));
      });
      return undefined;
    }
    this.bindSession(state, sessionId);
    try {
      // Replays loadingChange for a live session that is still mid-turn.
      await daemon.request("restoreSession", { sessionId: storedSessionId }, sessionId);
    } catch (error) {
      this.log("restoreSession replay failed", errorMessage(error));
    }
    this.log("restored session", state.chatId, sessionId);
    return sessionId;
  }

  private mcpServersParams(
    chatId: string,
  ): { mcpServers?: Record<string, ChatMcpServerConfig> } {
    const servers = this.options.mcpServersForChat?.(chatId);
    if (!servers || Object.keys(servers).length === 0) return {};
    return { mcpServers: servers };
  }

  private bindSession(state: ChatState, sessionId: string): void {
    if (state.sessionId && state.sessionId !== sessionId) {
      this.sessionToChat.delete(state.sessionId);
    }
    this.sessionToChat.set(sessionId, state.chatId);
    state.sessionId = sessionId;
    state.attached = true;
  }

  private persistSession(state: ChatState): void {
    if (!state.sessionId) return;
    try {
      this.options.sessions.set(state.chatId, state.sessionId);
    } catch (error) {
      this.log("persist session failed", state.chatId, errorMessage(error));
    }
  }

  private beginTurn(
    state: ChatState,
    sessionId: string,
    options: { auto: boolean },
  ): Turn {
    this.turnCounter += 1;
    const turn: Turn = {
      id: this.turnCounter,
      chatId: state.chatId,
      sessionId,
      auto: options.auto,
      assistantMessageIds: new Set(),
      startedAt: Date.now(),
      aborted: false,
      finishing: false,
      finished: false,
      renderer: new TurnRenderer({ omitToolLines: this.cardEnabled }),
      sendChain: Promise.resolve(),
      sentAnything: false,
      livenessFailures: 0,
      livenessProbing: false,
      permissionTimers: [],
      deniedPermissions: new Set(),
    };
    state.activeTurn = turn;
    // Every turn opens a card right away, tools or not: the first heartbeat tick
    // turns it into `正在思考 · 用时 Ns`, and a run without tool calls settles
    // as `思考完成 · 用时 Ns`.
    if (this.cardEnabled && !this.stopped) this.startCard(turn);
    this.log(
      "turn start",
      state.chatId,
      `session=${sessionId}`,
      options.auto ? "auto=true" : "user",
    );
    if (this.turnTimeoutMs > 0) {
      turn.timeoutTimer = setTimeout(() => {
        void this.onTurnTimeout(turn);
      }, this.turnTimeoutMs);
    }
    this.startLivenessProbe(turn);
    return turn;
  }

  private startTurn(
    state: ChatState,
    message: IncomingUserMessage,
    sessionId: string,
  ): void {
    const turn = this.beginTurn(state, sessionId, { auto: false });
    this.sendTurnRequest(state, turn, message, 0);
  }

  /**
   * Open a turn for a daemon-initiated run with no chat message behind it (e.g.
   * a background-task wake-up): the notifications that follow render and end
   * exactly like a normal turn, so the output still reaches the chat.
   */
  private startAutoTurn(state: ChatState, sessionId: string): Turn {
    return this.beginTurn(state, sessionId, { auto: true });
  }

  private sendTurnRequest(
    state: ChatState,
    turn: Turn,
    message: IncomingUserMessage,
    retries: number,
  ): void {
    const params = buildSendParams(message);
    this.options.daemon.request("sendMessage", params, turn.sessionId).then(
      () => {
        if (turn.finished || turn.aborted || this.stopped) return;
        // Notifications normally end the turn via loadingChange(false); this is
        // only a safety net if the RPC resolved after the turn went idle.
        if (!state.loading) void this.endTurn(turn);
      },
      (error: unknown) => {
        if (turn.finished || turn.aborted || this.stopped) return;
        const failureMessage = errorMessage(error);
        if (retries === 0 && /Session not found/i.test(failureMessage)) {
          state.attached = false;
          void (async () => {
            try {
              const newSessionId = await this.ensureSession(state);
              turn.sessionId = newSessionId;
              this.sendTurnRequest(state, turn, message, retries + 1);
            } catch (retryError) {
              await this.endTurn(turn, {
                errorText: `lewis 发送失败：${errorMessage(retryError)}`,
              });
            }
          })();
          return;
        }
        void this.endTurn(turn, {
          errorText: `lewis 发送失败：${failureMessage}`,
        });
      },
    );
  }

  private abortTurn(turn: Turn): void {
    if (turn.finished) return;
    turn.aborted = true;
    turn.finished = true;
    this.clearTurnTimers(turn);
    // Drop any still-buffered partial text; notices were already emitted in
    // real time and never sit in the renderer's buffer.
    turn.renderer.finish({ aborted: true });
    // The process card is already in the chat: close it out instead of leaving
    // a running line behind.
    this.settleCard(turn, { aborted: true });
    this.log("turn aborted", turn.chatId, `turn=${turn.id}`);
  }

  private clearTurnTimers(turn: Turn): void {
    if (turn.timeoutTimer) {
      clearTimeout(turn.timeoutTimer);
      turn.timeoutTimer = undefined;
    }
    if (turn.livenessTimer) {
      clearInterval(turn.livenessTimer);
      turn.livenessTimer = undefined;
    }
    for (const timer of turn.permissionTimers) clearTimeout(timer);
    turn.permissionTimers = [];
  }

  private startLivenessProbe(turn: Turn): void {
    if (this.livenessProbeIntervalMs <= 0 || this.stopped) return;
    const timer = setInterval(() => {
      void this.probeDaemon(turn);
    }, this.livenessProbeIntervalMs);
    timer.unref?.();
    turn.livenessTimer = timer;
  }

  /**
   * Probe the daemon while the turn is active. A healthy daemon resets the
   * failure streak no matter how long the turn runs; only consecutive
   * timeouts/transport failures declare it hung. An RPC error response proves
   * the process is alive and responsive (e.g. an older daemon answering
   * -32601 to the probe method), so it also resets the streak.
   */
  private async probeDaemon(turn: Turn): Promise<void> {
    if (
      turn.finished ||
      turn.aborted ||
      this.stopped ||
      turn.livenessProbing
    ) {
      return;
    }
    turn.livenessProbing = true;
    try {
      await this.requestWithTimeout(
        LIVENESS_PROBE_METHOD,
        undefined,
        undefined,
        this.livenessProbeTimeoutMs,
      );
      turn.livenessFailures = 0;
    } catch (error) {
      if (error instanceof DaemonClientError) {
        // The daemon answered with a JSON-RPC error; it is alive.
        turn.livenessFailures = 0;
        return;
      }
      turn.livenessFailures += 1;
      this.log(
        "daemon liveness probe failed",
        turn.chatId,
        `session=${turn.sessionId}`,
        `${turn.livenessFailures}/${this.livenessProbeMaxFailures}`,
        errorMessage(error),
      );
      if (
        turn.livenessFailures >= this.livenessProbeMaxFailures &&
        !turn.finished &&
        !turn.aborted &&
        !this.stopped
      ) {
        await this.onDaemonUnresponsive(turn);
      }
    } finally {
      turn.livenessProbing = false;
    }
  }

  private async onDaemonUnresponsive(turn: Turn): Promise<void> {
    if (turn.finished || turn.aborted || this.stopped) return;
    this.log("daemon unresponsive", turn.chatId, `session=${turn.sessionId}`);
    // Start ending the turn first so an abort's loadingChange(false) cannot
    // race in and finalize the turn with the default no-result message.
    const ending = this.endTurn(turn, {
      errorText: "与 lewis daemon 失去响应，本回合已终止",
      dropPartial: true,
    });
    void this.options.daemon
      .request("abortMessage", undefined, turn.sessionId, {
        timeoutMs: this.livenessProbeTimeoutMs,
      })
      .catch((error: unknown) => {
        this.log("abortMessage after liveness failure failed", errorMessage(error));
      });
    await ending;
  }

  private requestWithTimeout(
    method: string,
    params: unknown,
    sessionId: string | undefined,
    timeoutMs: number,
  ): Promise<unknown> {
    const request = this.options.daemon.request(method, params, sessionId, {
      timeoutMs,
    });
    if (timeoutMs <= 0) return request;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`daemon request timed out after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      request.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  private async onTurnTimeout(turn: Turn): Promise<void> {
    if (turn.finished || turn.aborted) return;
    this.log("turn timeout", turn.chatId, `session=${turn.sessionId}`);
    const seconds = Math.round(this.turnTimeoutMs / 1000);
    // Start ending the turn first so the abort's loadingChange(false) cannot
    // race in and finalize the turn with the default no-result message.
    const ending = this.endTurn(turn, {
      errorText: `lewis 超时（${seconds} 秒），已中断`,
      dropPartial: true,
    });
    // Plain abort (queue resumes): a message queued behind this turn is a real
    // message the user sent, so it is delivered once the turn is gone.
    void this.options.daemon
      .request("abortMessage", undefined, turn.sessionId)
      .catch((error: unknown) => {
        this.log("abortMessage after timeout failed", errorMessage(error));
      });
    await ending;
  }

  private chatForSession(sessionId?: string): ChatState | undefined {
    if (!sessionId) return undefined;
    const chatId = this.sessionToChat.get(sessionId);
    return chatId ? this.chats.get(chatId) : undefined;
  }

  /**
   * Turn that should receive this session's assistant output: the active turn,
   * or a fresh auto turn when the daemon is loading the session without one
   * (a background-task wake-up). Undefined while the chat is idle, mid-attach,
   * or the session id does not match the chat's current binding.
   */
  private outputTurnForSession(sessionId?: string): Turn | undefined {
    if (!sessionId) return undefined;
    const state = this.chatForSession(sessionId);
    if (!state) return undefined;
    const turn = state.activeTurn;
    if (turnIsLive(turn)) return turn;
    // Mid-attach (e.g. the replay of a still-loading restored session) must not
    // spawn an auto turn: the chat's own message is about to start its turn.
    if (!state.loading || state.draining) return undefined;
    if (state.sessionId !== sessionId) return undefined;
    return this.startAutoTurn(state, sessionId);
  }

  private onUserMessageAdded(params: unknown, sessionId?: string): void {
    if (this.stopped) return;
    const state = this.chatForSession(sessionId);
    const turn = state?.activeTurn;
    if (!state || !turnIsLive(turn)) return;
    const message = (params as { message?: Message } | undefined)?.message;
    if (!message || message.role !== "user" || message.isMeta) return;
    if (turn.userMessageId) return;
    turn.userMessageId = message.id;
  }

  private onAssistantMessageAdded(params: unknown, sessionId?: string): void {
    if (this.stopped) return;
    const turn = this.outputTurnForSession(sessionId);
    if (!turn) return;
    const message = (params as AssistantMessageAddedParams | undefined)?.message;
    if (
      !message ||
      message.role !== "assistant" ||
      typeof message.id !== "string" ||
      !message.id
    ) {
      return;
    }
    turn.assistantMessageIds.add(message.id);
    const outgoing = turn.renderer.onAssistantMessageAdded(message);
    if (outgoing.length > 0) this.queueOutgoing(turn, outgoing);
    // A full (non-streaming) message carries its tool blocks itself; the
    // incremental path reports them through toolBlockUpdated instead.
    const blocks = Array.isArray(message.blocks) ? message.blocks : [];
    blocks.forEach((block, index) => {
      if (!block || typeof block !== "object" || block.type !== "tool") return;
      const tool = block as ToolBlockUpdate;
      const key =
        typeof tool.id === "string" && tool.id
          ? `tool-id:${tool.id}`
          : `${message.id}:${index}`;
      this.noteTool(turn, key, tool);
    });
  }

  private onAssistantMessageDiscarded(
    params: unknown,
    sessionId?: string,
  ): void {
    if (this.stopped) return;
    const turn = this.outputTurnForSession(sessionId);
    if (!turn) return;
    const messageId = (params as AssistantMessageDiscardedParams | undefined)
      ?.messageId;
    if (typeof messageId !== "string" || !messageId) return;
    if (!turn.assistantMessageIds.has(messageId)) return;
    turn.assistantMessageIds.delete(messageId);
    const outgoing = turn.renderer.onAssistantMessageDiscarded(messageId);
    if (outgoing.length > 0) this.queueOutgoing(turn, outgoing);
  }

  private onAssistantContentUpdated(
    params: unknown,
    sessionId?: string,
  ): void {
    if (this.stopped) return;
    const turn = this.outputTurnForSession(sessionId);
    if (!turn) return;
    const update = params as Partial<AssistantContentUpdate> | undefined;
    if (
      !update ||
      typeof update.messageId !== "string" ||
      typeof update.chunk !== "string"
    ) {
      return;
    }
    if (!turn.assistantMessageIds.has(update.messageId)) return;
    const outgoing = turn.renderer.onAssistantContentUpdated({
      messageId: update.messageId,
      chunk: update.chunk,
      stage: update.stage === "end" ? "end" : "streaming",
    });
    if (outgoing.length > 0) this.queueOutgoing(turn, outgoing);
  }

  private onToolBlockUpdated(params: unknown, sessionId?: string): void {
    if (this.stopped) return;
    const turn = this.outputTurnForSession(sessionId);
    if (!turn) return;
    const update = params as Partial<ToolBlockUpdate> | undefined;
    if (!update || typeof update.id !== "string") return;
    if (typeof update.messageId !== "string") return;
    if (!turn.assistantMessageIds.has(update.messageId)) return;
    const outgoing = turn.renderer.onToolBlockUpdated(
      update as ToolBlockUpdate,
    );
    if (outgoing.length > 0) this.queueOutgoing(turn, outgoing);
    // After the text flush: any text this call flushed belongs above the card
    // the call opens. The card reads the merged block, not this frame: a
    // progress frame carries no `parameters`, and the card line still needs
    // the description the call named itself with.
    const block = turn.renderer.toolBlock(
      update.messageId,
      update.id,
    );
    this.noteTool(turn, `tool-id:${update.id}`, block ?? (update as ToolBlockUpdate));
    if (update.stage === "running") this.schedulePermissionChecks(turn);
  }

  private onNoticeAdded(params: unknown, sessionId?: string): void {
    if (this.stopped) return;
    const notice = params as NoticeUpdate | undefined;
    if (!notice || typeof notice !== "object") return;
    const state = this.chatForSession(sessionId);
    if (!state) return;
    const turn = state.activeTurn;
    if (turnIsLive(turn)) {
      const outgoing = turn.renderer.onNoticeAdded(notice);
      if (outgoing.length > 0) {
        // Notices are real-time user-facing events: an abort must not suppress
        // one that was queued just before the turn was aborted.
        this.queueOutgoing(turn, outgoing, { surviveAbort: true });
      }
      return;
    }
    // Late notice for an ended or aborted turn (e.g. the daemon's abort notice
    // arriving after the bridge already ended the turn on timeout/liveness
    // failure). With no turn buffering text there is nothing to flush; format
    // and send directly.
    const text = formatNotice(notice.level, notice.content);
    if (text) void this.sendSafe(state.chatId, text);
  }

  private onCompactionStateChange(params: unknown, sessionId?: string): void {
    if (this.stopped) return;
    const state = this.chatForSession(sessionId);
    if (!state) return;
    const update = params as Partial<CompactionStateUpdate> | undefined;
    if (typeof update?.isCompacting !== "boolean") return;
    const text = update.isCompacting ? "开始压缩" : "压缩结束";
    const turn = state.activeTurn;
    if (turn && !turn.finished && !turn.aborted) {
      // Inside a turn the card carries compaction in the line before the clock;
      // the heartbeat patches it on its next tick like any other change.
      if (this.cardEnabled && !this.stopped && turn.card) {
        turn.card.state.setLine(update.isCompacting ? "压缩中" : undefined);
        return;
      }
      this.queueOutgoing(turn, [text]);
      return;
    }
    void this.sendSafe(state.chatId, text);
  }

  private onLoadingChange(params: unknown, sessionId?: string): void {
    if (this.stopped) return;
    const state = this.chatForSession(sessionId);
    if (!state) return;
    const loading = Boolean((params as { loading?: unknown } | undefined)?.loading);
    state.loading = loading;
    const turn = state.activeTurn;
    const active = turnIsLive(turn);
    if (loading) {
      // The daemon started a run on its own (e.g. a background task woke the
      // session): open an auto turn so its output is not dropped.
      if (!active && !state.draining && sessionId && state.sessionId === sessionId) {
        this.startAutoTurn(state, sessionId);
      }
      return;
    }
    if (!active || !turn) return;
    if (turn.auto || turn.userMessageId) {
      // For a user turn, no userMessageId yet means the stale loadingChange(false)
      // emitted by an aborted turn before our replacement message was registered.
      void this.endTurn(turn);
    }
  }

  private onSessionIdChange(params: unknown, sessionId?: string): void {
    if (this.stopped) return;
    const next = (params as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof next !== "string" || !next || !sessionId || next === sessionId) return;
    const state = this.chatForSession(sessionId);
    if (!state) return;
    this.sessionToChat.delete(sessionId);
    this.sessionToChat.set(next, state.chatId);
    state.sessionId = next;
    if (state.activeTurn && state.activeTurn.sessionId === sessionId) {
      state.activeTurn.sessionId = next;
    }
    this.persistSession(state);
    this.log("session id changed", state.chatId, sessionId, "->", next);
  }

  private onDaemonClosed(): void {
    if (this.stopped) return;
    this.log("daemon connection closed");
    for (const state of this.chats.values()) {
      state.attached = false;
      state.loading = false;
      const turn = state.activeTurn;
      if (turn && !turn.finished && !turn.aborted) {
        void this.endTurn(turn, {
          errorText: "与 lewis daemon 的连接已断开，本回合已终止",
        });
      }
    }
  }

  private schedulePermissionChecks(turn: Turn): void {
    if (turn.finished || turn.aborted || this.stopped) return;
    // Restart the short ladder around the newest tool call: a turn running many
    // tools stays covered, while an idle/ended turn carries no timers.
    for (const timer of turn.permissionTimers) clearTimeout(timer);
    turn.permissionTimers = [];
    for (const delay of PERMISSION_CHECK_DELAYS_MS) {
      if (delay === 0) {
        void this.checkPendingPermissions(turn);
        continue;
      }
      const timer = setTimeout(() => {
        turn.permissionTimers = turn.permissionTimers.filter(
          (item) => item !== timer,
        );
        if (turn.finished || turn.aborted || this.stopped) return;
        void this.checkPendingPermissions(turn);
      }, delay);
      timer.unref?.();
      turn.permissionTimers.push(timer);
    }
  }

  private async checkPendingPermissions(turn: Turn): Promise<void> {
    if (turn.finished || turn.aborted || this.stopped) return;
    // Under bypassPermissions no request should ever be parked; still check so
    // an unexpected one is denied and surfaced instead of hanging the turn.
    let result: ListPendingPermissionsResult | undefined;
    try {
      result = (await this.options.daemon.request("listPendingPermissions")) as
        | ListPendingPermissionsResult
        | undefined;
    } catch {
      return;
    }
    if (turn.finished || turn.aborted || this.stopped) return;
    const requests: PendingPermissionRequest[] = result?.requests ?? [];
    for (const request of requests) {
      if (!request?.requestId) continue;
      if (!request.sessionId || request.sessionId !== turn.sessionId) continue;
      if (turn.deniedPermissions.has(request.requestId)) continue;
      turn.deniedPermissions.add(request.requestId);
      const toolName =
        typeof request.context?.toolName === "string" && request.context.toolName
          ? request.context.toolName
          : "工具";
      try {
        this.options.daemon.notify(
          "permissionResponse",
          {
            requestId: request.requestId,
            decision: {
              behavior: "deny",
              message: `飞书桥不提供人工审批，已自动拒绝 ${toolName}。如需自动执行请使用 bypassPermissions 模式。`,
            },
          },
          turn.sessionId,
        );
      } catch (error) {
        this.log("permissionResponse failed", errorMessage(error));
      }
      this.log("auto-denied permission request", request.requestId, toolName);
      this.queueOutgoing(turn, [
        `⚠️ 已自动拒绝权限请求：${toolName}（飞书桥不提供人工审批）`,
      ]);
    }
  }

  /** Card mode needs both halves of the card API from the channel adapter. */
  private get cardEnabled(): boolean {
    return Boolean(this.options.sendCard && this.options.updateCard);
  }

  /** Feed one tool-block snapshot into the open card, opening one if needed. */
  private noteTool(turn: Turn, key: string, tool: CardToolInfo): void {
    if (!this.cardEnabled || this.stopped) return;
    if (turn.finished || turn.aborted) return;
    const card = turn.card ?? this.startCard(turn);
    card.state.noteTool(key, tool);
  }

  /**
   * Open a card for the run starting now (the turn itself, or the next tool run
   * after an assistant text). Nothing is written here: the heartbeat is the
   * only writer, its first tick creates the message and later ones patch it, so
   * a new tool or a moving elapsed time lands on the next tick (and a payload
   * that did not change is skipped before it hits the channel). A run that
   * carries a tool and settles before the first tick sends the settled card
   * straight away instead.
   */
  private startCard(turn: Turn): OpenCard {
    if (turn.card) return turn.card;
    const card: OpenCard = {
      state: new ProcessCard(Date.now()),
      failed: false,
    };
    turn.card = card;
    const tick = setInterval(() => {
      if (this.stopped || card.failed || turn.card !== card) return;
      this.queueCardWrite(turn, card, () => card.state.runningText(Date.now()));
    }, this.cardUpdateIntervalMs);
    tick.unref?.();
    card.tick = tick;
    return card;
  }

  private clearCardHeartbeat(card: OpenCard): void {
    if (card.tick) {
      clearInterval(card.tick);
      card.tick = undefined;
    }
  }

  /** Card writes ride the turn's send chain, so they never overlap a text send. */
  private queueCardWrite(
    turn: Turn,
    card: OpenCard,
    text: () => string,
  ): void {
    turn.sendChain = turn.sendChain.then(() =>
      this.writeCard(turn, card, text()),
    );
  }

  /**
   * Write one card payload. `final` marks the settled write: when the channel
   * refuses the card (now or on an earlier write), the summary is sent as a
   * plain chat message instead of being lost.
   */
  private async writeCard(
    turn: Turn,
    card: OpenCard,
    text: string,
    final = false,
  ): Promise<void> {
    if (this.stopped) return;
    const sendCard = this.options.sendCard;
    const updateCard = this.options.updateCard;
    if (!sendCard || !updateCard) return;
    if (card.failed) {
      if (final) await this.sendSafe(turn.chatId, text);
      return;
    }
    const payload = buildProcessCard(text);
    const content = JSON.stringify(payload);
    if (card.messageId !== undefined && card.lastContent === content) return;
    try {
      if (card.messageId === undefined) {
        const messageId = await sendCard(turn.chatId, payload);
        if (!messageId) throw new Error("sendCard 未返回 message_id");
        card.messageId = messageId;
      } else {
        await updateCard(card.messageId, payload);
      }
      card.lastContent = content;
    } catch (error) {
      card.failed = true;
      this.clearCardHeartbeat(card);
      this.log("card write failed", turn.chatId, errorMessage(error));
      if (final) await this.sendSafe(turn.chatId, text);
    }
  }

  /**
   * Close the open card: patch it to the settled line (tool count plus total
   * time) and stop the heartbeat. The next tool call opens a fresh card.
   */
  private settleCard(turn: Turn, options: { aborted?: boolean } = {}): void {
    const card = turn.card;
    if (!card) return;
    turn.card = undefined;
    this.clearCardHeartbeat(card);
    // A run that neither reached the chat nor called a tool (over before the
    // first tick) has nothing to settle: opening a card now would only add a
    // message the user never saw running.
    if (card.messageId === undefined && card.state.toolCount === 0) return;
    const text = card.state.settledText(Date.now(), options.aborted === true);
    turn.sendChain = turn.sendChain.then(() =>
      this.writeCard(turn, card, text, true),
    );
  }

  private queueOutgoing(
    turn: Turn,
    texts: string[],
    options: { surviveAbort?: boolean } = {},
  ): void {
    const surviveAbort = options.surviveAbort === true;
    for (const raw of texts) {
      const text = raw?.trim();
      if (!text) continue;
      if (this.stopped) break;
      if (turn.aborted && !surviveAbort) break;
      // The card carries the tools that came before this text: settle it first
      // so it lands above the message.
      this.settleCard(turn);
      turn.sentAnything = true;
      turn.sendChain = turn.sendChain.then(async () => {
        if (this.stopped) return;
        if (turn.aborted && !surviveAbort) return;
        await this.sendSafe(turn.chatId, text);
      });
    }
  }

  private async sendSafe(chatId: string, text: string): Promise<void> {
    if (this.stopped) return;
    try {
      await this.options.send(chatId, text);
    } catch (error) {
      this.log("send failed", chatId, errorMessage(error));
    }
  }

  private async endTurn(
    turn: Turn,
    options: { errorText?: string; dropPartial?: boolean } = {},
  ): Promise<void> {
    if (turn.finishing || turn.finished) return;
    turn.finishing = true;
    this.clearTurnTimers(turn);
    try {
      if (!turn.aborted && !this.stopped) {
        const tail = turn.renderer.finish({
          aborted: options.dropPartial === true,
        });
        this.queueOutgoing(turn, tail);
        // No trailing text to carry it: the card still has to be closed out.
        this.settleCard(turn);
        if (options.errorText) this.queueOutgoing(turn, [options.errorText]);
        await turn.sendChain;
        if (!turn.sentAnything && !turn.auto) {
          // An auto turn that said nothing needs no "no result" noise.
          this.queueOutgoing(turn, ["lewis 没有返回结果"]);
          await turn.sendChain;
        }
      }
      await turn.sendChain;
    } finally {
      turn.finished = true;
      turn.finishing = false;
      const state = this.chats.get(turn.chatId);
      if (state) {
        if (state.activeTurn === turn) state.activeTurn = undefined;
        if (state.sessionId && !this.stopped) this.persistSession(state);
      }
    }
  }
}
