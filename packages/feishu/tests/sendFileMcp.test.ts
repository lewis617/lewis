import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import {
  FeishuAdapter,
  type FeishuApiClient,
  type FeishuResourceResponse,
} from "../src/feishu/adapter.js";
import {
  SendFileMcpServer,
  type SendOutboundFile,
} from "../src/mcp/sendFileServer.js";

const tempDirs: string[] = [];
const clients: Client[] = [];
const servers: SendFileMcpServer[] = [];

function tempFile(name: string, bytes: Buffer = Buffer.from("mcp-bytes")): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-feishu-mcp-"));
  tempDirs.push(dir);
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, bytes);
  return filePath;
}

async function startServer(sendFile: SendOutboundFile): Promise<SendFileMcpServer> {
  const server = new SendFileMcpServer({ sendFile });
  await server.start();
  servers.push(server);
  return server;
}

async function connect(url: string): Promise<Client> {
  const client = new Client({ name: "feishu-mcp-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  clients.push(client);
  return client;
}

interface ToolResult {
  text: string;
  isError: boolean;
}

async function callSendFile(
  client: Client,
  filePath: string | string[],
): Promise<ToolResult> {
  const result = await client.callTool({
    name: "sendFile",
    arguments: { filePath },
  });
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .map((item) =>
      item && typeof item === "object" && "text" in item && typeof item.text === "string"
        ? item.text
        : "",
    )
    .join("\n");
  return { text, isError: Boolean(result.isError) };
}

function consumeStream(stream: fs.ReadStream): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.on("data", () => {});
    stream.on("end", () => resolve());
    stream.on("error", reject);
  });
}

function fakeFeishuClient() {
  const messages: Array<{
    receive_id: string;
    msg_type: string;
    content: string;
  }> = [];
  const imageUploads: Array<{ image_type: string }> = [];
  const fileUploads: Array<{ file_type: string; file_name: string }> = [];
  const client: FeishuApiClient = {
    im: {
      message: {
        create: async (payload) => {
          messages.push(payload.data);
          return { code: 0 };
        },
        patch: async () => ({ code: 0 }),
      },
      v1: {
        messageResource: {
          get: async (): Promise<FeishuResourceResponse> => {
            throw new Error("messageResource.get is not used in this test");
          },
        },
        image: {
          create: async (payload) => {
            await consumeStream(payload.data.image);
            imageUploads.push({ image_type: payload.data.image_type });
            return { image_key: "img_from_mcp" };
          },
        },
        file: {
          create: async (payload) => {
            await consumeStream(payload.data.file);
            fileUploads.push({
              file_type: payload.data.file_type,
              file_name: payload.data.file_name,
            });
            return { file_key: "file_from_mcp" };
          },
        },
      },
    },
  };
  return { client, messages, imageUploads, fileUploads };
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.close().catch(() => {});
  }
  for (const server of servers.splice(0)) {
    await server.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SendFileMcpServer", () => {
  it("binds the tool to the chat id in the URL and sends a single file", async () => {
    const calls: Array<{ chatId: string; filePath: string }> = [];
    const filePath = tempFile("single.txt");
    const server = await startServer(async (chatId, file) => {
      calls.push({ chatId, filePath: file });
    });

    const client = await connect(server.urlForChat("oc_chat_alpha"));
    const result = await callSendFile(client, filePath);

    expect(result.isError).toBe(false);
    expect(result.text).toContain("已发送 1 个文件");
    expect(result.text).toContain("single.txt");
    expect(calls).toEqual([{ chatId: "oc_chat_alpha", filePath }]);
  });

  it("binds each URL to its own chat id", async () => {
    const calls: Array<{ chatId: string; filePath: string }> = [];
    const first = tempFile("a.txt");
    const second = tempFile("b.txt");
    const server = await startServer(async (chatId, file) => {
      calls.push({ chatId, filePath: file });
    });

    const clientA = await connect(server.urlForChat("oc_chat_a"));
    const clientB = await connect(server.urlForChat("oc_chat_b"));
    await callSendFile(clientA, first);
    await callSendFile(clientB, second);

    expect(calls).toEqual([
      { chatId: "oc_chat_a", filePath: first },
      { chatId: "oc_chat_b", filePath: second },
    ]);
  });

  it("sends an array of paths one by one in order", async () => {
    const calls: Array<{ chatId: string; filePath: string }> = [];
    const first = tempFile("one.txt");
    const second = tempFile("two.pdf");
    const server = await startServer(async (chatId, file) => {
      calls.push({ chatId, filePath: file });
    });

    const client = await connect(server.urlForChat("oc_chat_batch"));
    const result = await callSendFile(client, [first, second]);

    expect(result.isError).toBe(false);
    expect(result.text).toContain("已发送 2 个文件");
    expect(calls.map((call) => call.filePath)).toEqual([first, second]);
    expect(calls.every((call) => call.chatId === "oc_chat_batch")).toBe(true);
  });

  it("routes images to the image API and other files to the file API through the adapter", async () => {
    const pngPath = tempFile("chart.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const txtPath = tempFile("notes.txt", Buffer.from("hello"));
    const fake = fakeFeishuClient();
    const adapter = new FeishuAdapter({
      appId: "cli_test",
      appSecret: "secret",
      onMessage: () => {},
      isChatBusy: () => false,
      client: fake.client,
    });
    const server = await startServer((chatId, filePath) =>
      adapter.sendFile(chatId, filePath),
    );

    const client = await connect(server.urlForChat("oc_chat_media"));
    const result = await callSendFile(client, [pngPath, txtPath]);

    expect(result.isError).toBe(false);
    expect(fake.imageUploads).toEqual([{ image_type: "message" }]);
    expect(fake.fileUploads).toEqual([
      { file_type: "stream", file_name: "notes.txt" },
    ]);
    expect(fake.messages).toHaveLength(2);
    expect(fake.messages[0]?.receive_id).toBe("oc_chat_media");
    expect(fake.messages[0]?.msg_type).toBe("image");
    expect(JSON.parse(fake.messages[0]?.content ?? "")).toEqual({
      image_key: "img_from_mcp",
    });
    expect(fake.messages[1]?.msg_type).toBe("file");
    expect(JSON.parse(fake.messages[1]?.content ?? "")).toEqual({
      file_key: "file_from_mcp",
    });
  });

  it("returns an error for relative, missing and directory paths", async () => {
    const calls: string[] = [];
    const server = await startServer(async (_chatId, file) => {
      calls.push(file);
    });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-feishu-mcp-dir-"));
    tempDirs.push(directory);
    const missing = path.join(directory, "missing.txt");
    const client = await connect(server.urlForChat("oc_chat_errors"));

    const relative = await callSendFile(client, "relative/file.txt");
    expect(relative.isError).toBe(true);
    expect(relative.text).toContain("不是绝对路径");
    expect(relative.text).toContain("relative/file.txt");

    const absent = await callSendFile(client, missing);
    expect(absent.isError).toBe(true);
    expect(absent.text).toContain(missing);
    expect(absent.text).toContain("文件不存在");

    const dir = await callSendFile(client, directory);
    expect(dir.isError).toBe(true);
    expect(dir.text).toContain(directory);
    expect(dir.text).toContain("目录");
    expect(calls).toEqual([]);
  });

  it("sends valid paths while reporting skipped and failed ones", async () => {
    const calls: string[] = [];
    const good = tempFile("good.txt");
    const failing = tempFile("failing.txt");
    const missing = path.join(path.dirname(good), "missing.txt");
    const server = await startServer(async (_chatId, filePath) => {
      if (filePath === failing) throw new Error("模拟上传失败");
      calls.push(filePath);
    });
    const client = await connect(server.urlForChat("oc_chat_partial"));

    const result = await callSendFile(client, [good, missing, failing]);

    expect(result.isError).toBe(true);
    expect(result.text).toContain("已发送 1 个文件");
    expect(result.text).toContain("good.txt");
    expect(result.text).toContain("跳过");
    expect(result.text).toContain(missing);
    expect(result.text).toContain("文件不存在");
    expect(result.text).toContain("失败");
    expect(result.text).toContain(failing);
    expect(result.text).toContain("模拟上传失败");
    expect(calls).toEqual([good]);
  });

  it("reports failure when the adapter rejects a not-absolute path or missing file", async () => {
    const good = tempFile("ok.txt");
    const calls: string[] = [];
    const server = await startServer(async (_chatId, filePath) => {
      if (!fs.existsSync(filePath)) throw new Error(`文件不存在：${filePath}`);
      calls.push(filePath);
    });
    const client = await connect(server.urlForChat("oc_chat_adapter_error"));
    const result = await callSendFile(client, good);

    expect(result.isError).toBe(false);
    expect(calls).toEqual([good]);
  });

  it("treats an empty array as a no-op success", async () => {
    const calls: string[] = [];
    const server = await startServer(async (_chatId, filePath) => {
      calls.push(filePath);
    });
    const client = await connect(server.urlForChat("oc_chat_empty"));

    const result = await callSendFile(client, []);

    expect(result.isError).toBe(false);
    expect(result.text).toContain("未指定文件");
    expect(calls).toEqual([]);
  });

  it("encodes chat ids into the URL and rejects unknown paths", async () => {
    const server = await startServer(async () => {});
    expect(server.baseUrl?.startsWith("http://127.0.0.1:")).toBe(true);
    expect(server.urlForChat("oc/a b")).toBe(
      `${server.baseUrl}/mcp/oc%2Fa%20b`,
    );

    const response = await fetch(`${server.baseUrl}/unknown`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(response.status).toBe(404);
  });

  it("closes its listener on stop", async () => {
    const server = new SendFileMcpServer({ sendFile: async () => {} });
    await server.start();
    const url = server.urlForChat("oc_chat_stop");
    expect(server.port).toBeGreaterThan(0);
    await server.stop();
    expect(server.port).toBeUndefined();
    expect(() => server.urlForChat("oc_chat_stop")).toThrow("not started");
    await expect(server.stop()).resolves.toBeUndefined();
    await expect(
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      }),
    ).rejects.toBeTruthy();
  });
});
