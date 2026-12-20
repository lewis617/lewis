/**
 * Payload trimming for everything this process sends **over the wire**.
 *
 * Tool images arrive as base64 on `ToolBlock.images` (Read on a picture, MCP
 * tools returning image content). No daemon client renders them — the CLI shows
 * a count — while one screenshot can be well over a megabyte of base64, far
 * past what a single frame should carry. So every message leaving this process
 * goes through here: notifications and `getMessages`.
 *
 * **The agent's own copy is untouched.** The SDK still holds the bytes, the
 * next request still sends them to the model, and the transcript on disk keeps
 * them. This is a wire cut, not a memory model: stripping `images` where the
 * SDK writes the block would break the next turn, so do not move it there.
 *
 * **User pasted images are different.** Their bytes live in the message block
 * so a client can preview them without asking anybody for a file — those go out
 * untouched; only tool-block bytes are cut.
 *
 * Copies are shallow and made only where the field is actually present — the
 * common message (no images) keeps its identity and costs nothing.
 */

import type {
  Message,
  ToolBlock,
  ToolBlockUpdateCallbackParams,
} from "../core/index.js";

/** A message whose tool blocks carry no image bytes. */
export function messageForUi(message: Message): Message {
  const { blocks } = message;
  if (!Array.isArray(blocks)) return message;
  const trimmed = blocks.map((block) =>
    block.type === "tool" && hasImages(block) ? withoutImages(block) : block,
  );
  const changed = trimmed.some((block, index) => block !== blocks[index]);
  return changed ? { ...message, blocks: trimmed } : message;
}

/** `messageForUi` over a page / list, preserving the array when nothing changed. */
export function messagesForUi(messages: Message[]): Message[] {
  const trimmed = messages.map(messageForUi);
  const changed = trimmed.some((message, index) => message !== messages[index]);
  return changed ? trimmed : messages;
}

/** A `toolBlockUpdated` frame whose block carries no image bytes. */
export function toolBlockUpdateForUi(
  params: ToolBlockUpdateCallbackParams,
): ToolBlockUpdateCallbackParams {
  if (!params.images || params.images.length === 0) return params;
  const { images, ...rest } = params;
  return rest;
}

function hasImages(block: ToolBlock): boolean {
  return Array.isArray(block.images) && block.images.length > 0;
}

function withoutImages(block: ToolBlock): ToolBlock {
  const { images, ...rest } = block;
  return rest;
}
