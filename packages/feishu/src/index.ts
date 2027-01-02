import fs from "node:fs";

import { ChatBridge } from "./bridge/chatBridge.js";
import { createBridgeDaemon } from "./bridge/bridgeDaemon.js";
import { SessionStore } from "./bridge/sessions.js";
import { loadConfig } from "./config.js";
import { FeishuAdapter } from "./feishu/adapter.js";
import { hasLoosePermissions, loadCredentials } from "./feishu/creds.js";
import {
  FEISHU_MCP_SERVER_NAME,
  SendFileMcpServer,
} from "./mcp/sendFileServer.js";

function log(...args: unknown[]): void {
  console.log(new Date().toISOString(), ...args);
}

async function main(): Promise<void> {
  const initialConfig = loadConfig();
  const credentials = loadCredentials(initialConfig.credsPath);
  const config = loadConfig(process.env, credentials.workdir);
  if (hasLoosePermissions(config.credsPath)) {
    log(`warning: ${config.credsPath} is readable by other users; chmod 600 is recommended`);
  }
  if (!fs.existsSync(config.workdir)) {
    fs.mkdirSync(config.workdir, { recursive: true });
    log(`created workdir=${config.workdir}`);
  }

  const daemon = createBridgeDaemon({
    socketPath: config.daemonSocket,
    lewisBin: config.lewisBin,
    log,
  });
  const sessions = new SessionStore(config.sessionsPath);

  let adapter: FeishuAdapter | undefined;
  const sendFile = async (chatId: string, filePath: string): Promise<void> => {
    if (!adapter) throw new Error("Feishu adapter is not ready");
    await adapter.sendFile(chatId, filePath);
  };
  let mcpServer = new SendFileMcpServer({
    sendFile,
    log,
    port: config.mcpPort,
  });
  try {
    await mcpServer.start();
  } catch (error) {
    if (config.mcpPort === 0) throw error;
    log(
      `warning: feishu sendFile MCP server could not bind fixed port ${config.mcpPort}, falling back to an ephemeral port:`,
      String(error),
    );
    mcpServer = new SendFileMcpServer({ sendFile, log, port: 0 });
    await mcpServer.start();
  }

  const bridge = new ChatBridge({
    daemon,
    sessions,
    send: async (chatId, text) => {
      if (!adapter) throw new Error("Feishu adapter is not ready");
      await adapter.sendText(chatId, text);
    },
    sendCard: async (chatId, card) => {
      if (!adapter) throw new Error("Feishu adapter is not ready");
      return await adapter.sendCard(chatId, card);
    },
    updateCard: async (messageId, card) => {
      if (!adapter) throw new Error("Feishu adapter is not ready");
      await adapter.updateCard(messageId, card);
    },
    workdir: config.workdir,
    permissionMode: config.permissionMode,
    turnTimeoutMs: config.turnTimeoutMs,
    mcpServersForChat: (chatId) => ({
      [FEISHU_MCP_SERVER_NAME]: {
        type: "http",
        url: mcpServer.urlForChat(chatId),
      },
    }),
    logger: log,
  });
  adapter = new FeishuAdapter({
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    onMessage: (chatId, message) => bridge.handleIncomingMessage(chatId, message),
    isChatBusy: (chatId) => bridge.isBusy(chatId),
    log,
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log("shutting down", signal);
    bridge.stop();
    adapter?.stop();
    daemon.dispose();
    void mcpServer
      .stop()
      .catch((error: unknown) => log("mcp server stop failed", String(error)))
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await adapter.start();
  log(
    "feishu bridge started",
    `workdir=${config.workdir}`,
    `socket=${config.daemonSocket}`,
    `sessions=${config.sessionsPath}`,
    `mcp=${mcpServer.baseUrl ?? "unknown"}/mcp/<chatId>`,
  );

  // Best-effort startup notice so each known chat knows the bridge is back.
  const startedAt = new Date().toLocaleString("zh-CN", { hour12: false });
  for (const chatId of sessions.chatIds()) {
    void adapter.sendText(chatId, `Lewis bridge 已启动（${startedAt}），会话已恢复，可以直接发消息。`).catch((error: unknown) => {
      log(`startup notice failed for ${chatId}`, String(error));
    });
  }
}

main().catch((error: unknown) => {
  console.error("feishu bridge failed to start:", error);
  process.exit(1);
});
