/**
 * Tools the Feishu bridge keeps out of every session it opens.
 *
 * The list travels as `disallowedTools` on daemon `initialize`, which forwards
 * it to `Agent.create`; the tool manager drops those names from the registry
 * before the model sees them, so the model neither calls them nor spends a turn
 * discovering they do not work here. Same treatment popo-bridge gives its IM
 * sessions. Names are spelled out rather than imported: this package talks to
 * the daemon over JSON-RPC and does not depend on the CLI package.
 */
export const BRIDGE_DISALLOWED_TOOLS: string[] = [
  /**
   * Feishu has no option dialog: a question can never be answered, and with
   * bypass permissions nothing else would stop the model from calling it and
   * stalling. Without the tool the model asks in plain text instead.
   */
  "AskUserQuestion",
  /**
   * Plan mode is an interactive loop (plan file → host approval → exit). No
   * host is watching a chat session to approve, and `EnterPlanMode` in bypass
   * mode would be auto-allowed straight into that dead end.
   */
  "EnterPlanMode",
  "ExitPlanMode",
  /**
   * `SendUserFile` only makes paths clickable in a local UI; the chat has no
   * such surface and the bridge never renders it. Delivering a file to the
   * chat goes through the feishu MCP `sendFile` tool instead.
   */
  "SendUserFile",
];
