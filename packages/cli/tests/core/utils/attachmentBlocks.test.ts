import { describe, it, expect, vi, afterEach } from "vitest";
import {
  ATTACHMENT_RENDER_VERSION,
  attachmentDedupeKey,
  canonicalJson,
  createAttachmentBlock,
  isValidAttachmentBlock,
  sanitizeTranscriptMessage,
} from "@core/utils/attachmentBlocks.js";
import { cloneMessage } from "@core/utils/messageOperations.js";
import { parseTranscriptLine } from "@core/services/sessionEntries.js";
import { logger } from "@core/utils/globalLogger.js";
import type { AttachmentBlock, Message } from "@core/types/messaging.js";

describe("attachment blocks", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates a block with identity, version and payload", () => {
    const payload = { snapshot: { workingDirectory: "/repo" } };
    const block = createAttachmentBlock("environment", payload, "rendered");

    expect(block.type).toBe("attachment");
    expect(block.kind).toBe("environment");
    expect(block.attachmentId).toMatch(/^att-/);
    expect(block.renderVersion).toBe(ATTACHMENT_RENDER_VERSION);
    expect(block.payload).toEqual(payload);
    expect(block.rendered).toBe("rendered");
  });

  it("uses explicit identity/version overrides when supplied", () => {
    const block = createAttachmentBlock("rule", {}, "text", {
      attachmentId: "att-fixed",
      renderVersion: 7,
    });

    expect(block.attachmentId).toBe("att-fixed");
    expect(block.renderVersion).toBe(7);
  });

  it("rejects malformed attachment payloads during validation", () => {
    expect(
      isValidAttachmentBlock({
        type: "attachment",
        attachmentId: "att-1",
        kind: "environment",
        payload: { ok: true },
        rendered: "x",
      }),
    ).toBe(true);
    expect(
      isValidAttachmentBlock({
        type: "attachment",
        attachmentId: "",
        kind: "environment",
        payload: {},
        rendered: "x",
      }),
    ).toBe(false);
    expect(
      isValidAttachmentBlock({
        type: "attachment",
        attachmentId: "att-1",
        kind: "environment",
        payload: undefined,
        rendered: "x",
      }),
    ).toBe(false);
  });

  it("drops malformed attachment blocks and warns while keeping sibling blocks", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const message: Message = {
      id: "m1",
      role: "user",
      isMeta: true,
      timestamp: "2026-01-01T00:00:00.000Z",
      blocks: [
        { type: "text", content: "still here" },
        { type: "attachment", attachmentId: "att-bad" } as unknown as AttachmentBlock,
      ],
    };

    const sanitized = sanitizeTranscriptMessage(message);

    expect(sanitized).not.toBeNull();
    expect(sanitized!.blocks).toEqual([{ type: "text", content: "still here" }]);
    expect(warn).toHaveBeenCalledWith(
      "Dropping malformed attachment block from transcript",
      expect.objectContaining({ messageId: "m1" }),
    );
  });

  it("returns null when nothing survives after dropping bad attachments", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const message: Message = {
      id: "m2",
      role: "user",
      isMeta: true,
      timestamp: "2026-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "attachment",
          attachmentId: "att-bad",
          kind: "",
          payload: {},
          rendered: "x",
        } as unknown as AttachmentBlock,
      ],
    };

    expect(sanitizeTranscriptMessage(message)).toBeNull();
  });

  it("keeps a valid attachment untouched", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const message: Message = {
      id: "m3",
      role: "user",
      isMeta: true,
      timestamp: "2026-01-01T00:00:00.000Z",
      blocks: [createAttachmentBlock("rule", { ruleId: "r1" }, "rule text")],
    };

    expect(sanitizeTranscriptMessage(message)).toBe(message);
    expect(warn).not.toHaveBeenCalled();
  });

  it("treats a transcript line with only a bad attachment as reserved, not a message", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const line = JSON.stringify({
      id: "m4",
      role: "user",
      isMeta: true,
      timestamp: "2026-01-01T00:00:00.000Z",
      blocks: [
        {
          type: "attachment",
          attachmentId: "att-bad",
          kind: "environment",
          rendered: "x",
        },
      ],
    });

    expect(parseTranscriptLine(line)).toEqual({ kind: "reserved" });
  });

  it("loads a transcript line whose bad attachment sits beside valid content", () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const line = JSON.stringify({
      id: "m5",
      role: "user",
      timestamp: "2026-01-01T00:00:00.000Z",
      blocks: [
        { type: "text", content: "hello" },
        { type: "attachment", attachmentId: "att-bad" },
      ],
    });

    const parsed = parseTranscriptLine(line);

    expect(parsed.kind).toBe("message");
    if (parsed.kind === "message") {
      expect(parsed.message.blocks).toEqual([{ type: "text", content: "hello" }]);
    }
  });

  it("builds stable dedupe keys regardless of object key order", () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(
      canonicalJson({ a: { c: 3, d: 2 }, b: 1 }),
    );
    expect(
      attachmentDedupeKey("hook_additional_context", {
        hookName: "SessionStart",
        content: "notes",
      }),
    ).toBe(
      attachmentDedupeKey("hook_additional_context", {
        content: "notes",
        hookName: "SessionStart",
      }),
    );
    expect(
      attachmentDedupeKey("rule", { content: "x" }),
    ).not.toBe(attachmentDedupeKey("nested_memory", { content: "x" }));
  });

  it("deep-clones attachment payloads when cloning a message", () => {
    const payload = {
      snapshot: { workingDirectory: "/repo" },
      files: [{ path: "/repo/a.ts", snippet: "a" }],
    };
    const original: Message = {
      id: "m6",
      role: "user",
      isMeta: true,
      timestamp: "2026-01-01T00:00:00.000Z",
      blocks: [createAttachmentBlock("environment", payload, "rendered")],
    };

    const clone = cloneMessage(original);
    const originalBlock = original.blocks[0] as AttachmentBlock;
    const clonedBlock = clone.blocks[0] as AttachmentBlock;

    expect(clonedBlock).not.toBe(originalBlock);
    expect(clonedBlock.payload).not.toBe(originalBlock.payload);
    expect(clonedBlock.payload).toEqual(originalBlock.payload);
    expect(clonedBlock.attachmentId).toBe(originalBlock.attachmentId);
    expect(clonedBlock.rendered).toBe(originalBlock.rendered);

    (clonedBlock.payload as typeof payload).snapshot.workingDirectory = "/elsewhere";
    (clonedBlock.payload as typeof payload).files.push({
      path: "/repo/b.ts",
      snippet: "b",
    });
    expect(originalBlock.payload).toEqual({
      snapshot: { workingDirectory: "/repo" },
      files: [{ path: "/repo/a.ts", snippet: "a" }],
    });
  });
});
