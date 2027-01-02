/**
 * Host notice channel
 *
 * Process-level, one-shot notices the SDK owes the user through the host UI:
 * a settings file no longer parses. They have no session to attach to — they
 * fire before any session is bound — so the notice carries no `sessionId` and
 * the host only has to *display* it.
 *
 * De-duplication is the SDK's job: the source decides when its notice is worth
 * re-emitting (one per broken path) and re-arms itself on its own success path.
 * The protocol layer therefore holds no state — a host that was not listening
 * yet loses nothing but the notice.
 *
 * `message` is given by the SDK, never composed by the host. Hosts render it as-is.
 */

export type HostNoticeKind =
  | "configParseError"
  /** A missing enabled plugin was moved to a background install. */
  | "pluginAutoInstalling"
  /** A background-installed plugin was reloaded into the session. */
  | "pluginAutoInstalled";

export interface HostNotice {
  kind: HostNoticeKind;
  /** 给用户看的原文；客户端不自造第二条文案。 */
  message: string;
}

let _hostNoticeCallbacks: Array<(notice: HostNotice) => void> = [];

/**
 * Subscribe to host notices. Subscribers are per-process surfaces that turn a
 * notice into their own one-off UI (the TUI's hint line). Returns an unsubscribe
 * function.
 */
export function onHostNotice(
  callback: (notice: HostNotice) => void,
): () => void {
  _hostNoticeCallbacks.push(callback);
  return () => {
    _hostNoticeCallbacks = _hostNoticeCallbacks.filter((cb) => cb !== callback);
  };
}

/**
 * Emit a notice to every current subscriber. Called by the SDK sources that
 * own the de-duplication; subscriber errors must never break the flow that
 * raised the notice (a fetch, a token refresh, a config load).
 */
export function emitHostNotice(notice: HostNotice): void {
  for (const cb of _hostNoticeCallbacks) {
    try {
      cb(notice);
    } catch {
      // Subscriber errors must not break the emitting flow.
    }
  }
}
