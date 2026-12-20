/**
 * JsonRpcConnection — one JSON-RPC connection over a Readable/Writable pair,
 * dispatching to a shared AgentBridge.
 *
 * One instance per DaemonServer client connection (a unix socket or a Windows
 * named pipe). The AgentBridge owns all session/agent state, so any number of
 * connections can share it — a detached client loses nothing and every session
 * keeps running on the daemon side.
 */

import readline from "readline";
import type { Readable, Writable } from "stream";
import { AgentBridge } from "./agentBridge.js";
import {
  type ClientNotificationMethod,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type JsonRpcNotification,
  type RequestMethod,
  PARSE_ERROR,
  INVALID_REQUEST,
  INTERNAL_ERROR,
  isRequest,
  isNotification,
} from "./protocol.js";

export class JsonRpcConnection {
  private rl: readline.Interface | undefined;
  private started = false;

  constructor(
    private input: Readable,
    private output: Writable,
    private bridge: AgentBridge,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;

    this.rl = readline.createInterface({
      input: this.input,
      crlfDelay: Infinity,
    });

    // readline re-emits input errors on the Interface; error handling on the
    // underlying stream is the owner's job (the daemon keeps running on a
    // client reset), so swallow them here.
    this.rl.on("error", () => {});

    this.rl.on("line", (line: string) => {
      this.handleLine(line).catch((err) => {
        // Should never reach here — handleLine catches internally
        this.sendResponse(null, undefined, {
          code: INTERNAL_ERROR,
          message: `Unhandled error: ${(err as Error).message}`,
        });
      });
    });

    this.rl.on("close", () => {
      this.started = false;
      // A client hanging up ends only this connection: the bridge keeps every
      // session running for the next client that attaches.
    });
  }

  stop(): void {
    this.rl?.close();
    this.rl = undefined;
    this.started = false;
  }

  async handleLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.sendResponse(null, undefined, {
        code: PARSE_ERROR,
        message: "Parse error: invalid JSON",
      });
      return;
    }

    if (isRequest(msg)) {
      await this.handleRequest(msg);
    } else if (isNotification(msg)) {
      this.handleNotification(msg);
    } else {
      // Echo back the id if the message has one, otherwise null
      const id =
        typeof msg === "object" &&
        msg !== null &&
        "id" in msg &&
        (typeof (msg as { id: unknown }).id === "number" ||
          typeof (msg as { id: unknown }).id === "string")
          ? (msg as { id: number | string }).id
          : null;
      this.sendResponse(id, undefined, {
        code: INVALID_REQUEST,
        message: "Invalid request: must have 'method' field",
      });
    }
  }

  private async handleRequest(msg: JsonRpcRequest): Promise<void> {
    try {
      // The boundary and the only cast: JSON-RPC `method` is untrusted input.
      // Anything outside the union still reaches the bridge and is answered by
      // its `default:` branch with -32601 — the type stops at this line, and no
      // runtime allow-list is duplicated here.
      const result = await this.bridge.handleRequest(
        msg.method as RequestMethod,
        msg.params,
        msg.sessionId,
      );
      this.sendResponse(msg.id, result);
    } catch (err) {
      const code =
        err && typeof err === "object" && "code" in err
          ? (err as { code: number }).code
          : INTERNAL_ERROR;
      const message = err instanceof Error ? err.message : String(err);
      this.sendResponse(msg.id, undefined, { code, message });
    }
  }

  private handleNotification(msg: JsonRpcNotification): void {
    try {
      this.bridge.handleNotification(
        msg.method as ClientNotificationMethod,
        msg.params,
      );
    } catch (err) {
      // Notifications don't get responses, but we log to stderr
      process.stderr.write(
        `Error handling notification ${msg.method}: ${(err as Error).message}\n`,
      );
    }
  }

  // ── Output helpers ────────────────────────────────────────────

  sendResponse(
    id: number | string | null,
    result?: unknown,
    error?: { code: number; message: string },
  ): void {
    const response: JsonRpcResponse = { id };
    if (error) {
      response.error = error;
    } else {
      response.result = result ?? null;
    }
    this.write(response);
  }

  sendNotification(method: string, params?: unknown, sessionId?: string): void {
    const notification: JsonRpcNotification = { method, params };
    if (sessionId) notification.sessionId = sessionId;
    this.write(notification);
  }

  private write(obj: JsonRpcResponse | JsonRpcNotification): void {
    this.output.write(JSON.stringify(obj) + "\n");
  }
}
