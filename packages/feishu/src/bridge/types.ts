// Minimal structural mirrors of the daemon's wire shapes.
//
// The bridge is intentionally decoupled from the root CLI sources so it can be
// extracted into a shared package later; only the fields the bridge reads are
// modelled here.

export interface TextBlock {
  type: "text";
  content?: string;
  stage?: string;
}

export interface ToolBlock {
  type: "tool";
  id?: string;
  name?: string;
  /**
   * Authoritative JSON arguments. Populated once the tool is running (or on the
   * non-streaming path right at `start`); empty while streaming deltas only
   * arrive through `parametersChunk`.
   */
  parameters?: string;
  parametersChunk?: string;
  stage?: "start" | "streaming" | "running" | "end";
  result?: string;
  success?: boolean;
  error?: string;
  shortResult?: string;
  startLineNumber?: number;
  compactParams?: string;
}

export interface NoticeBlock {
  type: "notice";
  level?: "info" | "warning" | "error";
  content?: string;
}

export interface UnknownBlock {
  type: string;
  [key: string]: unknown;
}

export type MessageBlock = TextBlock | ToolBlock | NoticeBlock | UnknownBlock;

export interface Message {
  id: string;
  role: "user" | "assistant";
  blocks?: MessageBlock[];
  timestamp?: string;
  isMeta?: boolean;
}

export interface PendingPermissionRequest {
  requestId: string;
  sessionId?: string;
  context?: {
    toolName?: string;
    [key: string]: unknown;
  };
}

export interface ListPendingPermissionsResult {
  requests?: PendingPermissionRequest[];
}

/** A downloaded image attachment handed to a daemon turn as `UserImage`. */
export interface ImageAttachment {
  path: string;
  mimeType: string;
}

/** A downloaded file attachment; its path is appended to the turn text. */
export interface FileAttachment {
  path: string;
  name?: string;
  mimeType?: string;
}

/** A chat message after the channel adapter has downloaded any resources. */
export interface IncomingUserMessage {
  text: string;
  images?: ImageAttachment[];
  files?: FileAttachment[];
}

/** `assistantContentUpdated` notification: a pure-delta text chunk. */
export interface AssistantContentUpdate {
  messageId: string;
  chunk: string;
  stage: "streaming" | "end";
}

/** `assistantMessageAdded` notification: the initial assistant message shell. */
export interface AssistantMessageAddedParams {
  message?: Message;
}

/** `toolBlockUpdated` notification: a partial tool-block update. */
export interface ToolBlockUpdate {
  id: string;
  messageId?: string;
  name?: string;
  /** Authoritative arguments on `start` (non-streaming) / `running` / `end`. */
  parameters?: string;
  /** Pure delta arguments on `streaming`; omitted on snapshots. */
  parametersChunk?: string;
  stage?: "start" | "streaming" | "running" | "end";
  result?: string;
  success?: boolean;
  error?: string;
  shortResult?: string;
  startLineNumber?: number;
  compactParams?: string;
}

/** `noticeAdded` notification: a human-facing line. */
export interface NoticeUpdate {
  level: "info" | "warning" | "error";
  content: string;
  scope?: string;
}

/** `assistantMessageDiscarded` notification: streaming-fallback retraction. */
export interface AssistantMessageDiscardedParams {
  messageId: string;
}

/** `compactionStateChange` notification: compaction started or ended. */
export interface CompactionStateUpdate {
  isCompacting: boolean;
}
