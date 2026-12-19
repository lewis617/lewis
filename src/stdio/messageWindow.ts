/**
 * `getMessages` parameter validation, shared by the bridge that answers it.
 *
 * A malformed parameter must fail instead of silently widening into a full
 * read — that is the one rule a misreading caller cannot notice on its own.
 * The reconciliation rules (a vanished `since` anchor means "re-pull the whole
 * list", repeated ids resolve to their **last** occurrence) are a property of
 * the wire contract, so the arithmetic lives here once.
 */

import type { MessageWindow } from "../core/index.js";

export type { MessageWindow, MessageWindowResult } from "../core/index.js";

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
  // `from` 是第三种「这一页从哪算起」的锚点（大纲点未加载的刻度），与另外两种
  // 互斥。放行「同时传」的话，调用方以为拿到的是自己指的那一页，实际 SDK 只按
  // 其中一个分支答——页面就会「跳过去了，但落在别的轮次上」。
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
