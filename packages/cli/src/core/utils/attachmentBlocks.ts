/**
 * Attachment block helpers: creation, runtime validation, transcript
 * sanitization and structured dedupe keys.
 *
 * Kept dependency-free (types + logger only) so transcript parsing and message
 * storage can validate attachments without pulling in every renderer.
 */
import { randomUUID } from "node:crypto";
import type {
  AttachmentBlock,
  AttachmentDraft,
  AttachmentKind,
  Message,
  MessageBlock,
} from "../types/messaging.js";
import { logger } from "./globalLogger.js";

export const ATTACHMENT_RENDER_VERSION = 1;

export function createAttachmentBlock(
  kind: AttachmentKind,
  payload: unknown,
  rendered: string,
  options: { attachmentId?: string; renderVersion?: number } = {},
): AttachmentBlock {
  return {
    type: "attachment",
    attachmentId: options.attachmentId ?? `att-${randomUUID()}`,
    kind,
    payload,
    rendered,
    renderVersion: options.renderVersion ?? ATTACHMENT_RENDER_VERSION,
  };
}

export function createAttachmentMessage(
  draft: AttachmentDraft,
  options: { id?: string; attachmentId?: string } = {},
): Message {
  return {
    id: options.id ?? `msg-${randomUUID()}`,
    role: "user",
    blocks: [
      createAttachmentBlock(draft.kind, draft.payload, draft.rendered, {
        attachmentId: options.attachmentId,
      }),
    ],
    timestamp: new Date().toISOString(),
    isMeta: true,
  };
}

export function isAttachmentBlock(
  block: MessageBlock | unknown,
  kind?: AttachmentKind,
): block is AttachmentBlock {
  if (!block || typeof block !== "object") return false;
  const candidate = block as Partial<AttachmentBlock>;
  if (candidate.type !== "attachment") return false;
  if (typeof candidate.kind !== "string" || candidate.kind.length === 0) {
    return false;
  }
  if (kind !== undefined && candidate.kind !== kind) return false;
  return true;
}

function isJsonSerializable(value: unknown): boolean {
  if (value === undefined) return false;
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
}

/**
 * A transcript attachment is usable only when identity, kind, rendered text and
 * a JSON-serializable payload are all present. Anything else is dropped at
 * load time instead of producing an empty or crashing request later.
 */
export function isValidAttachmentBlock(
  block: unknown,
): block is AttachmentBlock {
  if (!block || typeof block !== "object") return false;
  const candidate = block as Partial<AttachmentBlock>;
  if (candidate.type !== "attachment") return false;
  if (
    typeof candidate.attachmentId !== "string" ||
    candidate.attachmentId.length === 0
  ) {
    return false;
  }
  if (typeof candidate.kind !== "string" || candidate.kind.length === 0) {
    return false;
  }
  if (typeof candidate.rendered !== "string") return false;
  if (
    candidate.renderVersion !== undefined &&
    typeof candidate.renderVersion !== "number"
  ) {
    return false;
  }
  if (!isJsonSerializable(candidate.payload)) return false;
  return true;
}

/**
 * Drop malformed attachment blocks from a transcript message, keeping the rest.
 * Returns null when nothing usable is left (the caller treats the line as a
 * non-message, so a corrupt attachment never blocks loading the session).
 */
export function sanitizeTranscriptMessage(message: Message): Message | null {
  if (!Array.isArray(message.blocks)) return message;

  let dropped = 0;
  const blocks = message.blocks.filter((block) => {
    const isAttachmentType =
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "attachment";
    if (isAttachmentType && !isValidAttachmentBlock(block)) {
      dropped++;
      logger.warn("Dropping malformed attachment block from transcript", {
        messageId: message.id,
        kind: (block as { kind?: unknown }).kind,
      });
      return false;
    }
    return true;
  });

  if (dropped === 0) return message;
  if (blocks.length === 0) return null;
  return { ...message, blocks };
}

function canonicalize(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item, seen));
  }
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) result[key] = canonicalize(entry, seen);
  }
  return result;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value, new WeakSet<object>()));
}

/** Stable structured dedupe key: kind plus order-insensitive object key order. */
export function attachmentDedupeKey(
  kind: AttachmentKind,
  payload: unknown,
): string {
  return `${kind}:${canonicalJson(payload)}`;
}

export function hasAttachment(
  message: Message,
  kind: AttachmentKind,
  predicate?: (block: AttachmentBlock) => boolean,
): boolean {
  return message.blocks.some(
    (block) =>
      isAttachmentBlock(block, kind) && (predicate ? predicate(block) : true),
  );
}
