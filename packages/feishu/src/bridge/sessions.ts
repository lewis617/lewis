import fs from "node:fs";
import path from "node:path";

export interface ChatSessionEntry {
  sessionId: string;
  updatedAt: string;
}

export interface SessionStoreOptions {
  now?: () => Date;
}

/**
 * `chat_id -> { sessionId, updatedAt }` mapping persisted as JSON.
 *
 * Tolerant on read (missing/corrupt file or bad entries are treated as empty)
 * and preserves unrelated entries on write so a legacy file written by the
 * spike bridge stays compatible.
 */
export class SessionStore {
  private readonly filePath: string;
  private readonly now: () => Date;

  constructor(filePath: string, options: SessionStoreOptions = {}) {
    this.filePath = filePath;
    this.now = options.now ?? (() => new Date());
  }

  get path(): string {
    return this.filePath;
  }

  get(chatId: string): ChatSessionEntry | undefined {
    const map = this.readAll();
    const entry = map[chatId];
    return entry && typeof entry.sessionId === "string" && entry.sessionId
      ? entry
      : undefined;
  }

  chatIds(): string[] {
    return Object.keys(this.readAll());
  }

  set(chatId: string, sessionId: string): ChatSessionEntry {
    const entry: ChatSessionEntry = {
      sessionId,
      updatedAt: this.now().toISOString(),
    };
    const map = this.readAll();
    map[chatId] = entry;
    this.writeAll(map);
    return entry;
  }

  private readAll(): Record<string, ChatSessionEntry> {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch {
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as Record<string, ChatSessionEntry>;
  }

  private writeAll(map: Record<string, ChatSessionEntry>): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(map, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }
}
