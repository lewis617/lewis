import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Message } from "@core/types/messaging.js";
import { readTranscriptPage } from "@core/utils/transcriptPage.js";
import {
  clearTranscriptOutlineCache,
  outlineEntryText,
  readTranscriptOutline,
} from "@core/utils/transcriptIndex.js";
import { exportTranscriptArchive } from "@core/services/transcriptArchive.js";

let dir: string;
let transcript: string;

const messages: Message[] = [
  {
    id: "m1",
    role: "user",
    timestamp: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", content: "第一问" }],
  },
  {
    id: "m2",
    role: "assistant",
    timestamp: "2026-01-01T00:00:01.000Z",
    blocks: [
      { type: "reasoning", content: "hidden thinking" },
      { type: "text", content: "回答一" },
    ],
  },
  {
    id: "m3",
    role: "user",
    timestamp: "2026-01-01T00:00:02.000Z",
    blocks: [
      { type: "text", content: "第二问" },
      {
        type: "image",
        imageUrls: ["data:image/png;base64,AAAA"],
      },
    ],
  },
  {
    id: "m4",
    role: "user",
    timestamp: "2026-01-01T00:00:03.000Z",
    isMeta: true,
    blocks: [{ type: "text", content: "注入型提醒" }],
  },
  {
    id: "m5",
    role: "assistant",
    timestamp: "2026-01-01T00:00:04.000Z",
    blocks: [{ type: "text", content: "回答二" }],
  },
];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "lewis-transcript-surface-"));
  transcript = path.join(dir, "session.jsonl");
  const lines = [
    JSON.stringify({
      type: "metadata",
      version: 1,
      sessionId: "s1",
      workdir: "/repo",
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
    JSON.stringify({ type: "custom-title", customTitle: "修复登录" }),
    ...messages.map((message) => JSON.stringify(message)),
  ];
  writeFileSync(transcript, lines.join("\n") + "\n");
  clearTranscriptOutlineCache();
});

afterEach(() => {
  clearTranscriptOutlineCache();
  rmSync(dir, { recursive: true, force: true });
});

describe("transcript pagination", () => {
  it("returns the newest page and walks backwards with before", async () => {
    const tail = await readTranscriptPage(transcript, { limit: 2 });
    expect(tail.messages.map((m) => m.id)).toEqual(["m4", "m5"]);
    expect(tail.hasMore).toBe(true);

    const older = await readTranscriptPage(transcript, {
      before: "m4",
      limit: 2,
    });
    expect(older.messages.map((m) => m.id)).toEqual(["m2", "m3"]);
    expect(older.hasMore).toBe(true);
  });

  it("supports since catch-up, from anchors and loss reporting", async () => {
    const since = await readTranscriptPage(transcript, { since: "m2" });
    expect(since.messages.map((m) => m.id)).toEqual(["m3", "m4", "m5"]);

    const from = await readTranscriptPage(transcript, {
      from: "m2",
      limit: 2,
    });
    expect(from.messages.map((m) => m.id)).toEqual(["m2", "m3"]);
    expect(from.hasLater).toBe(true);

    await expect(
      readTranscriptPage(transcript, { before: "gone", limit: 1 }),
    ).resolves.toMatchObject({ messages: [], anchorLost: true });
    await expect(
      readTranscriptPage(transcript, { since: "gone" }),
    ).resolves.toMatchObject({ messages: [], reset: true });
  });
});

describe("transcript outline", () => {
  it("indexes only non-meta user text messages and caches the scan", async () => {
    const outline = await readTranscriptOutline(transcript);
    expect(outline).toEqual([
      { id: "m1", text: "第一问" },
      { id: "m3", text: "第二问" },
    ]);
    expect(await readTranscriptOutline(transcript)).toEqual(outline);
  });

  it("excludes assistant, meta and empty messages from outline entries", () => {
    expect(outlineEntryText(messages[1])).toBe("");
    expect(outlineEntryText(messages[3])).toBe("");
    expect(outlineEntryText({ ...messages[0], blocks: [] })).toBe("");
  });
});

describe("transcript archive export", () => {
  it("builds markdown, manifest and the raw jsonl copy without image bytes", async () => {
    const archive = await exportTranscriptArchive({
      transcriptPath: transcript,
      model: "test-model",
      appVersion: "1.2.3",
      platform: "linux",
      exportedAt: new Date("2026-01-02T03:04:05.000Z"),
    });

    expect(archive.markdown).toContain("# 修复登录");
    expect(archive.markdown).toContain("第一问");
    expect(archive.markdown).toContain("回答一");
    expect(archive.markdown).toContain("[图片 / image/png]");
    expect(archive.markdown).not.toContain("hidden thinking");
    expect(archive.markdown).not.toContain("data:image");

    const manifest = JSON.parse(archive.manifestJson) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      workdir: "/repo",
      customTitle: "修复登录",
      model: "test-model",
      messages: 4,
      injectedMessages: 1,
      toolCalls: 0,
      images: 1,
      jsonlIncluded: true,
      subagentTranscripts: "unlinked",
    });

    expect(archive.jsonlTooLarge).toBe(false);
    expect(archive.jsonlBytes).toBe(readFileSync(transcript).length);
    expect(Buffer.from(archive.jsonlBase64 ?? "", "base64")).toEqual(
      readFileSync(transcript),
    );
  });
});
