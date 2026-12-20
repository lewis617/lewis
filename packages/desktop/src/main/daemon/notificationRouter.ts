/**
 * NotificationRouter — demultiplexes daemon server→client notifications by
 * sessionId.
 *
 * Trimmed for the lewis daemon protocol: only host/session notifications are
 * subscribed and routed.
 */

import type { ServerNotificationMethod } from "@lewis617/lewis/host";
import type { RpcClient } from "./transport";
import type { StdioAgent } from "./stdioAgent";

type GlobalHandler = (params: unknown) => void;

/**
 * Subscribed methods, typed so a typo cannot reach onNotification. This is a
 * subset of the lewis protocol on purpose: messagesChange is not subscribed
 * (hosts pull getMessages themselves).
 */
const ALL_NOTIFICATION_METHODS: readonly ServerNotificationMethod[] = [
  "userMessageAdded",
  "assistantMessageAdded",
  "assistantMessageDiscarded",
  "assistantContentUpdated",
  "assistantReasoningUpdated",
  "toolBlockUpdated",
  "noticeAdded",
  "loadingChange",
  "contextUsage",
  "commandRunningChange",
  "queuedMessagesChange",
  "tasksChange",
  "sessionIdChange",
  "permissionModeChange",
  "mcpServersChange",
  "workdirChange",
  "workspaceRootChange",
  "notificationMessageAdded",
  "permissionRequest",
  "permissionResolved",
  "btwContent",
  "compactBlockAdded",
  "compactionStateChange",
  "compactionContentUpdate",
  "planFileUpdated",
  "backgroundTasksChange",
  "startupStage",
  "hostNotice",
];

export class NotificationRouter {
  private sessions = new Map<string, StdioAgent>();
  private globalHandlers = new Map<string, GlobalHandler>();
  private attached = false;

  constructor(private client: RpcClient) {}

  attach(): void {
    if (this.attached) return;
    this.attached = true;
    for (const method of ALL_NOTIFICATION_METHODS) {
      this.client.onNotification(method, (params, sessionId) => {
        this.dispatch(method, params, sessionId);
      });
    }
  }

  register(sessionId: string, agent: StdioAgent): void {
    this.sessions.set(sessionId, agent);
  }

  unregister(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  registerGlobal(
    method: ServerNotificationMethod,
    handler: GlobalHandler,
  ): void {
    this.globalHandlers.set(method, handler);
  }

  private dispatch(
    method: ServerNotificationMethod,
    params: unknown,
    sessionId?: string,
  ): void {
    if (sessionId) {
      const agent = this.sessions.get(sessionId);
      if (!agent) return;
      if (method === "sessionIdChange") {
        const newId = (params as { sessionId: string }).sessionId;
        if (newId && newId !== sessionId) {
          this.sessions.delete(sessionId);
          this.sessions.set(newId, agent);
        }
      }
      agent.handleNotification(method, params);
    } else {
      const handler = this.globalHandlers.get(method);
      if (handler) handler(params);
    }
  }
}
