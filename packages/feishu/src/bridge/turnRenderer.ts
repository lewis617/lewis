import { collapseWhitespace, formatToolLine, parseToolParameters } from "./render.js";
import type {
  AssistantContentUpdate,
  Message,
  MessageBlock,
  NoticeBlock,
  NoticeUpdate,
  TextBlock,
  ToolBlock,
  ToolBlockUpdate,
} from "./types.js";

type NoticeLevel = NoticeUpdate["level"];

// Matches the CLI's notice rendering (MessageBlockItem): errors read
// "Error: ...", warning/info are plain content lines with no prefix.
const NOTICE_PREFIX: Record<NoticeLevel, string> = {
  error: "Error: ",
  warning: "",
  info: "",
};

function normalizeNoticeLevel(level: unknown): NoticeLevel {
  return level === "warning" || level === "info" ? level : "error";
}

/**
 * Format one notice as a chat line (`Error: ` for errors, plain collapsed
 * content for warning/info — emoji-free, same wording as the CLI).
 * Returns `undefined` for a blank notice. Deliberately no dedupe: every notice
 * event is its own message.
 */
export function formatNotice(level: unknown, rawContent: unknown): string | undefined {
  const content = collapseWhitespace(
    typeof rawContent === "string" ? rawContent : "",
  );
  if (!content) return undefined;
  return `${NOTICE_PREFIX[normalizeNoticeLevel(level)]}${content}`;
}

function isToolBlockReady(block: ToolBlock, allowStreaming = false): boolean {
  const stage = block.stage ?? "end";
  if (stage === "streaming" && !allowStreaming) {
    // Streaming frames only carry parameter deltas: `compactParams` is
    // computed once the arguments are complete and rides on the next
    // authoritative frame (`running` / `end`, or non-streaming `start`).
    // Emitting as soon as the accumulated deltas happen to parse would print
    // the bare tool name (e.g. `**Skill**`) and never use that summary.
    return false;
  }
  const params = typeof block.parameters === "string" ? block.parameters : "";
  if (parseToolParameters(params)) return true;
  return stage === "running" || stage === "end";
}

function isToolBlock(block: MessageBlock): block is ToolBlock {
  return Boolean(block) && block.type === "tool";
}

function isTextBlock(block: MessageBlock): block is TextBlock {
  return Boolean(block) && block.type === "text";
}

function isNoticeBlock(block: MessageBlock): block is NoticeBlock {
  return Boolean(block) && block.type === "notice";
}

function cloneBlock(block: MessageBlock): MessageBlock {
  if (!block || typeof block !== "object") return block;
  return { ...block } as MessageBlock;
}

interface BufferSegment {
  messageId?: string;
  text: string;
}

/**
 * Turns one turn's incremental daemon notifications into outbound chat messages:
 * - assistant text deltas are buffered;
 * - a tool emits one line as soon as its arguments are authoritative, flushing
 *   any text buffered before it;
 * - any notice (info / warning / error, including abort artifacts) is emitted
 *   immediately, flushing any text buffered before it.
 *
 * The incremental methods mirror the daemon's streaming callbacks
 * (`assistantMessageAdded`, `assistantContentUpdated`, `toolBlockUpdated`,
 * `noticeAdded`, `assistantMessageDiscarded`). `apply(messages)` remains as a
 * snapshot path (reconciliation / tests) with the same rendering rules for
 * text and tools; notices are not deduped, so re-applying a snapshot repeats
 * any notice blocks it contains.
 */
export interface TurnRendererOptions {
  /**
   * Leave tool lines out of the emitted text: the process card carries them.
   * Any text buffered before the call is still flushed, and the call still
   * gates the blocks behind it (its readiness rules are unchanged).
   */
  omitToolLines?: boolean;
}

export class TurnRenderer {
  private readonly omitToolLines: boolean;
  private readonly messages = new Map<string, Message>();
  private readonly messageOrder: string[] = [];
  private readonly emittedTools = new Set<string>();
  private readonly textConsumed = new Map<string, number>();
  private readonly discardedMessages = new Set<string>();
  private bufferSegments: BufferSegment[] = [];
  private lastAssistantMessageId?: string;

  constructor(options: TurnRendererOptions = {}) {
    this.omitToolLines = options.omitToolLines === true;
  }

  /** Incremental: a new assistant message shell (or full non-streaming message). */
  onAssistantMessageAdded(message?: Message): string[] {
    if (!message || typeof message.id !== "string" || !message.id) return [];
    if (message.role && message.role !== "assistant") return [];
    const blocks = Array.isArray(message.blocks)
      ? message.blocks.map(cloneBlock)
      : [];
    const stored: Message = {
      id: message.id,
      role: "assistant",
      blocks,
      ...(message.timestamp === undefined
        ? {}
        : { timestamp: message.timestamp }),
    };
    if (this.discardedMessages.has(stored.id)) return [];
    const existing = this.messages.get(stored.id);
    if (!existing) {
      this.messages.set(stored.id, stored);
      this.messageOrder.push(stored.id);
    } else if (newMessageBlocks(existing).length === 0 && blocks.length > 0) {
      existing.blocks = blocks;
    }
    this.lastAssistantMessageId = stored.id;
    return this.render();
  }

  /** Incremental: append a text delta to the message's first text block. */
  onAssistantContentUpdated(params: AssistantContentUpdate): string[] {
    if (!params || typeof params.messageId !== "string" || !params.messageId) {
      return [];
    }
    if (this.discardedMessages.has(params.messageId)) return [];
    const message = this.ensureMessage(params.messageId);
    const blocks = newMessageBlocks(message);
    let textBlock = blocks.find((block): block is TextBlock =>
      isTextBlock(block),
    );
    if (params.chunk) {
      if (!textBlock) {
        textBlock = { type: "text", content: "", stage: "streaming" };
        blocks.push(textBlock);
      }
      textBlock.content = (textBlock.content ?? "") + params.chunk;
      textBlock.stage = "streaming";
    }
    if (params.stage === "end" && textBlock) textBlock.stage = "end";
    this.lastAssistantMessageId = params.messageId;
    return this.render();
  }

  /** Incremental: merge one tool-block update; streaming chunks accumulate. */
  onToolBlockUpdated(params: ToolBlockUpdate): string[] {
    if (!params || typeof params.messageId !== "string" || !params.messageId) {
      return [];
    }
    if (this.discardedMessages.has(params.messageId)) return [];
    const message = this.ensureMessage(params.messageId);
    const blocks = newMessageBlocks(message);
    let block = blocks.find(
      (item): item is ToolBlock =>
        isToolBlock(item) && item.id === params.id,
    );
    if (!block) {
      block = {
        type: "tool",
        id: params.id,
        name: params.name,
        parameters:
          params.parameters !== undefined
            ? params.parameters
            : (params.parametersChunk ?? ""),
        parametersChunk: params.parametersChunk,
        stage: params.stage ?? "start",
        result: params.result,
        success: params.success,
        error: params.error,
        shortResult: params.shortResult,
        startLineNumber: params.startLineNumber,
        compactParams: params.compactParams,
      };
      blocks.push(block);
    } else {
      if (params.stage !== "end" && block.stage === "end") {
        // `end` is terminal: a late `running` from onShortResultUpdate must not
        // reopen a finished block (same rule as the daemon's message model).
        return [];
      }
      if (params.parameters !== undefined) {
        block.parameters = params.parameters;
      } else if (params.parametersChunk !== undefined) {
        block.parameters = (block.parameters ?? "") + params.parametersChunk;
        block.parametersChunk = params.parametersChunk;
      }
      if (params.name !== undefined) block.name = params.name;
      if (params.stage !== undefined) block.stage = params.stage;
      if (params.result !== undefined) block.result = params.result;
      if (params.success !== undefined) block.success = params.success;
      if (params.error !== undefined) block.error = params.error;
      if (params.shortResult !== undefined) block.shortResult = params.shortResult;
      if (params.startLineNumber !== undefined) {
        block.startLineNumber = params.startLineNumber;
      }
      if (params.compactParams !== undefined) {
        block.compactParams = params.compactParams;
      }
    }
    this.lastAssistantMessageId = params.messageId;
    return this.render();
  }

  /**
   * The merged state of one tool block. A frame is not the block: progress
   * frames for a long call (a REPL script reporting in through
   * `onShortResultUpdate`) carry no `parameters`, while the block still holds
   * the arguments the call named itself with.
   */
  toolBlock(messageId: string, id: string): ToolBlock | undefined {
    const message = this.messages.get(messageId);
    if (!message) return undefined;
    return newMessageBlocks(message).find(
      (item): item is ToolBlock => isToolBlock(item) && item.id === id,
    );
  }

  /**
   * Incremental: emit a notice immediately, formatted by level. Any text
   * buffered before it is flushed into the same message so the chat keeps the
   * daemon's order. Every call with non-blank content produces a message —
   * repeated notices are sent again.
   */
  onNoticeAdded(notice: NoticeUpdate): string[] {
    if (!notice || typeof notice !== "object") return [];
    const outgoing: string[] = [];
    this.emitNotice(notice.level, notice.content, outgoing);
    return outgoing;
  }

  /**
   * Incremental: a half-streamed message was discarded (streaming fallback).
   * Drop its still-buffered text; notices were already emitted in real time
   * and cannot be retracted.
   */
  onAssistantMessageDiscarded(messageId: string): string[] {
    if (!messageId) return [];
    this.discardedMessages.add(messageId);
    const orderIndex = this.messageOrder.indexOf(messageId);
    if (orderIndex >= 0) this.messageOrder.splice(orderIndex, 1);
    this.messages.delete(messageId);
    for (const key of [...this.textConsumed.keys()]) {
      if (key.startsWith(`${messageId}:`)) this.textConsumed.delete(key);
    }
    this.bufferSegments = this.bufferSegments.filter(
      (segment) => segment.messageId !== messageId,
    );
    if (this.lastAssistantMessageId === messageId) {
      this.lastAssistantMessageId = this.messageOrder.at(-1);
    }
    return [];
  }

  /**
   * Snapshot path: apply cumulative `getMessages`-style messages. Text and
   * tool output stay idempotent across repeated snapshots, but notice blocks
   * are emitted every time they are seen (no dedupe).
   */
  apply(messages: Message[]): string[] {
    for (const message of messages) {
      if (
        !message ||
        message.role !== "assistant" ||
        !Array.isArray(message.blocks)
      ) {
        continue;
      }
      const existing = this.messages.get(message.id);
      if (!existing) {
        this.messages.set(message.id, message);
        this.messageOrder.push(message.id);
      } else if (existing !== message) {
        this.messages.set(message.id, message);
      }
      this.lastAssistantMessageId = message.id;
    }
    return this.render(true);
  }

  finish(options: { aborted?: boolean } = {}): string[] {
    if (options.aborted) {
      this.bufferSegments = [];
      return [];
    }
    const body = this.bufferText().trim();
    this.bufferSegments = [];
    return body ? [body] : [];
  }

  /**
   * Format one notice and push the message to send onto `outgoing`. Buffered
   * assistant text is emitted first in the same message (mirrors how tool
   * lines flush prior text). No dedupe: every notice is emitted.
   */
  private emitNotice(
    level: unknown,
    rawContent: unknown,
    outgoing: string[],
  ): void {
    const text = formatNotice(level, rawContent);
    if (!text) return;
    const existing = this.bufferText().trim();
    this.bufferSegments = [];
    outgoing.push(existing ? `${existing}\n\n${text}` : text);
  }

  private ensureMessage(messageId: string): Message {
    let message = this.messages.get(messageId);
    if (!message) {
      message = { id: messageId, role: "assistant", blocks: [] };
      this.messages.set(messageId, message);
      this.messageOrder.push(messageId);
    }
    if (!Array.isArray(message.blocks)) message.blocks = [];
    return message;
  }

  private appendBuffer(messageId: string, text: string): void {
    if (!text) return;
    const last = this.bufferSegments[this.bufferSegments.length - 1];
    if (last && last.messageId === messageId) {
      last.text += text;
    } else {
      this.bufferSegments.push({ messageId, text });
    }
  }

  private bufferText(): string {
    return this.bufferSegments.map((segment) => segment.text).join("");
  }

  /**
   * Snapshot rendering (`apply`) keeps the old readiness rule: a snapshot is
   * the whole state there is, so a parseable `streaming` block renders
   * instead of waiting for a follow-up frame that may never come.
   */
  private render(allowStreamingTool = false): string[] {
    const outgoing: string[] = [];
    for (const messageId of this.messageOrder) {
      const message = this.messages.get(messageId);
      if (
        !message ||
        message.role !== "assistant" ||
        !Array.isArray(message.blocks)
      ) {
        continue;
      }
      let blockedByTool = false;
      for (let index = 0; index < message.blocks.length; index += 1) {
        if (blockedByTool) break;
        const block = message.blocks[index];
        if (!block || typeof block !== "object") continue;
        if (isTextBlock(block)) {
          const content = typeof block.content === "string" ? block.content : "";
          if (!content) continue;
          const key = `${message.id}:${index}`;
          const consumed = this.textConsumed.get(key) ?? 0;
          if (content.length > consumed) {
            this.appendBuffer(message.id, content.slice(consumed));
            this.textConsumed.set(key, content.length);
          }
          continue;
        }
        if (isToolBlock(block)) {
          const key = block.id ? `tool-id:${block.id}` : `${message.id}:${index}`;
          if (this.emittedTools.has(key)) continue;
          if (!isToolBlockReady(block, allowStreamingTool)) {
            // Preserve ordering: later blocks wait until this tool has its args.
            blockedByTool = true;
            break;
          }
          this.emittedTools.add(key);
          const existing = this.bufferText().trim();
          this.bufferSegments = [];
          if (this.omitToolLines) {
            if (existing) outgoing.push(existing);
            continue;
          }
          const line = formatToolLine(
            block.name,
            typeof block.parameters === "string" ? block.parameters : undefined,
            block.compactParams,
          );
          const flushed = existing ? `${existing}\n\n${line}` : line;
          if (flushed) outgoing.push(flushed);
          continue;
        }
        if (isNoticeBlock(block)) {
          this.emitNotice(block.level, block.content, outgoing);
        }
      }
    }
    return outgoing;
  }
}

function newMessageBlocks(message: Message): MessageBlock[] {
  if (!Array.isArray(message.blocks)) message.blocks = [];
  return message.blocks;
}
