/**
 * One-frame budget for the frames this machine hands to a host surface.
 *
 * Host transports enforce per-frame and buffering limits that this process
 * cannot raise. An over-budget frame may be dropped without a visible error,
 * leaving a surface that asks for the same page again.
 *
 * Hence the budget lives here, at half of a conservative 1 MiB frame buffer,
 * leaving room for frames already in flight. It is deliberately a fixed local
 * constant rather than negotiated at runtime, so the promise "nothing we send
 * exceeds a frame limit" holds regardless of which host build is on the other
 * side.
 */
export const REMOTE_MAX_FRAME_BYTES = 512 * 1024;

/** Serialized size of a frame, exactly as it goes on the wire. */
export function frameBytes(frame: unknown): number {
  const json = JSON.stringify(frame);
  return json === undefined ? 0 : Buffer.byteLength(json, "utf8");
}

/**
 * How many trailing items of a list still fit under the budget.
 *
 * The candidate list is always a page of messages, so the newest ones are the
 * ones worth keeping: a caller that asked for the tail is better served by the
 * last 80 messages than by the first 80. `fits` must be monotonic in the count
 * — it is, for a suffix of a JSON array — so this is a binary search rather
 * than one `stringify` per candidate length.
 */
export function trailingCountThatFits(
  total: number,
  fits: (count: number) => boolean,
): number {
  let low = 0;
  let high = total;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}
