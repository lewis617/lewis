import type { AgentCallbacks } from "../core/index.js";
import type { ServerNotificationMethod } from "./protocol.js";
import { wireShapes } from "./wireShapes.js";

/**
 * Coalesces token-level streaming callbacks into bounded notification frames.
 *
 * Why throttle here: `onAssistantContentUpdated` fires once per model token
 * chunk (tens per second on a fast stream; a 2k-token answer is ~2k callbacks),
 * and `onToolBlockUpdated` fires once per argument chunk during tool-call
 * streaming. Sending one JSON-RPC frame per callback floods every attached
 * client and makes the socket write volume grow with token rate instead of
 * wall-clock time.
 *
 * Policy:
 * - Streaming deltas (assistant content chunks, tool `streaming` chunks) are
 *   buffered per message / tool block and flushed at most once per
 *   `STREAM_COALESCE_MS` (100 ms). A single session-wide timer flushes pending
 *   entries in arrival order. Estimated frame rate: at most ~10 streaming
 *   frames/s per pending message or tool block, regardless of token rate — a
 *   500-token reply spread over 2 s sends ~20 frames instead of ~500.
 * - Boundaries — content `stage:"end"`, tool `start`/`running`/`end`,
 *   notices, message discard, loading/session changes — flush pending deltas
 *   first and then emit immediately, so wire order matches callback order and
 *   a turn end never overtakes the text it closes.
 * - Tool `start`/`running`/`end` are one-shot snapshots (plus occasional
 *   `onShortResultUpdate` running updates), so they are not coalesced; only
 *   `streaming` frames are.
 * - A discarded message drops its still-pending deltas before the discard
 *   frame, so a streaming fallback cannot flush the half-message it voided.
 */
export const STREAM_COALESCE_MS = 100;

type StreamDelta = Parameters<
  NonNullable<AgentCallbacks["onAssistantContentUpdated"]>
>[0];
type ToolUpdate = Parameters<
  NonNullable<AgentCallbacks["onToolBlockUpdated"]>
>[0];
type NoticeUpdate = Parameters<
  NonNullable<AgentCallbacks["onNoticeAdded"]>
>[0];

type PendingContent = {
  kind: "content";
  messageId: string;
  chunk: string;
};

type PendingTool = {
  kind: "tool";
  messageId: string;
  params: ToolUpdate;
  chunk: string;
};

type PendingEntry = PendingContent | PendingTool;

export type StreamFrameEmitter = (
  method: ServerNotificationMethod,
  params: unknown,
) => void;

export class StreamNotificationCoalescer {
  private readonly pending = new Map<string, PendingEntry>();
  private timer: NodeJS.Timeout | undefined;
  private disposed = false;

  constructor(
    private readonly emitFrame: StreamFrameEmitter,
    private readonly intervalMs = STREAM_COALESCE_MS,
  ) {}

  pushContent(params: StreamDelta): void {
    if (this.disposed) return;
    if (params.stage === "end") {
      // Flush buffered tokens first, then close the block immediately.
      this.flush();
      this.emitFrame(
        "assistantContentUpdated",
        wireShapes.assistantContentUpdated(params),
      );
      return;
    }
    if (!params.chunk) return;
    const key = `content:${params.messageId}`;
    const existing = this.pending.get(key);
    if (existing?.kind === "content") {
      existing.chunk += params.chunk;
    } else {
      this.pending.set(key, {
        kind: "content",
        messageId: params.messageId,
        chunk: params.chunk,
      });
    }
    this.schedule();
  }

  pushToolBlock(params: ToolUpdate): void {
    if (this.disposed) return;
    if (params.stage === "streaming") {
      const chunk = params.parametersChunk ?? "";
      if (!chunk) return;
      const key = `tool:${params.messageId}:${params.id ?? ""}`;
      const existing = this.pending.get(key);
      if (existing?.kind === "tool") {
        existing.params = { ...existing.params, ...params };
        existing.chunk += chunk;
      } else {
        this.pending.set(key, {
          kind: "tool",
          messageId: params.messageId,
          params: { ...params },
          chunk,
        });
      }
      this.schedule();
      return;
    }
    this.flush();
    this.emitFrame("toolBlockUpdated", wireShapes.toolBlockUpdated(params));
  }

  pushNotice(notice: NoticeUpdate): void {
    if (this.disposed) return;
    this.flush();
    this.emitFrame("noticeAdded", wireShapes.noticeAdded(notice));
  }

  discardAssistantMessage(messageId: string): void {
    if (this.disposed) return;
    for (const [key, entry] of [...this.pending]) {
      if (entry.messageId === messageId) this.pending.delete(key);
    }
    this.flush();
    this.emitFrame(
      "assistantMessageDiscarded",
      wireShapes.assistantMessageDiscarded(messageId),
    );
  }

  /** Flush every pending streaming frame now, in arrival order. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.pending.size === 0) return;
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) this.emitPending(entry);
  }

  /** Drop pending frames and ignore future streaming callbacks for a torn-down session. */
  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending.clear();
  }

  private emitPending(entry: PendingEntry): void {
    if (entry.kind === "content") {
      this.emitFrame(
        "assistantContentUpdated",
        wireShapes.assistantContentUpdated({
          messageId: entry.messageId,
          chunk: entry.chunk,
          stage: "streaming",
        }),
      );
      return;
    }
    this.emitFrame(
      "toolBlockUpdated",
      wireShapes.toolBlockUpdated({
        ...entry.params,
        stage: "streaming",
        parametersChunk: entry.chunk,
      }),
    );
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, this.intervalMs);
    // A pending flush must not keep a process alive on shutdown.
    this.timer.unref?.();
  }
}
