import type { UserImage } from "../types/index.js";
import { logger } from "../utils/globalLogger.js";
import { capTaskNotification } from "../utils/notificationXml.js";

export type QueueState = "idle" | "dispatching" | "running";

export interface QueuedMessage {
  id?: string;
  type?: "message" | "bang" | "notification";
  content: string;
  images?: UserImage[];
  longTextMap?: Record<string, string>;
  editable?: boolean; // default true
}

/**
 * Whether a queued entry may be folded into the running turn at the next
 * tool-result boundary.
 *
 * Only plain user prompts fold: a slash/skill command is parsed and executed
 * after it leaves the queue (`InteractionService.sendMessage`), so it cannot
 * ride a request and has to wait for the turn to end; `!` bang commands run
 * outside the model loop, and notifications have their own drain points.
 * A lone `/` is a user prompt, matching the judge in `Agent.sendMessage`.
 */
export function isMidTurnFoldable(message: QueuedMessage): boolean {
  if ((message.type ?? "message") !== "message") return false;
  const trimmed = message.content.trim();
  return !(trimmed.startsWith("/") && trimmed !== "/");
}

export class MessageQueue {
  private queue: QueuedMessage[] = [];
  private nextId = 0;
  private _state: QueueState = "idle";
  onMessageEnqueued?: () => void;
  /**
   * Fired when items leave the queue for a reason the hosts must mirror — the
   * mid-turn fold taking a batch out, or putting it back on abort. The
   * per-call emitters in `Agent` (enqueue / remove / dequeue) stay as they are.
   */
  onQueueChanged?: () => void;

  get state(): QueueState {
    return this._state;
  }

  transitionTo(newState: QueueState): boolean {
    const valid: Record<QueueState, QueueState[]> = {
      idle: ["dispatching"],
      dispatching: ["running", "idle"],
      running: ["idle"],
    };
    if (!valid[this._state].includes(newState)) return false;
    this._state = newState;
    return true;
  }

  enqueue(message: QueuedMessage): void {
    const msg: QueuedMessage = {
      ...message,
      id: message.id || `mq-${this.nextId++}`,
      editable: message.editable ?? true,
    };
    this.queue.push(msg);
    this.onMessageEnqueued?.();
  }

  dequeue(): QueuedMessage | null {
    return this.queue.shift() ?? null;
  }

  /**
   * Take every mid-turn-foldable entry out of the queue, in insertion order,
   * in one go (no cap). Slash commands, bang commands and notifications stay
   * where they are, and their relative order is unchanged.
   */
  takeFoldable(): QueuedMessage[] {
    const taken: QueuedMessage[] = [];
    const remaining: QueuedMessage[] = [];
    for (const msg of this.queue) {
      if (isMidTurnFoldable(msg)) {
        taken.push(msg);
      } else {
        remaining.push(msg);
      }
    }
    if (taken.length === 0) return taken;
    this.queue = remaining;
    this.onQueueChanged?.();
    return taken;
  }

  /**
   * Put a fold batch that was never consumed back at the head of the queue, in
   * its original order. An abort landing between the take and the request
   * going out is the only caller, so the items belong in front of anything
   * queued while the batch was in flight.
   */
  requeueFront(items: readonly QueuedMessage[]): void {
    if (items.length === 0) return;
    this.queue = [...items, ...this.queue];
    this.onQueueChanged?.();
  }

  /**
   * Clear user-facing items (messages, bang commands) but preserve pending
   * notifications so background task results are not lost on abort.
   */
  clear(): void {
    this.queue = this.queue.filter((m) => m.type === "notification");
    this._state = "idle";
  }

  hasPending(): boolean {
    return this.queue.length > 0;
  }

  getQueue(): QueuedMessage[] {
    return [...this.queue];
  }

  removeAt(index: number): boolean {
    if (index < 0 || index >= this.queue.length) {
      return false;
    }
    this.queue.splice(index, 1);
    this.onMessageEnqueued?.();
    return true;
  }

  removeById(id: string): boolean {
    const index = this.queue.findIndex((m) => m.id === id);
    if (index === -1) return false;
    this.queue.splice(index, 1);
    this.onMessageEnqueued?.();
    return true;
  }

  updateById(
    id: string,
    patch: {
      content?: string;
      images?: UserImage[];
      type?: "message" | "bang";
    },
  ): boolean {
    const m = this.queue.find((x) => x.id === id);
    if (!m) return false;
    if (patch.content !== undefined) m.content = patch.content;
    if (patch.images !== undefined) m.images = patch.images;
    if (patch.type !== undefined) m.type = patch.type;
    this.onMessageEnqueued?.();
    return true;
  }

  popLastEditable(): QueuedMessage | null {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      if (this.queue[i].editable !== false) {
        return this.queue.splice(i, 1)[0] ?? null;
      }
    }
    return null;
  }

  popAllEditable(): QueuedMessage[] {
    const editable: QueuedMessage[] = [];
    const remaining: QueuedMessage[] = [];
    for (const msg of this.queue) {
      if (msg.editable !== false) {
        editable.push(msg);
      } else {
        remaining.push(msg);
      }
    }
    this.queue = remaining;
    return editable;
  }

  /**
   * Enqueue a background task notification (XML string). Notifications are
   * not user-editable and not surfaced in the queued-messages UI.
   *
   * The cap lives here rather than at each producer: every notification ends
   * up in the model's context, so a single oversized one (a subagent that
   * pastes a whole file into its final answer) has to be bounded no matter
   * which manager wrote it.
   */
  enqueueNotification(xml: string): void {
    const capped = capTaskNotification(xml);
    if (capped.length !== xml.length) {
      logger.warn(
        `task-notification capped from ${xml.length} to ${capped.length} chars`,
      );
    }
    this.queue.push({
      id: `mq-${this.nextId++}`,
      type: "notification",
      content: capped,
      editable: false,
    });
    this.onMessageEnqueued?.();
  }

  /** Whether any notification items are pending. */
  hasNotifications(): boolean {
    return this.queue.some((m) => m.type === "notification");
  }

  /**
   * Drain all notification items, returning their XML content. Non-notification
   * items (messages, bang commands) are preserved in the queue.
   */
  drainNotifications(): string[] {
    const notifications: string[] = [];
    const remaining: QueuedMessage[] = [];
    for (const msg of this.queue) {
      if (msg.type === "notification") {
        notifications.push(msg.content);
      } else {
        remaining.push(msg);
      }
    }
    this.queue = remaining;
    return notifications;
  }
}
