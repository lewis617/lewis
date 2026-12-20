import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const shrink = vi.hoisted(() => vi.fn());

vi.mock("../../src/core/utils/imageRewrite.js", () => ({
  shrinkImageForTransport: shrink,
}));

import {
  readImagePreview,
  IMAGE_PREVIEW_CODEC_UNAVAILABLE,
  IMAGE_PREVIEW_NOT_IMAGE,
  IMAGE_PREVIEW_READ_FAILED,
  IMAGE_PREVIEW_TOO_LARGE,
} from "../../src/stdio/preview/imagePreview.js";
import {
  readTextPreview,
  TEXT_PREVIEW_MAX_BYTES,
  TEXT_PREVIEW_NOT_TEXT,
  TEXT_PREVIEW_READ_FAILED,
} from "../../src/stdio/preview/textPreview.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "lewis-preview-"));
  shrink.mockReset();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("text preview", () => {
  it("returns UTF-8 content and metadata for a text file", async () => {
    const file = path.join(dir, "notes.log");
    writeFileSync(file, "hello 世界\n");
    const preview = await readTextPreview(file);
    expect(preview).toMatchObject({
      path: file,
      content: "hello 世界\n",
      bytes: Buffer.byteLength("hello 世界\n"),
      returnedBytes: Buffer.byteLength("hello 世界\n"),
      truncated: false,
      encodingIssue: false,
    });
  });

  it("truncates at the head byte budget", async () => {
    const file = path.join(dir, "big.log");
    writeFileSync(file, "a".repeat(TEXT_PREVIEW_MAX_BYTES + 100));
    const preview = await readTextPreview(file);
    expect(preview.truncated).toBe(true);
    expect(preview.returnedBytes).toBe(TEXT_PREVIEW_MAX_BYTES);
    expect(preview.content.length).toBe(TEXT_PREVIEW_MAX_BYTES);
  });

  it("rejects binary payloads and unreadable paths with distinct codes", async () => {
    const binary = path.join(dir, "fake.log");
    writeFileSync(binary, Buffer.from([0x61, 0x00, 0x62]));
    await expect(readTextPreview(binary)).rejects.toMatchObject({
      code: TEXT_PREVIEW_NOT_TEXT,
    });
    await expect(readTextPreview(path.join(dir, "missing"))).rejects.toMatchObject(
      { code: TEXT_PREVIEW_READ_FAILED },
    );
  });
});

describe("image preview", () => {
  it("serves a decoded raster container as a data URL", async () => {
    const file = path.join(dir, "shot.png");
    writeFileSync(file, "not-decoded-by-mock");
    shrink.mockResolvedValue({
      ok: true,
      dataUrl: "data:image/png;base64,QUJD",
      mime: "image/png",
      width: 10,
      height: 20,
      scaled: false,
      bytes: 3,
      sourceFormat: "png",
    });
    await expect(readImagePreview(file)).resolves.toEqual({
      path: file,
      dataUrl: "data:image/png;base64,QUJD",
      mime: "image/png",
      width: 10,
      height: 20,
      scaled: false,
      bytes: 3,
    });
  });

  it("refuses non-raster formats, missing codecs and oversized results", async () => {
    const file = path.join(dir, "shot.png");
    writeFileSync(file, "bytes");

    shrink.mockResolvedValue({
      ok: true,
      dataUrl: "data:image/tiff;base64,QUJD",
      mime: "image/tiff",
      width: 1,
      height: 1,
      scaled: false,
      bytes: 3,
      sourceFormat: "tiff",
    });
    await expect(readImagePreview(file)).rejects.toMatchObject({
      code: IMAGE_PREVIEW_NOT_IMAGE,
    });

    shrink.mockResolvedValue({ ok: false, reason: "no-codec" });
    await expect(readImagePreview(file)).rejects.toMatchObject({
      code: IMAGE_PREVIEW_CODEC_UNAVAILABLE,
    });

    shrink.mockResolvedValue({ ok: false, reason: "too-large" });
    await expect(readImagePreview(file)).rejects.toMatchObject({
      code: IMAGE_PREVIEW_TOO_LARGE,
    });

    shrink.mockResolvedValue({ ok: false, reason: "unreadable" });
    await expect(readImagePreview(file)).rejects.toMatchObject({
      code: IMAGE_PREVIEW_NOT_IMAGE,
    });
  });

  it("rejects unreadable paths and malformed paths", async () => {
    await expect(readImagePreview(path.join(dir, "missing.png"))).rejects.toMatchObject(
      { code: IMAGE_PREVIEW_READ_FAILED },
    );
    await expect(readImagePreview("")).rejects.toMatchObject({
      code: IMAGE_PREVIEW_NOT_IMAGE,
    });
  });
});
