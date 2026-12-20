import type { MessageWindow } from "../core/types/messageWindow.js";

export type { MessageWindow, MessageWindowResult } from "../core/types/messageWindow.js";

/** A malformed window. Hosts translate this into their own RPC error type. */
export class InvalidMessageWindowError extends Error {}

/**
 * Validate `window` and hand it on. Returns `undefined` when nothing was asked
 * for — the caller then answers with the whole list, read once.
 */
export function normalizeMessageWindow(
  window?: MessageWindow,
): MessageWindow | undefined {
  const since = window?.since;
  const before = window?.before;
  const from = window?.from;
  const rawLimit = window?.limit;
  if (rawLimit !== undefined && (!Number.isInteger(rawLimit) || rawLimit < 1)) {
    throw new InvalidMessageWindowError(
      `getMessages limit must be a positive integer, got ${String(rawLimit)}`,
    );
  }
  if (since !== undefined && before !== undefined) {
    throw new InvalidMessageWindowError(
      "getMessages takes either `since` or `before`, not both",
    );
  }
  if (from !== undefined && (since !== undefined || before !== undefined)) {
    throw new InvalidMessageWindowError(
      "getMessages takes either `from`, `since` or `before`, not more than one",
    );
  }
  if (
    since === undefined &&
    before === undefined &&
    from === undefined &&
    rawLimit === undefined
  ) {
    return undefined;
  }
  return {
    ...(since !== undefined ? { since } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(rawLimit !== undefined ? { limit: rawLimit } : {}),
  };
}
