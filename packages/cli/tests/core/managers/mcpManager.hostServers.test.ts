import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { McpManager } from "@core/managers/mcpManager.js";
import { Container } from "@core/utils/container.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerConfig } from "@core/types/index.js";

vi.mock("@modelcontextprotocol/sdk/client/index.js");
vi.mock("@modelcontextprotocol/sdk/client/stdio.js");
vi.mock("@modelcontextprotocol/sdk/client/sse.js");
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js");
vi.mock("fs");
vi.mock("@core/utils/mcpOAuth/index.js", () => ({
  McpOAuthService: vi.fn(function () {
    return {
      prepare: vi.fn(async () => undefined),
      close: vi.fn(async () => {}),
      authState: vi.fn(() => ({ pending: false, unavailable: false })),
      clearPending: vi.fn(),
    };
  }),
  mcpOAuthStorePath: () => "/fake/mcp-oauth.json",
  MCP_OAUTH_AUTH_REQUIRED_TEXT: "需要授权",
  MCP_OAUTH_CALLBACK_UNAVAILABLE_TEXT: "本机无法启动 OAuth 回调端口",
}));

const OLD_URL = "http://127.0.0.1:33095/mcp/chat-1";
const NEW_URL = "http://127.0.0.1:41891/mcp/chat-1";

interface MockTransport {
  close: ReturnType<typeof vi.fn>;
  onerror: unknown;
  onclose: (() => void) | null;
}

interface MockClient {
  connect: ReturnType<typeof vi.fn>;
  listTools: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  getInstructions: ReturnType<typeof vi.fn>;
}

describe("McpManager.applyHostServers", () => {
  let manager: McpManager;
  let transports: MockTransport[];
  let clients: MockClient[];
  let connectError: Error | undefined;
  let seenStatuses: Array<string | undefined>;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { promises: fs } = await import("fs");
    vi.mocked(fs.readFile).mockRejectedValue(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
    );

    connectError = undefined;
    seenStatuses = [];
    transports = [];
    clients = [];
    vi.mocked(Client).mockImplementation(function () {
      const client = {
        connect: vi.fn(async () => {
          if (connectError) {
            const error = connectError;
            connectError = undefined;
            throw error;
          }
        }),
        listTools: vi.fn().mockResolvedValue({
          tools: [
            {
              name: "sendFile",
              description: "send",
              inputSchema: { type: "object" },
            },
          ],
        }),
        close: vi.fn().mockResolvedValue(undefined),
        getInstructions: vi.fn().mockReturnValue(undefined),
      };
      clients.push(client);
      return client as never;
    });
    vi.mocked(StreamableHTTPClientTransport).mockImplementation(function () {
      const transport: MockTransport = {
        close: vi.fn().mockResolvedValue(undefined),
        onerror: null,
        onclose: null,
      };
      transports.push(transport);
      return transport as never;
    });

    manager = new McpManager(new Container(), {
      mcpServers: { feishu: { type: "http", url: OLD_URL } },
      callbacks: {
        onMcpServersChange: (servers) => {
          seenStatuses.push(
            servers.find((server) => server.name === "feishu")?.status,
          );
        },
      },
    });
    await manager.initialize("/fake/workdir", false);
  });

  afterEach(async () => {
    await manager.cleanup();
    vi.restoreAllMocks();
  });

  it("re-dials a changed host server on its new URL and exposes the transition", async () => {
    await manager.connectServer("feishu");
    expect(manager.getServer("feishu")?.status).toBe("connected");
    expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(1);
    expect(vi.mocked(StreamableHTTPClientTransport).mock.calls[0][0]).toEqual(
      new URL(OLD_URL),
    );
    seenStatuses = [];

    await manager.applyHostServers({
      feishu: { type: "http", url: NEW_URL },
    });
    await manager.waitForTurnDials(1000);

    // Old connection torn down, new one dialed against the new address.
    expect(transports[0].close).toHaveBeenCalled();
    expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(2);
    expect(vi.mocked(StreamableHTTPClientTransport).mock.calls[1][0]).toEqual(
      new URL(NEW_URL),
    );
    const server = manager.getServer("feishu");
    expect(server?.status).toBe("connected");
    expect(server?.config.url).toBe(NEW_URL);
    expect(server?.rawConfig?.url).toBe(NEW_URL);
    expect(server?.toolCount).toBe(1);
    // The post-teardown state is published as reconnecting before connected.
    expect(seenStatuses).toContain("reconnecting");
    expect(seenStatuses.indexOf("reconnecting")).toBeLessThan(
      seenStatuses.indexOf("connected"),
    );
  });

  it("keeps the live connection when a re-attach sends the same declaration", async () => {
    await manager.connectServer("feishu");
    expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(1);

    await manager.applyHostServers({
      feishu: { type: "http", url: OLD_URL },
    });

    expect(transports[0].close).not.toHaveBeenCalled();
    expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(1);
    expect(manager.getServer("feishu")?.status).toBe("connected");
  });

  it("ignores metadata-only differences such as scope when comparing declarations", async () => {
    await manager.connectServer("feishu");
    expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(1);

    await manager.applyHostServers({
      feishu: {
        type: "http",
        url: OLD_URL,
        scope: "project",
        pluginRoot: "/fake/plugin",
      } as unknown as McpServerConfig,
    });

    expect(transports[0].close).not.toHaveBeenCalled();
    expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(1);
    expect(manager.getServer("feishu")?.status).toBe("connected");
  });

  it("adds a server the live manager did not have yet without dropping the others", async () => {
    await manager.connectServer("feishu");
    expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(1);

    await manager.applyHostServers({
      feishu: { type: "http", url: OLD_URL },
      later: { type: "http", url: NEW_URL },
    });
    await manager.waitForTurnDials(1000);

    expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(2);
    expect(vi.mocked(StreamableHTTPClientTransport).mock.calls[1][0]).toEqual(
      new URL(NEW_URL),
    );
    expect(manager.getServer("later")?.config.url).toBe(NEW_URL);
    expect(manager.getServer("later")?.status).toBe("connected");
    expect(manager.getServer("feishu")?.config.url).toBe(OLD_URL);
    expect(transports[0].close).not.toHaveBeenCalled();
  });

  it("disconnects and forgets a server that vanished from the declaration, with no reconnect left behind", async () => {
    await manager.connectServer("feishu");
    const transport = transports[0];
    // Arm a pending reconnect timer first: removal must cancel it.
    (
      manager as unknown as { scheduleReconnect: (name: string) => void }
    ).scheduleReconnect("feishu");
    const internal = manager as unknown as {
      reconnectTimers: Map<string, unknown>;
    };
    expect(internal.reconnectTimers.size).toBe(1);

    await manager.applyHostServers({});

    expect(transport.close).toHaveBeenCalled();
    expect(manager.getServer("feishu")).toBeUndefined();
    expect(manager.getConfig()?.mcpServers).not.toHaveProperty("feishu");
    expect(internal.reconnectTimers.size).toBe(0);

    // A late close from the torn-down transport must not arm a timer either.
    transport.onclose?.();
    expect(internal.reconnectTimers.size).toBe(0);
    await manager.waitForTurnDials(50);
    expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(1);
  });

  it("surfaces a failed redial as a visible error status", async () => {
    await manager.connectServer("feishu");
    connectError = new Error("fetch failed");

    await manager.applyHostServers({
      feishu: { type: "http", url: NEW_URL },
    });
    await manager.waitForTurnDials(1000);

    const server = manager.getServer("feishu");
    expect(server?.config.url).toBe(NEW_URL);
    expect(server?.status).toBe("error");
    expect(server?.error).toContain("fetch failed");
  });
});
