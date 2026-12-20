import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/** MCP server name used in daemon tool prefixes: mcp__feishu__sendFile. */
export const FEISHU_MCP_SERVER_NAME = "feishu";

export type SendOutboundFile = (chatId: string, filePath: string) => Promise<void>;

export interface SendFileMcpServerOptions {
  /** Delivers one validated absolute file path to the bound Feishu chat. */
  sendFile: SendOutboundFile;
  /** Bind address; loopback by default so the tool is never exposed off-host. */
  host?: string;
  /** TCP port; 0 (default) picks a free ephemeral port. */
  port?: number;
  log?: (...args: unknown[]) => void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface PathProblem {
  requested: string;
  reason: string;
}

async function validatePaths(
  requestedPaths: string[],
): Promise<{ valid: string[]; problems: PathProblem[] }> {
  const valid: string[] = [];
  const problems: PathProblem[] = [];
  for (const requested of requestedPaths) {
    if (typeof requested !== "string" || requested.trim().length === 0) {
      problems.push({ requested: String(requested), reason: "不是绝对路径" });
      continue;
    }
    if (!path.isAbsolute(requested)) {
      problems.push({ requested, reason: "不是绝对路径" });
      continue;
    }
    let stats: fs.Stats;
    try {
      stats = await fs.promises.stat(requested);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        problems.push({ requested, reason: "文件不存在" });
      } else {
        problems.push({
          requested,
          reason: `无法访问：${errorMessage(error)}`,
        });
      }
      continue;
    }
    if (stats.isDirectory()) {
      problems.push({ requested, reason: "是目录，不是文件" });
      continue;
    }
    if (!stats.isFile()) {
      problems.push({ requested, reason: "不是普通文件" });
      continue;
    }
    valid.push(requested);
  }
  return { valid, problems };
}

function formatProblems(problems: PathProblem[]): string {
  return problems
    .map((problem) => `${problem.requested}（${problem.reason}）`)
    .join("；");
}

function textResult(text: string, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text }],
    ...(isError ? { isError: true } : {}),
  };
}

async function runSendFile(
  chatId: string,
  filePathInput: string | string[],
  sendFile: SendOutboundFile,
): Promise<CallToolResult> {
  const requestedPaths = Array.isArray(filePathInput)
    ? filePathInput
    : [filePathInput];
  if (requestedPaths.length === 0) {
    return textResult("未指定文件：filePath 为空数组，未发送任何文件。");
  }

  const { valid, problems } = await validatePaths(requestedPaths);
  const skipped = [...problems];
  const sent: string[] = [];
  const failed: PathProblem[] = [];
  for (const filePath of valid) {
    try {
      await sendFile(chatId, filePath);
      sent.push(filePath);
    } catch (error) {
      failed.push({ requested: filePath, reason: errorMessage(error) });
    }
  }

  const parts: string[] = [];
  if (sent.length > 0) {
    const names = sent.map((filePath) => path.basename(filePath)).join(", ");
    parts.push(`已发送 ${sent.length} 个文件到当前飞书会话：${names}`);
  }
  if (skipped.length > 0) {
    parts.push(`跳过：${formatProblems(skipped)}`);
  }
  if (failed.length > 0) {
    parts.push(`失败：${formatProblems(failed)}`);
  }
  if (sent.length === 0) {
    return textResult(`未能发送文件：${parts.join("；")}`, true);
  }
  return textResult(parts.join("；"), skipped.length > 0 || failed.length > 0);
}

function createServerForChat(
  chatId: string,
  sendFile: SendOutboundFile,
): McpServer {
  const server = new McpServer(
    { name: "lewis-feishu", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "Feishu bridge MCP server. Use sendFile to deliver local files/images to the current Feishu chat.",
    },
  );
  server.registerTool(
    "sendFile",
    {
      title: "Send File(s) to Current Feishu Chat",
      description:
        "Send one or more local files to the current Feishu conversation. " +
        "Every path must be an absolute path on the machine running the lewis bridge. " +
        "Images (jpg/jpeg/png/webp/gif/bmp/ico/tiff/heic, <=10MB) are sent as Feishu image messages; " +
        "other files are sent as file messages (<=30MB). Pass a single path or an array of paths.",
      inputSchema: {
        filePath: z
          .union([z.string(), z.array(z.string())])
          .describe(
            "Absolute path to a file, or an array of absolute paths, to send to the current chat.",
          ),
      },
      annotations: {
        title: "Send File",
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ filePath }): Promise<CallToolResult> =>
      await runSendFile(chatId, filePath, sendFile),
  );
  return server;
}

/**
 * Loopback HTTP MCP server exposing `sendFile`, with one endpoint per Feishu
 * chat: `http://127.0.0.1:<port>/mcp/<chatId>`. The chat is bound by the URL,
 * so the agent never has to pass or guess a chat id.
 *
 * Stateless: every request gets a fresh McpServer + transport pair, which is
 * closed when the request completes.
 */
export class SendFileMcpServer {
  private readonly options: SendFileMcpServerOptions;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly log: (...args: unknown[]) => void;
  private server?: http.Server;
  private actualPort?: number;

  constructor(options: SendFileMcpServerOptions) {
    this.options = options;
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    this.log = options.log ?? (() => {});
  }

  get port(): number | undefined {
    return this.actualPort;
  }

  get baseUrl(): string | undefined {
    if (this.actualPort === undefined) return undefined;
    return `http://${this.host}:${this.actualPort}`;
  }

  urlForChat(chatId: string): string {
    const baseUrl = this.baseUrl;
    if (!baseUrl) throw new Error("SendFile MCP server is not started");
    return `${baseUrl}/mcp/${encodeURIComponent(chatId)}`;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        reject(error);
      };
      server.once("error", onError);
      server.listen(this.requestedPort, this.host, () => {
        server.removeListener("error", onError);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new Error("SendFile MCP server did not bind to a TCP port");
    }
    this.server = server;
    this.actualPort = address.port;
    this.log(
      "feishu sendFile MCP server listening",
      `${this.baseUrl}/mcp/<chatId>`,
    );
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.actualPort = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${this.host}`);
    const match = /^\/mcp\/([^/]+)\/?$/.exec(url.pathname);
    if (!match) {
      this.writeJson(res, 404, { error: "Not found: expected /mcp/<chatId>" });
      return;
    }
    if (req.method !== "POST") {
      this.writeJson(res, 405, { error: "Method not allowed: use POST" });
      return;
    }
    let chatId: string;
    try {
      chatId = decodeURIComponent(match[1] ?? "");
    } catch {
      this.writeJson(res, 400, { error: "Invalid chatId encoding" });
      return;
    }
    if (!chatId) {
      this.writeJson(res, 404, { error: "Missing chatId" });
      return;
    }

    const server = createServerForChat(chatId, this.options.sendFile);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      this.log("mcp request failed", chatId, errorMessage(error));
      if (!res.headersSent) {
        this.writeJson(res, 500, {
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      await server.close().catch((error: unknown) => {
        this.log("mcp server close failed", errorMessage(error));
      });
    }
  }

  private writeJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
  ): void {
    if (res.headersSent) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  }
}
