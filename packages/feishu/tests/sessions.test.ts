import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { SessionStore } from "../src/bridge/sessions.js";

const dirs: string[] = [];

function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-feishu-sessions-"));
  dirs.push(dir);
  return path.join(dir, "nested", "feishu-sessions.json");
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SessionStore", () => {
  it("returns undefined for missing file and missing chat", () => {
    const store = new SessionStore(tempFile());
    expect(store.get("chat-1")).toBeUndefined();
  });

  it("reads legacy mapping file and preserves other chats on write", () => {
    const file = tempFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        "chat-legacy": {
          sessionId: "74cdc12e-84fe-48c3-86bc-94ec1460bde3",
          updatedAt: "2026-12-19T12:40:19.592Z",
        },
      }),
    );
    const store = new SessionStore(file, {
      now: () => new Date("2026-12-20T00:00:00.000Z"),
    });
    expect(store.get("chat-legacy")).toEqual({
      sessionId: "74cdc12e-84fe-48c3-86bc-94ec1460bde3",
      updatedAt: "2026-12-19T12:40:19.592Z",
    });
    const entry = store.set("chat-new", "sess-new");
    expect(entry).toEqual({
      sessionId: "sess-new",
      updatedAt: "2026-12-20T00:00:00.000Z",
    });
    const onDisk = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    expect(onDisk["chat-legacy"]).toEqual({
      sessionId: "74cdc12e-84fe-48c3-86bc-94ec1460bde3",
      updatedAt: "2026-12-19T12:40:19.592Z",
    });
    expect(onDisk["chat-new"]).toEqual(entry);
  });

  it("treats corrupt or wrong-shape files as empty", () => {
    const file = tempFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not json");
    expect(new SessionStore(file).get("chat-1")).toBeUndefined();
    fs.writeFileSync(file, "[]");
    expect(new SessionStore(file).get("chat-1")).toBeUndefined();
    fs.writeFileSync(file, JSON.stringify({ "chat-1": { sessionId: 123 } }));
    expect(new SessionStore(file).get("chat-1")).toBeUndefined();
  });

  it("round-trips a session id and refreshes updatedAt", () => {
    const file = tempFile();
    let now = new Date("2026-12-19T10:00:00.000Z");
    const store = new SessionStore(file, { now: () => now });
    store.set("chat-1", "sess-1");
    expect(store.get("chat-1")?.sessionId).toBe("sess-1");
    now = new Date("2026-12-19T11:00:00.000Z");
    store.set("chat-1", "sess-2");
    expect(store.get("chat-1")).toEqual({
      sessionId: "sess-2",
      updatedAt: "2026-12-19T11:00:00.000Z",
    });
  });
});
