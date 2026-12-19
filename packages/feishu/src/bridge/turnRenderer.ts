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

// Artifacts the daemon may append to a transcript when a turn is aborted. They
// can land after the next user message because the bridge aborts and sends the
// replacement synchronously, so they must never surface as `❌` errors.
const CANCELLED_BY_USER_RE = /(?:^|\s)operation cancel?led by user$/i;
const WAS_ABORTED_RE = /was aborted$/i;

export function isAbortArtifact(content: string): boolean {
  return CANCELLED_BY_USER_RE.test(content) || WAS_ABORTED_RE.test(content);
}

function isToolBlockReady(block: ToolBlock): boolean {
  const stage = block.stage ?? "end";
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

interface ErrorNotice {
  messageId?: string;
  content: string;
}

/**
 * Turns one turn's incremental daemon notifications into outbound chat messages:
 * - assistant text deltas are buffered;
 * - a tool emits one line as soon as its arguments are authoritative, flushing
 *   any text buffered before it;
 * - error notices are collected and emitted as a single `❌ ...` message when
 *   the turn finishes.
 *
 * The incremental methods mirror the daemon's streaming callbacks
 * (`assistantMessageAdded`, `assistantContentUpdated`, `toolBlockUpdated`,
 * `noticeAdded`, `assistantMessageDiscarded`). `apply(messages)` remains as a
 * snapshot path (reconciliation / tests) with the same rendering rules, so
 * re-applying the same snapshot is idempotent.
 */
export class TurnRenderer {
  private readonly messages = new Map<string, Message>();
  private readonly messageOrder: string[] = [];
  private readonly emittedTools = new Set<string>();
  private readonly textConsumed = new Map<string, number>();
  private readonly errorNotices: ErrorNotice[] = [];
  private readonly seenNotices = new Set<string>();
  private readonly discardedMessages = new Set<string>();
  private bufferSegments: BufferSegment[] = [];
  private lastAssistantMessageId?: string;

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

  /** Incremental: collect error notices; emitted together when the turn ends. */
  onNoticeAdded(notice: NoticeUpdate): void {
    if (!notice || notice.level !== "error") return;
    const content = collapseWhitespace(
      typeof notice.content === "string" ? notice.content : "",
    );
    if (!content) return;
    if (isAbortArtifact(content)) return;
    if (this.seenNotices.has(content)) return;
    this.seenNotices.add(content);
    this.errorNotices.push({
      messageId: this.lastAssistantMessageId,
      content,
    });
  }

  /**
   * Incremental: a half-streamed message was discarded (streaming fallback).
   * Drop its still-buffered text and pending notices; already-sent chat output
   * cannot be retracted.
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
    for (let index = this.errorNotices.length - 1; index >= 0; index -= 1) {
      const notice = this.errorNotices[index];
      if (!notice || notice.messageId !== messageId) continue;
      this.errorNotices.splice(index, 1);
      this.seenNotices.delete(notice.content);
    }
    if (this.lastAssistantMessageId === messageId) {
      this.lastAssistantMessageId = this.messageOrder.at(-1);
    }
    return [];
  }

  /**
   * Snapshot path: apply cumulative `getMessages`-style messages. The daemon
   * normally pushes deltas, but the same rendering rules make this idempotent
   * when a client reconciles from a snapshot.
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
    return this.render();
  }

  finish(options: { aborted?: boolean } = {}): string[] {
    if (options.aborted) {
      this.bufferSegments = [];
      this.errorNotices.length = 0;
      return [];
    }
    const outgoing: string[] = [];
    const body = this.bufferText().trim();
    this.bufferSegments = [];
    if (body) outgoing.push(body);
    if (this.errorNotices.length > 0) {
      const detail = this.errorNotices
        .map((notice) => notice.content)
        .filter(Boolean)
        .join("\n");
      outgoing.push(`❌ ${detail || "执行出错"}`);
      this.errorNotices.length = 0;
    }
    return outgoing;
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

  private render(): string[] {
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
          if (!isToolBlockReady(block)) {
            // Preserve ordering: later blocks wait until this tool has its args.
            blockedByTool = true;
            break;
          }
          this.emittedTools.add(key);
          const line = formatToolLine(
            block.name,
            typeof block.parameters === "string" ? block.parameters : undefined,
          );
          const existing = this.bufferText().trim();
          const flushed = existing ? `${existing}\n\n${line}` : line;
          this.bufferSegments = [];
          if (flushed) outgoing.push(flushed);
          continue;
        }
        if (isNoticeBlock(block)) {
          if (block.level !== "error") continue;
          const content = collapseWhitespace(
            typeof block.content === "string" ? block.content : "",
          );
          if (!content) continue;
          if (isAbortArtifact(content)) continue;
          if (this.seenNotices.has(content)) continue;
          this.seenNotices.add(content);
          this.errorNotices.push({ messageId: message.id, content });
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
