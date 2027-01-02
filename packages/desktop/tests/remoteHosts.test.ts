import { describe, expect, it, afterEach } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import {
  REMOTE_FILE_MARKER,
  REMOTE_FILE_MAX_BYTES,
  REMOTE_FILE_MAX_LINES,
  RemoteHostUnreachableError,
  buildBundleShaProbeScript,
  buildDaemonAliveCommand,
  buildDaemonProbeScript,
  buildDaemonStartCommand,
  buildKillDaemonCommand,
  buildPushReceiveCommand,
  buildReadRemoteFileCommand,
  describeError,
  lastMeaningfulLine,
  localDaemonEndpointPath,
  parseRemoteFileOutput,
  remoteCliRootDir,
  remoteCliShimPath,
  remoteDaemonSocketPath,
  remoteRuntimeDir,
  remoteRuntimeNodePath,
  startTcpEndpointProxy,
  stripAnsiEscapes,
} from "../src/main/remoteHosts";

describe("remoteHosts", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("builds remote POSIX paths under ~/.lewis", () => {
    expect(remoteCliRootDir("/home/u")).toBe("/home/u/.lewis/cli");
    expect(remoteCliShimPath("/home/u")).toBe("/home/u/.lewis/cli/bin/lewis.js");
    expect(remoteDaemonSocketPath("/home/u")).toBe(
      "/home/u/.lewis/daemon.sock",
    );
    expect(remoteRuntimeDir("/home/u")).toBe("/home/u/.lewis/runtime/node");
    expect(remoteRuntimeNodePath("/home/u")).toBe(
      "/home/u/.lewis/runtime/node/bin/node",
    );
  });

  it("maps host ids to a local endpoint path", () => {
    const endpoint = localDaemonEndpointPath("wsl:Ubuntu 24");
    if (process.platform === "win32") {
      expect(endpoint).toBe("\\\\.\\pipe\\lewis-daemon-wsl_Ubuntu_24");
    } else {
      expect(endpoint).toBe(
        path.join(os.tmpdir(), "lewis-daemon-wsl_Ubuntu_24.sock"),
      );
    }
  });

  it("strips ANSI / job-control noise", () => {
    expect(stripAnsiEscapes("\u001b[31mred\u001b[0m plain")).toBe("red plain");
    expect(lastMeaningfulLine("a\n\nb\n  \n")).toBe("b");
    expect(
      describeError({ stderr: "bash: no job control in this shell\nreal error\n" }),
    ).toBe("real error");
    expect(describeError(new Error("boom"))).toBe("boom");
  });

  it("formats unreachable errors per host kind", () => {
    expect(new RemoteHostUnreachableError("dev-box", new Error("timeout")).message).toBe(
      "Cannot reach host dev-box: timeout",
    );
    expect(
      new RemoteHostUnreachableError("wsl:Ubuntu", new Error("gone")).message,
    ).toBe("Cannot reach WSL distro 'Ubuntu': gone");
  });

  it("builds bundle probe, push, daemon and file commands", () => {
    const runtime = "/home/u/.lewis/runtime/node/bin/node";
    const probe = buildBundleShaProbeScript("/home/u/.lewis/cli");
    expect(probe).toContain("node -e");
    expect(probe).toContain("dist/bundle/lewis.mjs");
    expect(probe).toContain("'/home/u/.lewis/cli'");
    const managedProbe = buildBundleShaProbeScript(
      "/home/u/.lewis/cli",
      runtime,
    );
    expect(managedProbe).toBe(
      "'" + runtime + "' -e " + probe.slice("node -e ".length),
    );
    const push = buildPushReceiveCommand("/home/u/.lewis/cli");
    expect(push).toContain("tar -xf - -C '/home/u/.lewis/cli.new'");
    expect(push).toContain("chmod +x '/home/u/.lewis/cli.new/bin/lewis.js'");
    expect(push).toContain("rm -rf '/home/u/.lewis/cli/dist'");
    expect(push).toContain("mv '/home/u/.lewis/cli.new/dist' '/home/u/.lewis/cli/dist'");
    expect(push).toContain(
      "mv -f '/home/u/.lewis/cli.new/bin/lewis.js' '/home/u/.lewis/cli/bin/lewis.js'",
    );
    expect(push).toContain(
      "mv -f '/home/u/.lewis/cli.new/package.json' '/home/u/.lewis/cli/package.json'",
    );
    const start = buildDaemonStartCommand("/h/bin/lewis.js", "/h/.lewis/d.sock");
    expect(start).toBe(
      "nohup node '/h/bin/lewis.js' --daemon '/h/.lewis/d.sock' </dev/null >/dev/null 2>&1 &",
    );
    expect(
      buildDaemonStartCommand("/h/bin/lewis.js", "/h/.lewis/d.sock", runtime),
    ).toBe(
      "nohup '" +
        runtime +
        "' '/h/bin/lewis.js' --daemon '/h/.lewis/d.sock' </dev/null >/dev/null 2>&1 &",
    );
    expect(buildDaemonProbeScript("/h/d.sock")).toContain("require('net')");
    expect(buildDaemonAliveCommand("/h/d.sock").startsWith("node -e '")).toBe(
      true,
    );
    expect(
      buildDaemonAliveCommand("/h/d.sock", runtime).startsWith(
        "'" + runtime + "' -e '",
      ),
    ).toBe(true);
    expect(buildKillDaemonCommand("/h/d.sock")).toContain("[l]ewis.*--daemon.*/h/d.sock");
    const read = buildReadRemoteFileCommand("~/notes/a.txt");
    expect(read).toContain("'~/notes/a.txt'");
    expect(read).toContain(REMOTE_FILE_MARKER);
    expect(read).toContain(String(REMOTE_FILE_MAX_BYTES));
    expect(read).toContain(String(REMOTE_FILE_MAX_LINES));
    expect(read).toContain("exit 3");
    expect(read).toContain("exit 4");
  });

  it("replaces the remote CLI entry by entry so node_modules survives", () => {
    const push = buildPushReceiveCommand("/home/u/.lewis/cli");
    // No whole-directory swap: the remote CLI's own node_modules/ lives in the
    // same dir and must never be moved or deleted.
    expect(push).not.toContain(".old");
    expect(push).not.toContain("node_modules");
    expect(push).not.toContain("mv '/home/u/.lewis/cli'");
    expect(push).toContain("mkdir -p '/home/u/.lewis/cli.new' '/home/u/.lewis/cli/bin'");
    expect(push.endsWith("rm -rf '/home/u/.lewis/cli.new'")).toBe(true);
  });

  it("parses text, truncated, image and binary file payloads", () => {
    const text = [
      "\u001b[32mbanner\u001b[0m",
      "motd line",
      REMOTE_FILE_MARKER,
      "type=text",
      "mime=text/plain",
      "total=12",
      "truncated=0",
      "aGVsbG8=",
      "",
    ].join("\n");
    expect(parseRemoteFileOutput(text)).toEqual({
      type: "text",
      mime: "text/plain",
      totalLines: 12,
      truncated: false,
      contentBase64: "aGVsbG8=",
    });
    const truncated = [
      REMOTE_FILE_MARKER,
      "type=text",
      "mime=text/markdown",
      "total=5000",
      "truncated=1",
      "YWJj",
    ].join("\n");
    expect(parseRemoteFileOutput(truncated)).toMatchObject({
      type: "text",
      mime: "text/markdown",
      totalLines: 5000,
      truncated: true,
      contentBase64: "YWJj",
    });
    const image = [
      REMOTE_FILE_MARKER,
      "type=image",
      "mime=image/png",
      "total=-",
      "truncated=-",
      "iVBORw0KGgo=",
    ].join("\n");
    expect(parseRemoteFileOutput(image)).toEqual({
      type: "image",
      mime: "image/png",
      imageBase64: "data:image/png;base64,iVBORw0KGgo=",
    });
    const binary = [
      REMOTE_FILE_MARKER,
      "type=binary",
      "mime=application/octet-stream",
      "total=-",
      "truncated=-",
      "",
    ].join("\n");
    expect(parseRemoteFileOutput(binary)).toEqual({
      type: "binary",
      mime: "application/octet-stream",
    });
    expect(() => parseRemoteFileOutput("nonsense")).toThrow(
      "Unrecognized response while reading the remote file",
    );
  });

  it("relays connections through the loopback TCP endpoint proxy", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-proxy-"));
    tempDirs.push(dir);
    const endpoint = path.join(dir, "endpoint.sock");
    const echo = net.createServer((socket) => {
      socket.on("data", (data) => socket.write(data));
    });
    await new Promise<void>((resolve) =>
      echo.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (echo.address() as net.AddressInfo).port;
    const proxy = await startTcpEndpointProxy(endpoint, port);
    try {
      expect(fs.existsSync(endpoint)).toBe(true);
      const reply = await new Promise<string>((resolve, reject) => {
        const client = net.createConnection(endpoint);
        client.on("error", reject);
        client.on("connect", () => client.write("ping"));
        client.on("data", (data) => {
          resolve(data.toString("utf8"));
          client.end();
        });
      });
      expect(reply).toBe("ping");
    } finally {
      proxy.close();
      await new Promise<void>((resolve) => echo.close(() => resolve()));
    }
    expect(fs.existsSync(endpoint)).toBe(false);
  });
});
