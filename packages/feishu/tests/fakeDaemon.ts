import type { BridgeDaemon } from "../src/bridge/chatBridge.js";
import type {
  Message,
  MessageBlock,
  NoticeUpdate,
  TextBlock,
  ToolBlockUpdate,
} from "../src/bridge/types.js";

export interface RecordedCall {
  method: string;
  params: unknown;
  sessionId?: string;
}

interface FakeSend {
  sessionId: string;
  text: string;
  images?: unknown;
  userMessageId: string;
  assistantMessageId: string;
}

interface FakeQueuedSend {
  text: string;
  images?: unknown;
}

interface FakeSession {
  messages: Message[];
  loading: boolean;
  /** Messages handed to a busy session: they wait for the running turn. */
  pending?: FakeQueuedSend[];
}

type NotificationHandler = (params: unknown, sessionId?: string) => void;
type RequestHandler = (params: unknown, sessionId?: string) => unknown;

/**
 * In-memory stand-in for the daemon transport. Default handlers mimic the
 * daemon's JSON-RPC surface closely enough for bridge tests; streaming output
 * is pushed through the same notifications the real daemon emits.
 */
export class FakeDaemon implements BridgeDaemon {
  readonly requests: RecordedCall[] = [];
  readonly emitted: RecordedCall[] = [];
  readonly sentNotifications: RecordedCall[] = [];
  readonly sessions = new Map<string, FakeSession>();
  readonly sends: FakeSend[] = [];
  pendingPermissions: Array<{
    requestId: string;
    sessionId?: string;
    context?: { toolName?: string };
  }> = [];

  private readonly notificationHandlers = new Map<string, Set<NotificationHandler>>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly requestOverrides = new Map<string, RequestHandler>();
  private readonly sendResolvers = new Map<string, Array<() => void>>();
  private sessionSeq = 0;
  private messageSeq = 0;

  override(method: string, handler: RequestHandler): void {
    this.requestOverrides.set(method, handler);
  }

  ensureConnected(): Promise<void> {
    return Promise.resolve();
  }

  onNotification(method: string, handler: NotificationHandler): void {
    let set = this.notificationHandlers.get(method);
    if (!set) {
      set = new Set();
      this.notificationHandlers.set(method, set);
    }
    set.add(handler);
  }

  onClosed(handler: () => void): void {
    this.closeHandlers.add(handler);
  }

  notify(method: string, params?: unknown, sessionId?: string): void {
    this.sentNotifications.push({ method, params, sessionId });
  }

  async request(method: string, params?: unknown, sessionId?: string): Promise<unknown> {
    this.requests.push({ method, params, sessionId });
    const override = this.requestOverrides.get(method);
    if (override) return await override(params, sessionId);
    switch (method) {
      case "initialize": {
        const p = (params ?? {}) as { restoreSessionId?: string };
        if (p.restoreSessionId) {
          if (this.sessions.has(p.restoreSessionId)) {
            return { sessionId: p.restoreSessionId };
          }
          throw new Error(`Session ${p.restoreSessionId} not found on disk`);
        }
        this.sessionSeq += 1;
        const id = `sess-${this.sessionSeq}`;
        this.sessions.set(id, { messages: [], loading: false });
        return { sessionId: id };
      }
      case "restoreSession": {
        const p = (params ?? {}) as { sessionId?: string };
        const target = sessionId ?? p.sessionId ?? "";
        const session = this.sessions.get(target);
        this.emit("loadingChange", { loading: Boolean(session?.loading) }, target);
        return null;
      }
      case "destroy":
        return null;
      case "getMessages": {
        const session = this.sessions.get(sessionId ?? "");
        const messages = session?.messages ?? [];
        const p = (params ?? {}) as { since?: string };
        if (p.since) {
          const index = messages.findIndex((m) => m.id === p.since);
          if (index < 0) return { messages: [], reset: true };
          return { messages: messages.slice(index + 1) };
        }
        return { messages };
      }
      case "listPendingPermissions":
        return { requests: this.pendingPermissions };
      case "sendMessage": {
        return await this.defaultSendMessage(params, sessionId);
      }
      case "abortMessage": {
        const sid = sessionId ?? "";
        this.resolvePendingSends(sid);
        this.setLoading(sid, false);
        return null;
      }
      default:
        return null;
    }
  }

  /** Fires a server->client notification. */
  emit(method: string, params?: unknown, sessionId?: string): void {
    this.emitted.push({ method, params, sessionId });
    for (const handler of [...(this.notificationHandlers.get(method) ?? [])]) {
      handler(params, sessionId);
    }
  }

  /** Simulates the daemon socket going away. */
  closeConnection(): void {
    for (const handler of [...this.closeHandlers]) handler();
  }

  addUserMessage(sessionId: string, text: string, options: { isMeta?: boolean } = {}): Message {
    this.messageSeq += 1;
    const message: Message = {
      id: `u-${this.messageSeq}`,
      role: "user",
      blocks: [{ type: "text", content: text }],
      timestamp: new Date().toISOString(),
      ...(options.isMeta ? { isMeta: true } : {}),
    };
    this.sessionOf(sessionId).messages.push(message);
    return message;
  }

  addAssistantMessage(sessionId: string, blocks: MessageBlock[]): Message {
    this.messageSeq += 1;
    const message: Message = {
      id: `a-${this.messageSeq}`,
      role: "assistant",
      blocks,
      timestamp: new Date().toISOString(),
    };
    this.sessionOf(sessionId).messages.push(message);
    return message;
  }

  /** Creates an assistant message in the transcript and announces it. */
  announceAssistantMessage(sessionId: string, blocks: MessageBlock[] = []): Message {
    const message = this.addAssistantMessage(sessionId, blocks);
    this.emit("assistantMessageAdded", { message }, sessionId);
    return message;
  }

  /** Pushes a streaming text delta for the last assistant message. */
  streamText(sessionId: string, chunk: string): Message {
    const message = this.lastAssistantMessage(sessionId);
    const blocks = message.blocks ?? (message.blocks = []);
    let text = blocks.find((block): block is TextBlock => block.type === "text");
    if (!text) {
      text = { type: "text", content: "", stage: "streaming" };
      blocks.push(text);
    }
    text.content = (text.content ?? "") + chunk;
    text.stage = "streaming";
    this.emit(
      "assistantContentUpdated",
      { messageId: message.id, chunk, stage: "streaming" },
      sessionId,
    );
    return message;
  }

  /** Emits the end-of-text marker for the last assistant message. */
  endAssistantText(sessionId: string): void {
    const message = this.lastAssistantMessage(sessionId);
    const text = message.blocks?.find(
      (block): block is TextBlock => block.type === "text",
    );
    if (text) text.stage = "end";
    this.emit(
      "assistantContentUpdated",
      { messageId: message.id, chunk: "", stage: "end" },
      sessionId,
    );
  }

  /** Pushes one `toolBlockUpdated` notification. */
  updateTool(
    sessionId: string,
    update: Omit<ToolBlockUpdate, "messageId"> & { messageId?: string },
  ): void {
    const messageId = update.messageId ?? this.lastAssistantMessage(sessionId).id;
    this.emit("toolBlockUpdated", { ...update, messageId }, sessionId);
  }

  /** Pushes one `noticeAdded` notification. */
  pushNotice(sessionId: string, notice: NoticeUpdate): void {
    this.emit("noticeAdded", notice, sessionId);
  }

  /** Discards an assistant message (streaming fallback). */
  discardAssistantMessage(sessionId: string, messageId?: string): string {
    const targetId = messageId ?? this.lastAssistantMessage(sessionId).id;
    const session = this.sessionOf(sessionId);
    const index = session.messages.findIndex((message) => message.id === targetId);
    if (index >= 0) session.messages.splice(index, 1);
    this.emit("assistantMessageDiscarded", { messageId: targetId }, sessionId);
    return targetId;
  }

  setLoading(sessionId: string, loading: boolean): void {
    this.sessionOf(sessionId).loading = loading;
    this.emit("loadingChange", { loading }, sessionId);
  }

  /**
   * Ends the running turn. If messages were queued while it ran, the daemon
   * opens the next turn for the first of them right away — exactly what the
   * real daemon does when its queue dispatches after a turn ends.
   */
  completeTurn(sessionId: string): void {
    this.setLoading(sessionId, false);
    this.resolvePendingSends(sessionId);
    const session = this.sessionOf(sessionId);
    const next = session.pending?.shift();
    if (next) this.startFakeTurn(sessionId, next);
  }

  /** Whether the session has messages waiting behind the running turn. */
  pendingSends(sessionId: string): FakeQueuedSend[] {
    return this.sessionOf(sessionId).pending ?? [];
  }

  sessionOf(sessionId: string): FakeSession {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { messages: [], loading: false };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  lastAssistantMessage(sessionId: string): Message {
    const messages = this.sessionOf(sessionId).messages;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "assistant") return messages[i] as Message;
    }
    return this.addAssistantMessage(sessionId, [{ type: "text", content: "" }]);
  }

  private async defaultSendMessage(params: unknown, sessionId?: string): Promise<null> {
    const sid = sessionId ?? "";
    const p = (params ?? {}) as { text: string; images?: unknown };
    const session = this.sessionOf(sid);
    if (session.loading) {
      // A busy session queues the message: the running turn is left alone and
      // the message waits in order for its own turn. The RPC resolves at once.
      session.pending = session.pending ?? [];
      session.pending.push({
        text: p.text,
        ...(p.images !== undefined ? { images: p.images } : {}),
      });
      return null;
    }
    return await this.startFakeTurn(sid, p);
  }

  /** Opens a turn on an idle session and stays unresolved until it ends. */
  private startFakeTurn(sid: string, p: FakeQueuedSend): Promise<null> {
    const userMessage = this.addUserMessage(sid, p.text);
    this.emit("userMessageAdded", { message: userMessage }, sid);
    this.setLoading(sid, true);
    const assistantMessage = this.addAssistantMessage(sid, [
      { type: "text", content: "", stage: "streaming" },
    ]);
    this.emit("assistantMessageAdded", { message: assistantMessage }, sid);
    this.sends.push({
      sessionId: sid,
      text: p.text,
      ...(p.images !== undefined ? { images: p.images } : {}),
      userMessageId: userMessage.id,
      assistantMessageId: assistantMessage.id,
    });
    return new Promise<null>((resolve) => {
      const resolvers = this.sendResolvers.get(sid) ?? [];
      resolvers.push(() => resolve(null));
      this.sendResolvers.set(sid, resolvers);
    });
  }

  private resolvePendingSends(sessionId: string): void {
    const resolvers = this.sendResolvers.get(sessionId) ?? [];
    this.sendResolvers.delete(sessionId);
    for (const resolve of resolvers) resolve();
  }
}

export function requestMethods(daemon: FakeDaemon): string[] {
  return daemon.requests.map((r) => r.method);
}

export async function waitForSends(
  chatMessages: string[],
  count: number,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (chatMessages.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(
    `Timed out waiting for ${count} chat message(s); got ${JSON.stringify(chatMessages)}`,
  );
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
