/**
 * Mid-turn fold of queued user messages.
 *
 * A plain user message typed while a turn is running is folded into that same
 * turn at the next tool-result boundary (aligned with Claude Code's
 * `absorbed_mid_turn`). Each folded entry becomes one visible user row
 * carrying the prompt (and its images) plus its queue entry id
 * (`additionalFields.queueMessageId`, `mq-N`), so the row stays traceable back
 * to the queue entry it came from.
 *
 * The row stays plain: transcript, rewind, outline, search and every host keep
 * showing the user's own text. Only the request conversion
 * (`convertMessagesForAPI`) wraps the text of a row carrying that marker with
 * the packing Claude Code gives the model — prefix, the prompt, then the note
 * that says the message arrived mid-turn. Writing the packing into a second
 * (attachment) row instead would put the prompt into the request twice.
 */
import type { QueuedMessage } from "../managers/messageQueue.js";
import type { Message } from "../types/messaging.js";
import {
  addUserMessageToMessages,
  generateMessageId,
} from "./messageOperations.js";

/** `NYt` in Claude Code 2.1.337 (`0198-10213B-P_n.js`). */
export const MID_TURN_QUEUED_COMMAND_PREFIX =
  "The user sent a new message while you were working:\n";

/** `KZe` in Claude Code 2.1.337 (`1003-6400397B-gU.js`). */
export const MID_TURN_QUEUED_COMMAND_SUFFIX =
  "\n\nThis is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.";

/** `osr(prompt)` — the exact text the model sees for a mid-turn message. */
export function renderMidTurnQueuedCommand(prompt: string): string {
  return `${MID_TURN_QUEUED_COMMAND_PREFIX}${prompt}${MID_TURN_QUEUED_COMMAND_SUFFIX}`;
}

/**
 * Whether this row is a message folded in from the queue. The marker lives on
 * the row itself (`additionalFields.queueMessageId`), so it rides the
 * transcript jsonl and survives a resume; only request conversion reads it.
 */
export function isMidTurnQueuedMessage(message: Message): boolean {
  return (
    message.role === "user" &&
    message.isMeta !== true &&
    typeof message.additionalFields?.queueMessageId === "string"
  );
}

/** One queue entry's row, not yet in the conversation. */
export interface MidTurnQueuedFoldRow {
  /** Queue entry id (`mq-N`). */
  queueMessageId: string;
  /** Visible user row carrying the prompt and its images. */
  user: Message;
}

export function buildMidTurnQueuedRow(
  entry: QueuedMessage,
): MidTurnQueuedFoldRow {
  // `enqueue` always assigns an id; the fallback only keeps the row shape
  // intact for a caller that hand-built a QueuedMessage.
  const queueMessageId = entry.id ?? `mq-${generateMessageId()}`;
  const [user] = addUserMessageToMessages({
    messages: [],
    content: entry.content,
    images: entry.images,
    additionalFields: { queueMessageId },
  });
  return { queueMessageId, user };
}

/** The batch taken from the queue at one request boundary. */
export interface MidTurnFoldBatch {
  entries: QueuedMessage[];
  rows: MidTurnQueuedFoldRow[];
}

export function buildMidTurnFoldBatch(
  entries: QueuedMessage[],
): MidTurnFoldBatch {
  return {
    entries,
    rows: entries.map((entry) => buildMidTurnQueuedRow(entry)),
  };
}
