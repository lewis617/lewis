import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import type { IncomingUserMessage } from "../src/bridge/types.js";
import {
  FeishuAdapter,
  type FeishuApiClient,
  type FeishuResourceResponse,
} from "../src/feishu/adapter.js";

interface FakeClientOptions {
  resource?: () => Promise<FeishuResourceResponse>;
  bytes?: Buffer;
  headers?: Record<string, string>;
  isChatBusy?: (chatId: string) => boolean;
}

interface SentPayload {
  params: { receive_id_type: "chat_id" };
  data: { receive_id: string; msg_type: string; content: string };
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
  const client: FeishuApiClient = {
    im: {
      message: {
        create: async (payload) => {
          sent.push(payload);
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
  return { adapter, received, logs, resourceCalls, sent };
}

function replyText(payload: SentPayload | undefined): string {
  if (!payload) return "";
  const parsed = JSON.parse(payload.data.content) as {
    zh_cn?: { content?: Array<Array<{ text?: string }>> };
  };
  return parsed.zh_cn?.content?.[0]?.[0]?.text ?? "";
}

const usedChatIds: string[] = [];

function chatId(name: string): string {
  const id = `oc_test_${name}`;
  usedChatIds.push(id);
  return id;
}

afterEach(() => {
  for (const id of usedChatIds.splice(0)) {
    fs.rmSync(path.join(os.tmpdir(), "lewis-feishu", id), {
      recursive: true,
      force: true,
    });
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
