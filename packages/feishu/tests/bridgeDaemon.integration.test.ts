import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { afterEach, describe, expect, it } from "vitest";

import { createBridgeDaemon } from "../src/bridge/bridgeDaemon.js";

// Started as `node bin/lewis.js --daemon <socket>` by the shared client when the
// running daemon has to be replaced. Serves the identity written to
// served-identity.json so the test decides whether the new build matches.
const FAKE_DAEMON_SOURCE = "\"use strict\";\nconst fs = require(\"node:fs\");\nconst net = require(\"node:net\");\nconst path = require(\"node:path\");\nconst readline = require(\"node:readline\");\n\nconst index = process.argv.indexOf(\"--daemon\");\nconst socketPath = process.argv[index + 1];\nconst root = path.join(__dirname, \"..\");\nconst identity = JSON.parse(fs.readFileSync(path.join(root, \"served-identity.json\"), \"utf8\"));\n\nconst server = net.createServer((socket) => {\n  socket.on(\"error\", () => {});\n  const reader = readline.createInterface({ input: socket, crlfDelay: Infinity });\n  reader.on(\"line\", (line) => {\n    const message = JSON.parse(line);\n    if (message.id === undefined) return;\n    if (message.method === \"getDaemonInfo\") {\n      socket.write(JSON.stringify({ id: message.id, result: { version: identity.version, buildId: identity.buildId, pid: process.pid } }) + \"\\n\");\n      return;\n    }\n    if (message.method === \"shutdown\") {\n      socket.write(JSON.stringify({ id: message.id, result: {} }) + \"\\n\");\n      server.close();\n      process.exit(0);\n    }\n    socket.write(JSON.stringify({ id: message.id, result: { ok: true, generation: \"spawned\" } }) + \"\\n\");\n  });\n});\n\nserver.listen(socketPath, () => {\n  fs.writeFileSync(path.join(root, \"served.pid\"), String(process.pid));\n});\n";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) {
    try {
      await step();
    } catch {
      // best-effort cleanup
    }
  }
});

interface TempCliPackage {
  root: string;
  entry: string;
  version: string;
  buildId: string;
  socketPath: string;
}

let socketCounter = 0;

function makeCliPackage(): TempCliPackage {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-feishu-bridge-it-"));
  cleanup.push(() => {
    const pidFile = path.join(root, "served.pid");
    if (fs.existsSync(pidFile)) {
      const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8"), 10);
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid);
        } catch {
          // already gone
        }
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const version = "1.2.3";
  const bundle = "// fake lewis bundle\n";
  fs.mkdirSync(path.join(root, "bin"), { recursive: true });
  fs.mkdirSync(path.join(root, "dist", "bundle"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "@lewis617/lewis", version }),
  );
  fs.writeFileSync(path.join(root, "bin", "lewis.js"), FAKE_DAEMON_SOURCE);
  fs.writeFileSync(path.join(root, "dist", "bundle", "lewis.mjs"), bundle);
  socketCounter += 1;
  const socketPath =
    process.platform === "win32"
      ? "\\\\.\\pipe\\lewis-feishu-test-" + process.pid + "-" + socketCounter
      : path.join(root, "daemon.sock");
  return {
    root,
    entry: path.join(root, "bin", "lewis.js"),
    version,
    buildId: createHash("sha256").update(bundle).digest("hex"),
    socketPath,
  };
}

/** Point os.homedir() at the temp dir so no test writes under the real home. */
function useTempHome(home: string): void {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  cleanup.push(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  });
}

interface FakeDaemon {
  shutdowns: () => number;
  infoQueries: () => number;
}

async function startFakeDaemon(
  socketPath: string,
  identity: { version: string; buildId: string; generation: string },
): Promise<FakeDaemon> {
  let shutdowns = 0;
  let infoQueries = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
    });
    socket.on("error", () => {});
    const reader = readline.createInterface({ input: socket, crlfDelay: Infinity });
    reader.on("line", (line) => {
      const message = JSON.parse(line) as { id?: number; method?: string };
      if (message.id === undefined) return;
      if (message.method === "getDaemonInfo") {
        infoQueries += 1;
        socket.write(
          JSON.stringify({
            id: message.id,
            result: { version: identity.version, buildId: identity.buildId },
          }) + "\n",
        );
        return;
      }
      if (message.method === "shutdown") {
        shutdowns += 1;
        socket.write(JSON.stringify({ id: message.id, result: {} }) + "\n");
        server.close();
        for (const open of sockets) open.destroy();
        return;
      }
      socket.write(
        JSON.stringify({
          id: message.id,
          result: { ok: true, generation: identity.generation },
        }) + "\n",
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolve();
    });
  });
  cleanup.push(() => {
    for (const open of sockets) open.destroy();
    server.close();
  });
  return {
    shutdowns: () => shutdowns,
    infoQueries: () => infoQueries,
  };
}

describe("bridgeDaemon over a real daemon socket", () => {
  it("keeps a daemon that already runs the bridge build", async () => {
    const pkg = makeCliPackage();
    useTempHome(pkg.root);
    const server = await startFakeDaemon(pkg.socketPath, {
      version: pkg.version,
      buildId: pkg.buildId,
      generation: "initial",
    });
    const daemon = createBridgeDaemon({
      lewisBin: pkg.entry,
      socketPath: pkg.socketPath,
      env: { ...process.env, LEWIS_NODE: process.execPath },
    });
    cleanup.push(() => daemon.dispose());

    await daemon.ensureConnected();
    const reply = await daemon.request("initialize", { workdir: "/w" });

    expect(server.shutdowns()).toBe(0);
    expect(server.infoQueries()).toBe(1);
    expect(fs.existsSync(path.join(pkg.root, "served.pid"))).toBe(false);
    expect(reply).toEqual({ ok: true, generation: "initial" });
  });

  it("restarts a stale daemon once and reconnects to the new build", async () => {
    const pkg = makeCliPackage();
    useTempHome(pkg.root);
    fs.writeFileSync(
      path.join(pkg.root, "served-identity.json"),
      JSON.stringify({ version: pkg.version, buildId: pkg.buildId }),
    );
    const server = await startFakeDaemon(pkg.socketPath, {
      version: "0.0.1",
      buildId: "stale",
      generation: "initial",
    });
    const daemon = createBridgeDaemon({
      lewisBin: pkg.entry,
      socketPath: pkg.socketPath,
      env: { ...process.env, LEWIS_NODE: process.execPath },
    });
    cleanup.push(() => daemon.dispose());

    await daemon.ensureConnected();
    const reply = await daemon.request("initialize", { workdir: "/w" });

    expect(server.shutdowns()).toBe(1);
    expect(server.infoQueries()).toBe(1);
    expect(fs.existsSync(path.join(pkg.root, "served.pid"))).toBe(true);
    expect(reply).toEqual({ ok: true, generation: "spawned" });
  }, 20_000);
});
