import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import * as lark from "@larksuiteoapi/node-sdk";

import { chunkText, collapseWhitespace } from "../bridge/render.js";
import type {
  FileAttachment,
  ImageAttachment,
  IncomingUserMessage,
} from "../bridge/types.js";

export interface FeishuAdapterOptions {
  appId: string;
  appSecret: string;
  onMessage: (chatId: string, message: IncomingUserMessage) => void;
  isChatBusy: (chatId: string) => boolean;
  log?: (...args: unknown[]) => void;
  /** Injectable SDK client for tests; production constructs a real Client. */
  client?: FeishuApiClient;
}

interface IncomingEventMessage {
  message_id?: string;
  chat_id?: string;
  message_type?: string;
  content?: string;
}

interface SendResponse {
  code?: number;
  msg?: string;
  data?: { message_id?: string };
  /** A fake/alternate client may hand back the unwrapped message row instead. */
  message_id?: string;
}

export interface FeishuResourceResponse {
  getReadableStream: () => Readable;
  headers?: unknown;
}

export type FeishuFileType =
  | "opus"
  | "mp4"
  | "pdf"
  | "doc"
  | "xls"
  | "ppt"
  | "stream";

/**
 * Upload responses seen through the bridge.
 *
 * The SDK returns the unwrapped `data` object (`{ image_key }` / `{ file_key }`)
 * and throws on non-2xx HTTP responses; a fake/alternate client may also return
 * the raw body `{ code, msg, data }`, so both shapes are accepted.
 */
export interface FeishuUploadResponse {
  code?: number;
  msg?: string;
  data?: {
    image_key?: string;
    file_key?: string;
  };
  image_key?: string;
  file_key?: string;
}

export interface FeishuApiClient {
  im: {
    message: {
      create: (payload: {
        params: { receive_id_type: "chat_id" };
        data: {
          receive_id: string;
          msg_type: string;
          content: string;
        };
      }) => Promise<SendResponse | undefined>;
      /** Update an already-sent card message in place. */
      patch: (payload: {
        path: { message_id: string };
        data: { content: string };
      }) => Promise<SendResponse | undefined>;
    };
    v1: {
      messageResource: {
        get: (payload: {
          path: { message_id: string; file_key: string };
          params: { type: "image" | "file" };
        }) => Promise<FeishuResourceResponse>;
      };
      image: {
        create: (payload: {
          data: {
            image_type: "message";
            image: fs.ReadStream;
          };
        }) => Promise<FeishuUploadResponse | null | undefined>;
      };
      file: {
        create: (payload: {
          data: {
            file_type: FeishuFileType;
            file_name: string;
            duration?: number;
            file: fs.ReadStream;
          };
        }) => Promise<FeishuUploadResponse | null | undefined>;
      };
    };
  };
}

const MAX_RESOURCE_BYTES = 100 * 1024 * 1024;
const MAX_OUTBOUND_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_OUTBOUND_FILE_BYTES = 30 * 1024 * 1024;
const TEMP_ROOT_NAME = "lewis-feishu";

/** Extensions the Feishu image upload API accepts (SVG is not supported). */
const OUTBOUND_IMAGE_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".webp",
  ".gif",
  ".bmp",
  ".ico",
  ".tif",
  ".tiff",
  ".heic",
]);

const FILE_TYPE_BY_EXTENSION: Record<string, FeishuFileType> = {
  ".pdf": "pdf",
  ".doc": "doc",
  ".docx": "doc",
  ".xls": "xls",
  ".xlsx": "xls",
  ".ppt": "ppt",
  ".pptx": "ppt",
  ".mp4": "mp4",
  ".opus": "opus",
};

/** Map a local file name to the Feishu upload `file_type` enum. */
export function feishuFileTypeForFileName(fileName: string): FeishuFileType {
  return FILE_TYPE_BY_EXTENSION[path.extname(fileName).toLowerCase()] ?? "stream";
}

/** Whether the file should be sent as an image message when possible. */
export function isFeishuImageFileName(fileName: string): boolean {
  return OUTBOUND_IMAGE_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

class FeishuOutboundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeishuOutboundError";
  }
}

interface OutboundFileInfo {
  path: string;
  name: string;
  size: number;
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/tiff": ".tiff",
  "image/svg+xml": ".svg",
};

const EXTENSION_MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".svg": "image/svg+xml",
};

class ResourceDownloadError extends Error {
  readonly code?: string | number;

  constructor(message: string, code?: string | number) {
    super(message);
    this.name = "ResourceDownloadError";
    this.code = code;
  }
}

interface ErrorDetails {
  code?: string | number;
  msg: string;
}

function parseContent(raw: string | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}") as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Malformed event content is treated as an empty object.
  }
  return {};
}

/**
 * Flatten a Feishu `post` (rich text) message body into plain text.
 *
 * The event payload is flat (`{ title, content: [[element, ...], ...] }`),
 * while the API also accepts locale-wrapped forms (`{ zh_cn: { ... } }`);
 * both are handled. Unknown element tags are skipped rather than failing.
 */
function extractPostText(parsed: Record<string, unknown>): string {
  const raw = "content" in parsed && "title" in parsed
    ? parsed
    : (parsed.zh_cn ?? parsed.en_us ?? parsed.ja_jp ?? parsed);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
  const body = raw as Record<string, unknown>;
  const lines: string[] = [];
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (title) lines.push(title);
  const paragraphs = Array.isArray(body.content) ? body.content : [];
  for (const paragraph of paragraphs) {
    if (!Array.isArray(paragraph)) continue;
    const parts: string[] = [];
    for (const element of paragraph) {
      if (!element || typeof element !== "object") continue;
      const el = element as Record<string, unknown>;
      if (typeof el.text === "string") {
        parts.push(el.text);
      } else if (el.tag === "img" || el.tag === "media") {
        parts.push(el.tag === "img" ? "[图片]" : "[视频]");
      }
    }
    const line = parts.join("").trim();
    if (line) lines.push(line);
  }
  return lines.join("\n").trim();
}

function safeSegment(value: string | undefined): string {
  const cleaned = (value ?? "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "");
  return cleaned || "unknown";
}

/** Strip directory components and characters that are unsafe in a file name. */
export function sanitizeFileName(fileName: string | undefined): string {
  const base = (fileName ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = Array.from(base)
    .map((ch) =>
      ch.charCodeAt(0) < 0x20 || '<>:"|?*'.includes(ch) ? "_" : ch,
    )
    .join("")
    .replace(/^\.+/, "")
    .trim();
  if (!cleaned) return "file";
  return cleaned.length > 200 ? cleaned.slice(-200) : cleaned;
}

function tempDirFor(chatId: string, messageId: string): string {
  return path.join(
    os.tmpdir(),
    TEMP_ROOT_NAME,
    safeSegment(chatId),
    safeSegment(messageId),
  );
}

function getHeader(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== "object") return undefined;
  const record = headers as Record<string, unknown>;
  const maybeGet = record.get;
  if (typeof maybeGet === "function") {
    try {
      const value = (maybeGet as (key: string) => unknown).call(headers, name);
      if (typeof value === "string" && value) return value;
      if (typeof value === "number") return String(value);
    } catch {
      // Fall through to object inspection.
    }
  }
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() !== name.toLowerCase()) continue;
    if (typeof value === "string") return value;
    if (typeof value === "number") return String(value);
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
  }
  return undefined;
}

function normalizeMimeType(raw: string | undefined): string | undefined {
  const mime = (raw ?? "").split(";")[0]?.trim().toLowerCase();
  return mime || undefined;
}

function imageMeta(
  contentType: string | undefined,
  fileKey: string,
): { extension: string; mimeType: string } {
  const rawMime = normalizeMimeType(contentType);
  if (rawMime?.startsWith("image/")) {
    const mappedExtension = IMAGE_EXTENSIONS[rawMime];
    const keyExtension = path.extname(fileKey).toLowerCase();
    const extension =
      mappedExtension ??
      (EXTENSION_MIME_TYPES[keyExtension] ? keyExtension : ".img");
    return { extension, mimeType: rawMime };
  }
  const keyExtension = path.extname(fileKey).toLowerCase();
  if (EXTENSION_MIME_TYPES[keyExtension]) {
    return {
      extension: keyExtension,
      mimeType: EXTENSION_MIME_TYPES[keyExtension],
    };
  }
  return {
    extension: ".img",
    mimeType: rawMime || "application/octet-stream",
  };
}

function detailsFromUnknown(error: unknown): ErrorDetails {
  if (error instanceof ResourceDownloadError) {
    return { code: error.code, msg: error.message };
  }
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const response =
      record.response && typeof record.response === "object"
        ? (record.response as Record<string, unknown>)
        : undefined;
    const rawData = response?.data;
    let nested: Record<string, unknown> | undefined;
    if (rawData && typeof rawData === "object" && !Array.isArray(rawData)) {
      nested = rawData as Record<string, unknown>;
    } else if (typeof rawData === "string") {
      try {
        const parsed = JSON.parse(rawData) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          nested = parsed as Record<string, unknown>;
        }
      } catch {
        // Ignore non-JSON error bodies.
      }
    }
    let code: string | number | undefined;
    let msg: string | undefined;
    for (const source of [nested, record]) {
      if (!source) continue;
      if (
        code === undefined &&
        (typeof source.code === "string" || typeof source.code === "number")
      ) {
        code = source.code;
      }
      if (!msg && typeof source.msg === "string" && source.msg) {
        msg = source.msg;
      }
      if (!msg && typeof source.message === "string" && source.message) {
        msg = source.message;
      }
    }
    if (msg) return { code, msg };
    const status = response?.status;
    if (typeof status === "number") {
      return { code, msg: `HTTP ${status}` };
    }
  }
  if (error instanceof Error) {
    return { msg: error.message };
  }
  return { msg: String(error) };
}

function resourceErrorText(details: ErrorDetails, kind: "image" | "file"): string {
  if (details.code === "too_large") return "资源超过 100MB 上限";
  if (details.code === "missing_message_id") return "消息缺少 message_id";
  if (details.code === "missing_key") {
    return kind === "image" ? "消息缺少 image_key" : "消息缺少 file_key";
  }
  const code = details.code === undefined ? "" : String(details.code);
  if (code === "234043") return "该消息资源不支持下载";
  if (code === "230110") return "消息已删除，无法下载";
  if (code === "234038") return "该消息受保密限制，无法下载";
  if (code === "234009") return "外部群消息资源无法下载";
  if (code === "234004") return "机器人不在会话中，无法下载";
  const cleanMessage = collapseWhitespace(details.msg);
  const brief =
    cleanMessage.length > 120
      ? cleanMessage.slice(0, 120) + "…"
      : cleanMessage;
  if (code && brief) return `下载失败（错误码 ${code}）：${brief}`;
  if (code) return `下载失败（错误码 ${code}）`;
  if (brief) return `下载失败：${brief}`;
  return "下载失败";
}

function outboundErrorText(
  details: ErrorDetails,
  action: "上传" | "发送" | "更新",
  label: "图片" | "文件" | "卡片",
): string {
  const code = details.code === undefined ? "" : String(details.code);
  const cleanMessage = collapseWhitespace(details.msg);
  const brief =
    cleanMessage.length > 160
      ? cleanMessage.slice(0, 160) + "…"
      : cleanMessage;
  if (code && brief) return `${action}${label}失败（错误码 ${code}）：${brief}`;
  if (code) return `${action}${label}失败（错误码 ${code}）`;
  if (brief) return `${action}${label}失败：${brief}`;
  return `${action}${label}失败`;
}

async function inspectOutboundPath(filePath: string): Promise<OutboundFileInfo> {
  let stats: fs.Stats;
  try {
    stats = await fs.promises.stat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new FeishuOutboundError(`文件不存在：${filePath}`);
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new FeishuOutboundError(`无法访问文件 ${filePath}：${reason}`);
  }
  if (!stats.isFile()) {
    throw new FeishuOutboundError(`路径不是普通文件（可能是目录）：${filePath}`);
  }
  if (stats.size === 0) {
    throw new FeishuOutboundError(`文件大小为 0 字节，无法发送：${filePath}`);
  }
  return {
    path: filePath,
    name: path.basename(filePath) || "file",
    size: stats.size,
  };
}

function assertOutboundSize(
  info: OutboundFileInfo,
  limitBytes: number,
  label: "图片" | "文件",
): void {
  if (info.size <= limitBytes) return;
  const limitMb = Math.round(limitBytes / (1024 * 1024));
  const actualMb = (info.size / (1024 * 1024)).toFixed(1);
  throw new FeishuOutboundError(
    `${label}超过飞书 ${limitMb}MB 上限（当前 ${actualMb}MB）：${info.path}`,
  );
}

function parseUploadResponse(
  response: FeishuUploadResponse | null | undefined,
  keyName: "image_key" | "file_key",
  label: "图片" | "文件",
): string {
  if (response && typeof response.code === "number" && response.code !== 0) {
    throw new FeishuOutboundError(
      outboundErrorText(
        { code: response.code, msg: response.msg ?? "" },
        "上传",
        label,
      ),
    );
  }
  const direct = response ? response[keyName] : undefined;
  const nested = response?.data ? response.data[keyName] : undefined;
  const key =
    typeof direct === "string" && direct
      ? direct
      : typeof nested === "string" && nested
        ? nested
        : "";
  if (!key) {
    throw new FeishuOutboundError(`上传${label}失败：飞书响应中缺少 ${keyName}`);
  }
  return key;
}

/**
 * Feishu channel adapter: long-connection event ingress (`im.message.receive_v1`)
 * for text/image/file messages, plus outgoing post/markdown replies with a
 * plain-text fallback, and outbound image/file uploads.
 *
 * Image/file resources are downloaded to
 * `os.tmpdir()/lewis-feishu/<chatId>/<messageId>/` and referenced by local path
 * (images as `UserImage.path`, files appended to the turn text). Temporary
 * files are intentionally kept after the turn: the agent may still read them,
 * and the bridge does not delete them eagerly.
 */
export class FeishuAdapter {
  private readonly options: FeishuAdapterOptions;
  private readonly log: (...args: unknown[]) => void;
  private readonly client: FeishuApiClient;
  private readonly seenMessageIds = new Set<string>();
  private wsClient?: lark.WSClient;

  constructor(options: FeishuAdapterOptions) {
    this.options = options;
    this.log = options.log ?? (() => {});
    this.client =
      options.client ??
      (new lark.Client({
        appId: options.appId,
        appSecret: options.appSecret,
        appType: lark.AppType.SelfBuild,
        domain: lark.Domain.Feishu,
      }) as unknown as FeishuApiClient);
  }

  async start(): Promise<void> {
    const wsClient = new lark.WSClient({
      appId: this.options.appId,
      appSecret: this.options.appSecret,
      loggerLevel: lark.LoggerLevel.info,
    });
    this.wsClient = wsClient;
    const eventDispatcher = new lark.EventDispatcher({}).register({
      "im.message.receive_v1": async (data: unknown) => {
        await this.handleMessageEvent(data);
      },
    });
    await wsClient.start({ eventDispatcher });
  }

  stop(): void {
    if (!this.wsClient) return;
    try {
      this.wsClient.close({ force: true });
    } catch (error) {
      this.log("ws close failed", error instanceof Error ? error.message : String(error));
    }
  }

  async handleMessageEvent(data: unknown): Promise<void> {
    const event = (data ?? {}) as { message?: IncomingEventMessage };
    const message = event.message;
    const chatId = message?.chat_id;
    if (!chatId) return;
    const messageId = message?.message_id;
    if (messageId) {
      if (this.seenMessageIds.has(messageId)) return;
      this.seenMessageIds.add(messageId);
      // Bounded dedupe window: long-running bridges should not grow forever.
      if (this.seenMessageIds.size > 2_000) {
        const oldest = this.seenMessageIds.values().next().value;
        if (oldest) this.seenMessageIds.delete(oldest);
      }
    }

    const messageType = message?.message_type;
    if (messageType === "text") {
      const parsed = parseContent(message?.content);
      const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
      if (!text) return;
      this.options.onMessage(chatId, { text });
      return;
    }
    if (messageType === "post") {
      const parsed = parseContent(message?.content);
      const text = extractPostText(parsed);
      if (!text) return;
      this.options.onMessage(chatId, { text });
      return;
    }
    if (messageType === "image" || messageType === "file") {
      await this.handleResourceMessage(chatId, message, messageType);
      return;
    }
    this.log("skip unsupported message", messageType ?? "unknown");
    if (!this.options.isChatBusy(chatId)) {
      void this.sendText(
        chatId,
        "暂不支持该消息类型（目前支持文本、富文本、图片和文件）",
      ).catch((error: unknown) => {
        this.log("unsupported reply failed", error instanceof Error ? error.message : String(error));
      });
    }
  }

  private async handleResourceMessage(
    chatId: string,
    message: IncomingEventMessage,
    kind: "image" | "file",
  ): Promise<void> {
    const messageId =
      typeof message.message_id === "string" ? message.message_id : "";
    const content = parseContent(message.content);
    const keyName = kind === "image" ? "image_key" : "file_key";
    const rawKey = content[keyName];
    const fileKey = typeof rawKey === "string" ? rawKey.trim() : "";
    const rawFileName = content.file_name;
    const originalFileName =
      typeof rawFileName === "string" && rawFileName ? rawFileName : undefined;
    try {
      if (!messageId) {
        throw new ResourceDownloadError(
          "message is missing message_id",
          "missing_message_id",
        );
      }
      if (!fileKey) {
        throw new ResourceDownloadError(
          `message is missing ${keyName}`,
          "missing_key",
        );
      }
      if (kind === "image") {
        const image = await this.downloadImage(chatId, messageId, fileKey);
        this.options.onMessage(chatId, { text: "", images: [image] });
      } else {
        const file = await this.downloadFile(
          chatId,
          messageId,
          fileKey,
          originalFileName,
        );
        this.options.onMessage(chatId, { text: "", files: [file] });
      }
    } catch (error) {
      const details = detailsFromUnknown(error);
      this.log(
        "resource download failed",
        kind,
        messageId || "(no message id)",
        details.code ?? "no-code",
        details.msg,
      );
      if (!this.options.isChatBusy(chatId)) {
        const label = kind === "image" ? "图片" : "文件";
        const name =
          kind === "file" && originalFileName
            ? `「${sanitizeFileName(originalFileName)}」`
            : "";
        await this.sendText(
          chatId,
          `${label}${name}下载失败：${resourceErrorText(details, kind)}`,
        ).catch((sendError: unknown) => {
          this.log(
            "resource error reply failed",
            sendError instanceof Error ? sendError.message : String(sendError),
          );
        });
      }
    }
  }

  private async requestResource(
    messageId: string,
    fileKey: string,
    kind: "image" | "file",
  ): Promise<{ stream: Readable; headers: unknown }> {
    const response = await this.client.im.v1.messageResource.get({
      path: { message_id: messageId, file_key: fileKey },
      params: { type: kind },
    });
    const headers = response.headers;
    const stream = response.getReadableStream();
    const declaredLength = Number(getHeader(headers, "content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RESOURCE_BYTES) {
      stream.destroy();
      throw new ResourceDownloadError(
        "resource exceeds 100MB limit",
        "too_large",
      );
    }
    return { stream, headers };
  }

  private async downloadImage(
    chatId: string,
    messageId: string,
    fileKey: string,
  ): Promise<ImageAttachment> {
    const { stream, headers } = await this.requestResource(
      messageId,
      fileKey,
      "image",
    );
    const meta = imageMeta(getHeader(headers, "content-type"), fileKey);
    const dir = tempDirFor(chatId, messageId);
    const fileName = `image-${Date.now()}-${randomBytes(3).toString("hex")}${meta.extension}`;
    const filePath = path.join(dir, fileName);
    await this.saveResourceStream(stream, dir, filePath);
    return { path: filePath, mimeType: meta.mimeType };
  }

  private async downloadFile(
    chatId: string,
    messageId: string,
    fileKey: string,
    originalFileName: string | undefined,
  ): Promise<FileAttachment> {
    const { stream, headers } = await this.requestResource(
      messageId,
      fileKey,
      "file",
    );
    const dir = tempDirFor(chatId, messageId);
    const name = sanitizeFileName(originalFileName);
    const filePath = path.join(dir, name);
    await this.saveResourceStream(stream, dir, filePath);
    const mimeType = normalizeMimeType(getHeader(headers, "content-type"));
    return {
      path: filePath,
      name,
      ...(mimeType ? { mimeType } : {}),
    };
  }

  private async saveResourceStream(
    stream: Readable,
    dir: string,
    filePath: string,
  ): Promise<void> {
    try {
      await fs.promises.mkdir(dir, { recursive: true });
    } catch (error) {
      stream.destroy();
      throw error;
    }
    let bytes = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > MAX_RESOURCE_BYTES) {
          callback(new ResourceDownloadError("resource exceeds 100MB limit", "too_large"));
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(stream, limiter, fs.createWriteStream(filePath));
    } catch (error) {
      try {
        await fs.promises.rm(filePath, { force: true });
      } catch {
        // Best-effort cleanup of a partial download.
      }
      throw error;
    }
  }

  /**
   * Validate and upload a local image for a message (`image_type=message`).
   * Local checks enforce existence, regular file, non-empty and <= 10MB.
   */
  async uploadImage(filePath: string): Promise<string> {
    const info = await inspectOutboundPath(filePath);
    assertOutboundSize(info, MAX_OUTBOUND_IMAGE_BYTES, "图片");
    return this.performImageUpload(info);
  }

  /**
   * Validate and upload a local file as a file message resource.
   * Local checks enforce existence, regular file, non-empty and <= 30MB.
   * `file_type` is derived from the file extension unless overridden.
   */
  async uploadFile(
    filePath: string,
    options: { fileType?: FeishuFileType; fileName?: string } = {},
  ): Promise<string> {
    const info = await inspectOutboundPath(filePath);
    assertOutboundSize(info, MAX_OUTBOUND_FILE_BYTES, "文件");
    return this.performFileUpload(info, options);
  }

  /** Upload an image and send it to the chat as an `image` message. */
  async sendImage(chatId: string, filePath: string): Promise<void> {
    const imageKey = await this.uploadImage(filePath);
    await this.sendOutboundMessage(
      chatId,
      "image",
      JSON.stringify({ image_key: imageKey }),
      "图片",
    );
  }

  /**
   * Upload and send a local file to the chat. Supported image extensions are
   * sent as image messages when <= 10MB; a larger image falls back to a file
   * message (<= 30MB). Pass `{ asFile: true }` to always send as a file.
   */
  async sendFile(
    chatId: string,
    filePath: string,
    options: { asFile?: boolean } = {},
  ): Promise<void> {
    const info = await inspectOutboundPath(filePath);
    if (!options.asFile && isFeishuImageFileName(info.name)) {
      if (info.size <= MAX_OUTBOUND_IMAGE_BYTES) {
        const imageKey = await this.performImageUpload(info);
        await this.sendOutboundMessage(
          chatId,
          "image",
          JSON.stringify({ image_key: imageKey }),
          "图片",
        );
        return;
      }
      if (info.size > MAX_OUTBOUND_FILE_BYTES) {
        assertOutboundSize(info, MAX_OUTBOUND_FILE_BYTES, "文件");
      }
      this.log(
        "image exceeds 10MB image limit, sending as file",
        info.path,
        info.size,
      );
    } else {
      assertOutboundSize(info, MAX_OUTBOUND_FILE_BYTES, "文件");
    }
    const fileKey = await this.performFileUpload(info);
    await this.sendOutboundMessage(
      chatId,
      "file",
      JSON.stringify({ file_key: fileKey }),
      "文件",
    );
  }

  private async performImageUpload(info: OutboundFileInfo): Promise<string> {
    const stream = fs.createReadStream(info.path);
    let response: FeishuUploadResponse | null | undefined;
    try {
      response = await this.client.im.v1.image.create({
        data: { image_type: "message", image: stream },
      });
    } catch (error) {
      stream.destroy();
      const details = detailsFromUnknown(error);
      throw new FeishuOutboundError(outboundErrorText(details, "上传", "图片"));
    }
    return parseUploadResponse(response, "image_key", "图片");
  }

  private async performFileUpload(
    info: OutboundFileInfo,
    options: { fileType?: FeishuFileType; fileName?: string } = {},
  ): Promise<string> {
    const fileType = options.fileType ?? feishuFileTypeForFileName(info.name);
    const fileName = options.fileName ?? info.name;
    const stream = fs.createReadStream(info.path);
    let response: FeishuUploadResponse | null | undefined;
    try {
      response = await this.client.im.v1.file.create({
        data: {
          file_type: fileType,
          file_name: fileName,
          file: stream,
        },
      });
    } catch (error) {
      stream.destroy();
      const details = detailsFromUnknown(error);
      throw new FeishuOutboundError(outboundErrorText(details, "上传", "文件"));
    }
    return parseUploadResponse(response, "file_key", "文件");
  }

  private async sendOutboundMessage(
    chatId: string,
    msgType: "image" | "file",
    content: string,
    label: "图片" | "文件",
  ): Promise<void> {
    let response: SendResponse | undefined;
    try {
      response = await this.client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: msgType,
          content,
        },
      });
    } catch (error) {
      const details = detailsFromUnknown(error);
      throw new FeishuOutboundError(outboundErrorText(details, "发送", label));
    }
    if (response && typeof response.code === "number" && response.code !== 0) {
      throw new FeishuOutboundError(
        outboundErrorText(
          { code: response.code, msg: response.msg ?? "" },
          "发送",
          label,
        ),
      );
    }
  }

  /**
   * Send one interactive card and resolve to its message id — the handle
   * `updateCard` patches. Throws `FeishuOutboundError` when Feishu rejects it.
   */
  async sendCard(
    chatId: string,
    card: Record<string, unknown>,
  ): Promise<string | undefined> {
    let response: SendResponse | undefined;
    try {
      response = (await this.client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: "interactive",
          content: JSON.stringify(card),
        },
      })) as SendResponse | undefined;
    } catch (error) {
      const details = detailsFromUnknown(error);
      throw new FeishuOutboundError(outboundErrorText(details, "发送", "卡片"));
    }
    if (response && typeof response.code === "number" && response.code !== 0) {
      throw new FeishuOutboundError(
        outboundErrorText(
          { code: response.code, msg: response.msg ?? "" },
          "发送",
          "卡片",
        ),
      );
    }
    return response?.data?.message_id ?? response?.message_id;
  }

  /** Replace a card message's content in place (Feishu `im.message.patch`). */
  async updateCard(
    messageId: string,
    card: Record<string, unknown>,
  ): Promise<void> {
    let response: SendResponse | undefined;
    try {
      response = (await this.client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      })) as SendResponse | undefined;
    } catch (error) {
      const details = detailsFromUnknown(error);
      throw new FeishuOutboundError(outboundErrorText(details, "更新", "卡片"));
    }
    if (response && typeof response.code === "number" && response.code !== 0) {
      throw new FeishuOutboundError(
        outboundErrorText(
          { code: response.code, msg: response.msg ?? "" },
          "更新",
          "卡片",
        ),
      );
    }
  }

  async sendText(chatId: string, text: string): Promise<void> {
    for (const part of chunkText(text)) {
      const post = { zh_cn: { content: [[{ tag: "md", text: part }]] } };
      const response = (await this.client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: {
          receive_id: chatId,
          msg_type: "post",
          content: JSON.stringify(post),
        },
      })) as SendResponse | undefined;
      if (response && typeof response.code === "number" && response.code !== 0) {
        this.log("post reply failed, falling back to text", response.code, response.msg);
        const fallback = (await this.client.im.message.create({
          params: { receive_id_type: "chat_id" },
          data: {
            receive_id: chatId,
            msg_type: "text",
            content: JSON.stringify({ text: part }),
          },
        })) as SendResponse | undefined;
        if (fallback && typeof fallback.code === "number" && fallback.code !== 0) {
          this.log("text reply failed", fallback.code, fallback.msg);
        }
      }
    }
  }
}
