import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import type { IncomingUserMessage } from "../src/bridge/types.js";
import {
  FeishuAdapter,
  feishuFileTypeForFileName,
  type FeishuApiClient,
  type FeishuFileType,
  type FeishuResourceResponse,
  type FeishuUploadResponse,
} from "../src/feishu/adapter.js";

interface FakeClientOptions {
  resource?: () => Promise<FeishuResourceResponse>;
  bytes?: Buffer;
  headers?: Record<string, string>;
  isChatBusy?: (chatId: string) => boolean;
  imageResponse?: () => Promise<FeishuUploadResponse | null | undefined>;
  fileResponse?: () => Promise<FeishuUploadResponse | null | undefined>;
  messageResponse?: (payload: SentPayload) => Promise<{ code?: number; msg?: string; data?: { message_id?: string } } | undefined>;
  patchResponse?: () => Promise<{ code?: number; msg?: string } | undefined>;
}

interface PatchedPayload {
  path: { message_id: string };
  data: { content: string };
}

interface SentPayload {
  params: { receive_id_type: "chat_id" };
  data: { receive_id: string; msg_type: string; content: string };
}

interface ImageUploadCall {
  image_type: string;
  bytes: Buffer;
}

interface FileUploadCall {
  file_type: FeishuFileType;
  file_name: string;
  duration?: number;
  bytes: Buffer;
}

function readStream(stream: fs.ReadStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

function resourceResponse(
  bytes: Buffer,
  headers: Record<string, string>,
): FeishuResourceResponse {
  return {
    headers,
    getReadableStream: () => Readable.from([bytes]),
  };
}

function setup(chatId: string, options: FakeClientOptions = {}) {
  const received: Array<{ chatId: string; message: IncomingUserMessage }> = [];
  const logs: string[] = [];
  const resourceCalls: Array<{
    path: { message_id: string; file_key: string };
    params: { type: "image" | "file" };
  }> = [];
  const sent: SentPayload[] = [];
  const patched: PatchedPayload[] = [];
  const imageUploads: ImageUploadCall[] = [];
  const fileUploads: FileUploadCall[] = [];
  const client: FeishuApiClient = {
    im: {
      message: {
        create: async (payload) => {
          sent.push(payload);
          if (options.messageResponse) return await options.messageResponse(payload);
          return { code: 0 };
        },
        patch: async (payload) => {
          patched.push(payload);
          if (options.patchResponse) return await options.patchResponse();
          return { code: 0 };
        },
      },
      v1: {
        messageResource: {
          get: async (payload) => {
            resourceCalls.push(payload);
            if (options.resource) return await options.resource();
            return resourceResponse(
              options.bytes ?? Buffer.from("asset-bytes"),
              options.headers ?? {},
            );
          },
        },
        image: {
          create: async (payload) => {
            const bytes = await readStream(payload.data.image);
            imageUploads.push({
              image_type: payload.data.image_type,
              bytes,
            });
            if (options.imageResponse) return await options.imageResponse();
            return { image_key: "img_uploaded_1" };
          },
        },
        file: {
          create: async (payload) => {
            const bytes = await readStream(payload.data.file);
            fileUploads.push({
              file_type: payload.data.file_type,
              file_name: payload.data.file_name,
              ...(payload.data.duration !== undefined
                ? { duration: payload.data.duration }
                : {}),
              bytes,
            });
            if (options.fileResponse) return await options.fileResponse();
            return { file_key: "file_uploaded_1" };
          },
        },
      },
    },
  };
  const adapter = new FeishuAdapter({
    appId: "cli_test_app",
    appSecret: "test_secret",
    onMessage: (chat, message) => received.push({ chatId: chat, message }),
    isChatBusy: options.isChatBusy ?? (() => false),
    log: (...args: unknown[]) => logs.push(args.map((arg) => String(arg)).join(" ")),
    client,
  });
  return {
    adapter,
    received,
    logs,
    resourceCalls,
    sent,
    patched,
    imageUploads,
    fileUploads,
  };
}

function replyText(payload: SentPayload | undefined): string {
  if (!payload) return "";
  const parsed = JSON.parse(payload.data.content) as {
    zh_cn?: { content?: Array<Array<{ text?: string }>> };
  };
  return parsed.zh_cn?.content?.[0]?.[0]?.text ?? "";
}

const usedChatIds: string[] = [];
const tempDirs: string[] = [];

function chatId(name: string): string {
  const id = `oc_test_${name}`;
  usedChatIds.push(id);
  return id;
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-feishu-outbound-"));
  tempDirs.push(dir);
  return dir;
}

function tempFile(name: string, bytes: Buffer = Buffer.from("outbound-bytes")): string {
  const filePath = path.join(tempDir(), name);
  fs.writeFileSync(filePath, bytes);
  return filePath;
}

function sparseFile(name: string, size: number): string {
  const filePath = path.join(tempDir(), name);
  fs.writeFileSync(filePath, Buffer.from([0]));
  fs.truncateSync(filePath, size);
  return filePath;
}

afterEach(() => {
  for (const id of usedChatIds.splice(0)) {
    fs.rmSync(path.join(os.tmpdir(), "lewis-feishu", id), {
      recursive: true,
      force: true,
    });
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("FeishuAdapter", () => {
  it("delivers text messages unchanged after trimming", async () => {
    const id = chatId("text");
    const { adapter, received } = setup(id);

    await adapter.handleMessageEvent({
      message: {
        message_id: "om_text",
        chat_id: id,
        message_type: "text",
        content: JSON.stringify({ text: "  hello  " }),
      },
    });

    expect(received).toEqual([{ chatId: id, message: { text: "hello" } }]);
  });

  it("downloads image resources and reports path and mime type", async () => {
    const id = chatId("image");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const { adapter, received, resourceCalls } = setup(id, {
      bytes,
      headers: { "Content-Type": "image/png" },
    });

    await adapter.handleMessageEvent({
      message: {
        message_id: "om_image",
        chat_id: id,
        message_type: "image",
        content: JSON.stringify({ image_key: "img_key_1" }),
      },
    });

    expect(resourceCalls).toEqual([
      {
        path: { message_id: "om_image", file_key: "img_key_1" },
        params: { type: "image" },
      },
    ]);
    expect(received).toHaveLength(1);
    const message = received[0]?.message;
    expect(message?.text).toBe("");
    expect(message?.images).toHaveLength(1);
    const image = message?.images?.[0];
    expect(image?.mimeType).toBe("image/png");
    expect(image?.path.endsWith(".png")).toBe(true);
    expect(image?.path).toContain(
      path.join(os.tmpdir(), "lewis-feishu", id, "om_image"),
    );
    expect(fs.readFileSync(image?.path ?? "").equals(bytes)).toBe(true);
  });

  it("downloads files with a sanitized original name and reports the path", async () => {
    const id = chatId("file");
    const bytes = Buffer.from("file-content");
    const { adapter, received, resourceCalls } = setup(id, {
      bytes,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });

    await adapter.handleMessageEvent({
      message: {
        message_id: "om_file",
        chat_id: id,
        message_type: "file",
        content: JSON.stringify({
          file_key: "file_key_1",
          file_name: "../../nested\\test.txt",
        }),
      },
    });

    expect(resourceCalls).toEqual([
      {
        path: { message_id: "om_file", file_key: "file_key_1" },
        params: { type: "file" },
      },
    ]);
    expect(received).toHaveLength(1);
    const message = received[0]?.message;
    expect(message?.text).toBe("");
    const file = message?.files?.[0];
    expect(file?.name).toBe("test.txt");
    expect(file?.mimeType).toBe("text/plain");
    expect(file?.path).toBe(
      path.join(os.tmpdir(), "lewis-feishu", id, "om_file", "test.txt"),
    );
    expect(fs.readFileSync(file?.path ?? "").equals(bytes)).toBe(true);
  });

  it("replies with a short Chinese error and logs code/msg when download fails", async () => {
    const id = chatId("download-error");
    const { adapter, received, logs, sent } = setup(id, {
      resource: async () => {
        throw Object.assign(new Error("request failed"), {
          response: { data: { code: 234043, msg: "resource unavailable" } },
        });
      },
    });

    await adapter.handleMessageEvent({
      message: {
        message_id: "om_fail",
        chat_id: id,
        message_type: "file",
        content: JSON.stringify({ file_key: "bad_key", file_name: "doc.pdf" }),
      },
    });

    expect(received).toEqual([]);
    expect(sent).toHaveLength(1);
    const text = replyText(sent[0]);
    expect(text).toContain("doc.pdf");
    expect(text).toContain("不支持");
    expect(logs.join("\n")).toContain("234043");
    expect(logs.join("\n")).toContain("resource unavailable");
  });

  it("only logs a download failure while the chat is busy", async () => {
    const id = chatId("download-busy");
    const { adapter, received, logs, sent } = setup(id, {
      isChatBusy: () => true,
      resource: async () => {
        throw { code: 230110, msg: "message deleted" };
      },
    });

    await adapter.handleMessageEvent({
      message: {
        message_id: "om_busy_fail",
        chat_id: id,
        message_type: "image",
        content: JSON.stringify({ image_key: "deleted_image" }),
      },
    });

    expect(received).toEqual([]);
    expect(sent).toEqual([]);
    expect(logs.join("\n")).toContain("230110");
    expect(logs.join("\n")).toContain("message deleted");
  });

  it("rejects resources whose content-length exceeds 100MB without writing a file", async () => {
    const id = chatId("too-large");
    const { adapter, received, sent } = setup(id, {
      bytes: Buffer.from("small"),
      headers: {
        "Content-Type": "image/png",
        "Content-Length": String(101 * 1024 * 1024),
      },
    });

    await adapter.handleMessageEvent({
      message: {
        message_id: "om_large",
        chat_id: id,
        message_type: "image",
        content: JSON.stringify({ image_key: "large_image" }),
      },
    });

    expect(received).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(replyText(sent[0])).toContain("100MB");
    expect(fs.existsSync(path.join(os.tmpdir(), "lewis-feishu", id, "om_large"))).toBe(false);
  });

  it("flattens post rich-text messages into plain text", async () => {
    const id = chatId("post");
    const { adapter, received, sent } = setup(id);

    await adapter.handleMessageEvent({
      message: {
        message_id: "om_post",
        chat_id: id,
        message_type: "post",
        content: JSON.stringify({
          title: "标题",
          content: [
            [{ tag: "text", text: "第一段" }],
            [{ tag: "text", text: "第二" }, { tag: "text", text: "段" }],
            [{ tag: "img", image_key: "img_1" }],
          ],
        }),
      },
    });

    expect(sent).toEqual([]);
    expect(received).toHaveLength(1);
    expect(received[0].message.text).toBe("标题\n第一段\n第二段\n[图片]");
  });

  it("keeps unsupported message types out of sessions and replies in idle chats", async () => {
    const id = chatId("unsupported");
    const { adapter, received, sent } = setup(id);

    await adapter.handleMessageEvent({
      message: {
        message_id: "om_sticker",
        chat_id: id,
        message_type: "sticker",
        content: "{}",
      },
    });

    expect(received).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(replyText(sent[0])).toContain("暂不支持该消息类型");
  });
});

async function expectRejects(
  promise: Promise<unknown>,
  ...expectedParts: string[]
): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  for (const part of expectedParts) expect(message).toContain(part);
  return message;
}

describe("FeishuAdapter outbound", () => {
  it("uploads an image with a stream and sends an image message JSON payload", async () => {
    const id = chatId("out-image");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const filePath = tempFile("photo.png", bytes);
    const { adapter, sent, imageUploads, fileUploads } = setup(id, {
      imageResponse: async () => ({ image_key: "img_key_1" }),
    });

    await adapter.sendImage(id, filePath);

    expect(imageUploads).toHaveLength(1);
    expect(imageUploads[0]?.image_type).toBe("message");
    expect(imageUploads[0]?.bytes.equals(bytes)).toBe(true);
    expect(fileUploads).toHaveLength(0);
    expect(sent).toHaveLength(1);
    const payload = sent[0];
    expect(payload?.params).toEqual({ receive_id_type: "chat_id" });
    expect(payload?.data.receive_id).toBe(id);
    expect(payload?.data.msg_type).toBe("image");
    expect(typeof payload?.data.content).toBe("string");
    expect(JSON.parse(payload?.data.content ?? "")).toEqual({
      image_key: "img_key_1",
    });
    expect(payload?.data.content).toBe(JSON.stringify({ image_key: "img_key_1" }));
  });

  it("uploads a non-image file as stream and sends a file message JSON payload", async () => {
    const id = chatId("out-file");
    const bytes = Buffer.from("hello bridge");
    const filePath = tempFile("report.txt", bytes);
    const { adapter, sent, imageUploads, fileUploads } = setup(id, {
      fileResponse: async () => ({ file_key: "file_key_1" }),
    });

    await adapter.sendFile(id, filePath);

    expect(imageUploads).toHaveLength(0);
    expect(fileUploads).toHaveLength(1);
    expect(fileUploads[0]?.file_type).toBe("stream");
    expect(fileUploads[0]?.file_name).toBe("report.txt");
    expect(fileUploads[0]?.bytes.equals(bytes)).toBe(true);
    expect(sent).toHaveLength(1);
    const payload = sent[0];
    expect(payload?.params).toEqual({ receive_id_type: "chat_id" });
    expect(payload?.data.receive_id).toBe(id);
    expect(payload?.data.msg_type).toBe("file");
    expect(payload?.data.content).toBe(JSON.stringify({ file_key: "file_key_1" }));
  });

  it("maps known extensions to Feishu file_type values and falls back to stream", () => {
    expect(feishuFileTypeForFileName("a.pdf")).toBe("pdf");
    expect(feishuFileTypeForFileName("a.doc")).toBe("doc");
    expect(feishuFileTypeForFileName("a.docx")).toBe("doc");
    expect(feishuFileTypeForFileName("a.xls")).toBe("xls");
    expect(feishuFileTypeForFileName("a.xlsx")).toBe("xls");
    expect(feishuFileTypeForFileName("a.ppt")).toBe("ppt");
    expect(feishuFileTypeForFileName("a.pptx")).toBe("ppt");
    expect(feishuFileTypeForFileName("a.mp4")).toBe("mp4");
    expect(feishuFileTypeForFileName("a.opus")).toBe("opus");
    expect(feishuFileTypeForFileName("a.mp3")).toBe("stream");
    expect(feishuFileTypeForFileName("a.txt")).toBe("stream");
    expect(feishuFileTypeForFileName("README")).toBe("stream");
    expect(feishuFileTypeForFileName("A.PDF")).toBe("pdf");
  });

  it("uses the mapped file_type and file_name when uploading a document", async () => {
    const id = chatId("out-pdf");
    const filePath = tempFile("manual.PDF", Buffer.from("%PDF-1.4"));
    const { adapter, sent, fileUploads } = setup(id);

    await adapter.sendFile(id, filePath);

    expect(fileUploads[0]?.file_type).toBe("pdf");
    expect(fileUploads[0]?.file_name).toBe("manual.PDF");
    expect(sent[0]?.data.msg_type).toBe("file");
  });

  it("routes images through the image API and other files through the file API", async () => {
    const id = chatId("out-route");
    const pngPath = tempFile("chart.png", Buffer.from([1, 2, 3]));
    const textPath = tempFile("notes.md", Buffer.from("# notes"));
    const { adapter, sent, imageUploads, fileUploads } = setup(id);

    await adapter.sendFile(id, pngPath);
    await adapter.sendFile(id, textPath);

    expect(imageUploads).toHaveLength(1);
    expect(fileUploads).toHaveLength(1);
    expect(sent.map((payload) => payload.data.msg_type)).toEqual(["image", "file"]);
  });

  it("falls back to a file message for images over 10MB and honors asFile", async () => {
    const id = chatId("out-fallback");
    const bigImage = sparseFile("huge.png", 10 * 1024 * 1024 + 1);
    const smallImage = tempFile("small.png", Buffer.from([1, 2, 3]));
    const { adapter, sent, imageUploads, fileUploads, logs } = setup(id);

    await adapter.sendFile(id, bigImage);
    await adapter.sendFile(id, smallImage, { asFile: true });

    expect(imageUploads).toHaveLength(0);
    expect(fileUploads).toHaveLength(2);
    expect(fileUploads[0]?.file_type).toBe("stream");
    expect(fileUploads[0]?.file_name).toBe("huge.png");
    expect(fileUploads[1]?.file_name).toBe("small.png");
    expect(sent.map((payload) => payload.data.msg_type)).toEqual(["file", "file"]);
    expect(logs.join("\n")).toContain("10MB");
  });

  it("accepts wrapped { code, msg, data } upload responses as well as direct data", async () => {
    const id = chatId("out-wrapped");
    const pngPath = tempFile("wrapped.png", Buffer.from([1]));
    const txtPath = tempFile("wrapped.txt", Buffer.from("x"));
    const { adapter, sent } = setup(id, {
      imageResponse: async () => ({
        code: 0,
        msg: "success",
        data: { image_key: "img_wrapped" },
      }),
      fileResponse: async () => ({
        code: 0,
        msg: "success",
        data: { file_key: "file_wrapped" },
      }),
    });

    await adapter.sendFile(id, pngPath);
    await adapter.sendFile(id, txtPath);

    expect(JSON.parse(sent[0]?.data.content ?? "")).toEqual({
      image_key: "img_wrapped",
    });
    expect(JSON.parse(sent[1]?.data.content ?? "")).toEqual({
      file_key: "file_wrapped",
    });
  });

  it("rejects missing, directory and empty files with the path in the message", async () => {
    const id = chatId("out-invalid");
    const { adapter, sent, imageUploads, fileUploads } = setup(id);
    const missing = path.join(tempDir(), "missing.png");
    const directory = tempDir();
    const empty = tempFile("empty.txt", Buffer.alloc(0));

    await expectRejects(adapter.sendImage(id, missing), "文件不存在", missing);
    await expectRejects(adapter.sendFile(id, directory), "目录", directory);
    await expectRejects(adapter.sendFile(id, empty), "0 字节", empty);

    expect(sent).toEqual([]);
    expect(imageUploads).toHaveLength(0);
    expect(fileUploads).toHaveLength(0);
  });

  it("rejects images over 10MB and files over 30MB before uploading", async () => {
    const id = chatId("out-limits");
    const { adapter, sent, imageUploads, fileUploads } = setup(id);
    const bigImage = sparseFile("big.png", 10 * 1024 * 1024 + 1);
    const bigFile = sparseFile("big.pdf", 30 * 1024 * 1024 + 1);

    await expectRejects(adapter.sendImage(id, bigImage), "10MB", bigImage);
    await expectRejects(adapter.sendFile(id, bigFile), "30MB", bigFile);

    expect(sent).toEqual([]);
    expect(imageUploads).toHaveLength(0);
    expect(fileUploads).toHaveLength(0);
  });

  it("throws upload code/msg when Feishu rejects an image or file upload", async () => {
    const id = chatId("out-upload-error");
    const pngPath = tempFile("bad.png", Buffer.from([1]));
    const txtPath = tempFile("bad.txt", Buffer.from("x"));
    const imageSetup = setup(id, {
      imageResponse: async () => ({ code: 230001, msg: "invalid image" }),
    });
    await expectRejects(
      imageSetup.adapter.sendImage(id, pngPath),
      "230001",
      "invalid image",
    );
    expect(imageSetup.sent).toEqual([]);

    const fileSetup = setup(id, {
      fileResponse: async () => ({ code: 234001, msg: "invalid file" }),
    });
    await expectRejects(
      fileSetup.adapter.sendFile(id, txtPath),
      "234001",
      "invalid file",
    );
    expect(fileSetup.sent).toEqual([]);
  });

  it("throws code/msg when sending the image/file message itself fails", async () => {
    const id = chatId("out-send-error");
    const pngPath = tempFile("ok.png", Buffer.from([1]));
    const { adapter } = setup(id, {
      messageResponse: async () => ({ code: 230002, msg: "bot not in chat" }),
    });

    await expectRejects(
      adapter.sendImage(id, pngPath),
      "230002",
      "bot not in chat",
    );
  });

  it("sends an interactive card and returns its message id", async () => {
    const id = chatId("card-send");
    const card = { schema: "2.0", body: { elements: [] } };
    const { adapter, sent } = setup(id, {
      messageResponse: async () => ({ code: 0, data: { message_id: "om_card_1" } }),
    });

    const messageId = await adapter.sendCard(id, card);

    expect(messageId).toBe("om_card_1");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.data).toEqual({
      receive_id: id,
      msg_type: "interactive",
      content: JSON.stringify(card),
    });
  });

  it("throws code/msg when Feishu rejects a card send or patch", async () => {
    const id = chatId("card-error");
    const card = { schema: "2.0", body: { elements: [] } };
    const sendSetup = setup(id, {
      messageResponse: async () => ({ code: 230099, msg: "card invalid" }),
    });
    await expectRejects(sendSetup.adapter.sendCard(id, card), "230099", "card invalid");

    const patchSetup = setup(id, {
      patchResponse: async () => ({ code: 230100, msg: "message not found" }),
    });
    await expectRejects(
      patchSetup.adapter.updateCard("om_card_1", card),
      "230100",
      "message not found",
    );
  });

  it("patches an existing card message in place", async () => {
    const id = chatId("card-patch");
    const card = { schema: "2.0", body: { elements: [{ tag: "markdown" }] } };
    const { adapter, patched, sent } = setup(id);

    await adapter.updateCard("om_card_1", card);

    expect(sent).toEqual([]);
    expect(patched).toEqual([
      { path: { message_id: "om_card_1" }, data: { content: JSON.stringify(card) } },
    ]);
  });

  it("throws upload code/msg when the SDK throws on non-2xx upload", async () => {
    const id = chatId("out-upload-throw");
    const txtPath = tempFile("throw.txt", Buffer.from("x"));
    const { adapter, sent } = setup(id, {
      fileResponse: async () => {
        throw Object.assign(new Error("Request failed with status code 400"), {
          response: { data: { code: 234003, msg: "file too large" } },
        });
      },
    });

    await expectRejects(
      adapter.sendFile(id, txtPath),
      "234003",
      "file too large",
    );
    expect(sent).toEqual([]);
  });
});
