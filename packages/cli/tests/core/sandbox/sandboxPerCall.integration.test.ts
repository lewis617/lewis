/**
 * 真机集成测试：同一个 Node 进程里两个不同边界的会话交错跑真实的
 * @anthropic-ai/sandbox-runtime 命令（不 mock 运行时），验证 per-call
 * customConfig 让文件系统与网络白名单各按自己的会话生效。
 *
 * 依赖：Linux 需要 bwrap + socat 在 PATH 上（rg 用 @vscode/ripgrep 提供的
 * 二进制）；macOS 自带 sandbox-exec。缺依赖时整组跳过，绝不改断言凑绿。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { rgPath } from "@vscode/ripgrep";
import { afterAll, describe, expect, it, vi } from "vitest";
import type {
  SandboxManager,
  SandboxManagerDeps,
} from "@core/sandbox/SandboxManager.js";
import type {
  LewisConfiguration,
  SandboxConfiguration,
} from "@core/types/configuration.js";

type SandboxManagerCtor = new (deps: SandboxManagerDeps) => SandboxManager;

function findExecutable(name: string, envPath = process.env.PATH ?? "") {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // keep looking
    }
  }
  return null;
}

function isWsl1(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const version = fs.readFileSync("/proc/version", "utf8");
    if (/WSL(\d+)/i.test(version)) return /WSL1\b/i.test(version);
    return /microsoft/i.test(version);
  } catch {
    return false;
  }
}

const CAN_RUN_REAL_SANDBOX =
  process.platform === "darwin" ||
  (process.platform === "linux" &&
    !isWsl1() &&
    findExecutable("bwrap") !== null &&
    findExecutable("socat") !== null);

const SHELL = "/bin/bash";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Each scenario needs a fresh process-level runtime (fresh SandboxManager module
 * state + srt reset). This is test setup restoring the floor between scenarios,
 * not session-level boundary switching.
 */
async function freshSandboxManagerClass(): Promise<SandboxManagerCtor> {
  const srt = await import("@anthropic-ai/sandbox-runtime");
  await srt.SandboxManager.reset();
  vi.resetModules();
  const mod = await import("@core/sandbox/SandboxManager.js");
  return mod.SandboxManager;
}

function createManager(
  SandboxManagerClass: SandboxManagerCtor,
  workdir: string,
  sandbox: SandboxConfiguration,
) {
  const configuration: LewisConfiguration = { sandbox };
  return new SandboxManagerClass({
    getConfiguration: () => configuration,
    workdir,
    getRgPath: () => rgPath,
  });
}

async function runWrapped(
  manager: SandboxManager,
  command: string,
  commandId: string,
  cwd: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const wrapped = await manager.wrap(command, SHELL, commandId);
  if (!wrapped) {
    throw new Error("SandboxManager.wrap returned null");
  }
  const child = spawn(SHELL, ["-c", wrapped], {
    cwd,
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const code = await new Promise<number | null>((resolve) => {
    child.on("close", (exitCode) => resolve(exitCode));
    child.on("error", () => resolve(null));
  });
  return { code, stdout, stderr };
}

function startHttpServer(): Promise<{
  server: http.Server;
  port: number;
  requests: string[];
}> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("no server address"));
        return;
      }
      resolve({ server, port: address.port, requests });
    });
  });
}

function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

describe.skipIf(!CAN_RUN_REAL_SANDBOX)(
  "sandbox per-call boundaries (real sandbox-runtime)",
  () => {
    afterAll(async () => {
      try {
        const srt = await import("@anthropic-ai/sandbox-runtime");
        await srt.SandboxManager.reset();
      } catch {
        // teardown best effort
      }
    });

    it("isolates filesystem and network boundaries across interleaved sessions", async () => {
      const SandboxManagerClass = await freshSandboxManagerClass();
      const tempRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "lewis-sandbox-per-call-"),
      );
      const workdirA = path.join(tempRoot, "session-a");
      const workdirB = path.join(tempRoot, "session-b");
      fs.mkdirSync(workdirA, { recursive: true });
      fs.mkdirSync(workdirB, { recursive: true });

      const serverA = await startHttpServer();
      const serverB = await startHttpServer();
      const markerA = path.join(workdirA, "a-started.marker");
      const gateFile = path.join(tempRoot, "release-a.gate");
      const fileA = path.join(workdirA, "owned-by-a.txt");
      const fileB = path.join(workdirB, "owned-by-b.txt");

      const managerA = createManager(SandboxManagerClass, workdirA, {
        enabled: true,
        network: { allowedDomains: [`localhost:${serverA.port}`] },
      });
      const managerB = createManager(SandboxManagerClass, workdirB, {
        enabled: true,
        network: { allowedDomains: [`localhost:${serverB.port}`] },
      });

      try {
        // A 先启动：写只属于 A 的文件、发第一次请求、写 marker 后卡在
        // gate 上，让 B 在 A 还活着的时候完整跑一轮 wrap/执行/cleanup。
        const commandA = [
          `echo a-start > ${shellQuote(fileA)}`,
          `NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null -w 'A1:%{http_code}' http://localhost:${serverA.port}/a1`,
          `touch ${shellQuote(markerA)}`,
          `while [ ! -f ${shellQuote(gateFile)} ]; do sleep 0.05; done`,
          `NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null -w ' A2:%{http_code}' http://localhost:${serverA.port}/a2`,
          `if NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null http://localhost:${serverB.port}/a3 2>/dev/null; then echo ' A3:ALLOWED'; else echo ' A3:DENIED'; fi`,
          `if echo escaped > ${shellQuote(fileB)} 2>/dev/null; then echo ' A_WRITE_B:ALLOWED'; else echo ' A_WRITE_B:DENIED'; fi`,
          `echo a-end >> ${shellQuote(fileA)}`,
        ].join("; ");

        const runA = runWrapped(managerA, commandA, "call-a", workdirA);

        await vi.waitFor(
          () => {
            expect(fs.existsSync(markerA)).toBe(true);
          },
          { timeout: 30_000, interval: 25 },
        );

        const commandB = [
          `echo b-start > ${shellQuote(fileB)}`,
          `NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null -w 'B1:%{http_code}' http://localhost:${serverB.port}/b1`,
          `if NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null http://localhost:${serverA.port}/b2 2>/dev/null; then echo ' B2:ALLOWED'; else echo ' B2:DENIED'; fi`,
          `if echo escaped > ${shellQuote(fileA)} 2>/dev/null; then echo ' B_WRITE_A:ALLOWED'; else echo ' B_WRITE_A:DENIED'; fi`,
          `echo b-end >> ${shellQuote(fileB)}`,
        ].join("; ");

        const resultB = await runWrapped(
          managerB,
          commandB,
          "call-b",
          workdirB,
        );
        // 模拟 Bash 工具在 B 完成后收尾：B 的 per-command 网络注册被移除，
        // 但此时 A 仍在运行，A 的注册不能被一起清掉。
        managerB.cleanup("call-b");

        expect(resultB.code, `B stderr: ${resultB.stderr}`).toBe(0);
        expect(resultB.stdout).toContain("B1:200");
        expect(resultB.stdout).toContain("B2:DENIED");
        expect(resultB.stdout).toContain("B_WRITE_A:DENIED");

        fs.writeFileSync(gateFile, "go");

        const resultA = await runA;
        managerA.cleanup("call-a");
        expect(resultA.code, `A stderr: ${resultA.stderr}`).toBe(0);
        expect(resultA.stdout).toContain("A1:200");
        expect(resultA.stdout).toContain("A2:200");
        expect(resultA.stdout).toContain("A3:DENIED");
        expect(resultA.stdout).toContain("A_WRITE_B:DENIED");

        // 网络被拒的目标根本没到服务端。
        expect(serverA.requests).toEqual(["/a1", "/a2"]);
        expect(serverB.requests).toEqual(["/b1"]);

        // 文件系统：两边各自只写了自己的目录，越界写入没有落盘。
        expect(fs.readFileSync(fileA, "utf8")).toBe("a-start\na-end\n");
        expect(fs.readFileSync(fileB, "utf8")).toBe("b-start\nb-end\n");
        expect(fs.readFileSync(fileA, "utf8")).not.toContain("escaped");
        expect(fs.readFileSync(fileB, "utf8")).not.toContain("escaped");
      } finally {
        await closeHttpServer(serverA.server);
        await closeHttpServer(serverB.server);
        managerA.cleanup();
        managerB.cleanup();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    }, 120_000);

    it("starts the proxy when the first session has no network config and lets a later session use its allowlist", async () => {
      const SandboxManagerClass = await freshSandboxManagerClass();
      const tempRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "lewis-sandbox-first-no-network-"),
      );
      const workdirA = path.join(tempRoot, "session-a");
      const workdirB = path.join(tempRoot, "session-b");
      fs.mkdirSync(workdirA, { recursive: true });
      fs.mkdirSync(workdirB, { recursive: true });

      const serverA = await startHttpServer();
      const serverB = await startHttpServer();
      const markerA = path.join(workdirA, "a-started.marker");
      const gateFile = path.join(tempRoot, "release-a.gate");

      // A 先初始化，且没有 network 配置（allowedDomains 缺省 = 全拒）。
      const managerA = createManager(SandboxManagerClass, workdirA, {
        enabled: true,
      });
      // B 后起，带自己的 allowlist。
      const managerB = createManager(SandboxManagerClass, workdirB, {
        enabled: true,
        network: { allowedDomains: [`localhost:${serverB.port}`] },
      });

      try {
        const commandA = [
          `NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null http://localhost:${serverB.port}/before 2>/dev/null; if [ $? -eq 0 ]; then echo 'A_BEFORE:ALLOWED'; else echo 'A_BEFORE:DENIED'; fi`,
          `touch ${shellQuote(markerA)}`,
          `while [ ! -f ${shellQuote(gateFile)} ]; do sleep 0.05; done`,
          `NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null http://localhost:${serverB.port}/after 2>/dev/null; if [ $? -eq 0 ]; then echo ' A_AFTER:ALLOWED'; else echo ' A_AFTER:DENIED'; fi`,
        ].join("; ");

        const runA = runWrapped(managerA, commandA, "call-a", workdirA);
        await vi.waitFor(
          () => {
            expect(fs.existsSync(markerA)).toBe(true);
          },
          { timeout: 30_000, interval: 25 },
        );

        const commandB = [
          `NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null -w 'B1:%{http_code}' http://localhost:${serverB.port}/b1`,
          `if NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null http://localhost:${serverA.port}/b2 2>/dev/null; then echo ' B2:ALLOWED'; else echo ' B2:DENIED'; fi`,
        ].join("; ");

        const resultB = await runWrapped(
          managerB,
          commandB,
          "call-b",
          workdirB,
        );
        managerB.cleanup("call-b");
        expect(resultB.code, `B stderr: ${resultB.stderr}`).toBe(0);
        expect(resultB.stdout).toContain("B1:200");
        expect(resultB.stdout).toContain("B2:DENIED");

        fs.writeFileSync(gateFile, "go");
        const resultA = await runA;
        managerA.cleanup("call-a");
        expect(resultA.code, `A stderr: ${resultA.stderr}`).toBe(0);
        expect(resultA.stdout).toContain("A_BEFORE:DENIED");
        expect(resultA.stdout).toContain("A_AFTER:DENIED");

        expect(serverA.requests).toEqual([]);
        expect(serverB.requests).toEqual(["/b1"]);
      } finally {
        await closeHttpServer(serverA.server);
        await closeHttpServer(serverB.server);
        managerA.cleanup();
        managerB.cleanup();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    }, 120_000);

    it("does not leak network access to a later session without network config", async () => {
      const SandboxManagerClass = await freshSandboxManagerClass();
      const tempRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "lewis-sandbox-first-with-network-"),
      );
      const workdirA = path.join(tempRoot, "session-a");
      const workdirB = path.join(tempRoot, "session-b");
      fs.mkdirSync(workdirA, { recursive: true });
      fs.mkdirSync(workdirB, { recursive: true });

      const serverA = await startHttpServer();
      const serverB = await startHttpServer();

      // A 先初始化且带 allowlist。
      const managerA = createManager(SandboxManagerClass, workdirA, {
        enabled: true,
        network: { allowedDomains: [`localhost:${serverA.port}`] },
      });
      // B 后起且没有 network 配置。
      const managerB = createManager(SandboxManagerClass, workdirB, {
        enabled: true,
      });

      try {
        const commandA = `NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null -w 'A1:%{http_code}' http://localhost:${serverA.port}/a1`;
        const resultA = await runWrapped(
          managerA,
          commandA,
          "call-a",
          workdirA,
        );
        managerA.cleanup("call-a");
        expect(resultA.code, `A stderr: ${resultA.stderr}`).toBe(0);
        expect(resultA.stdout).toContain("A1:200");

        const commandB = [
          `if NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null http://localhost:${serverA.port}/b1 2>/dev/null; then echo 'B_TO_A:ALLOWED'; else echo 'B_TO_A:DENIED'; fi`,
          `if NO_PROXY= no_proxy= curl -fsS -m 10 -o /dev/null http://localhost:${serverB.port}/b2 2>/dev/null; then echo ' B_TO_B:ALLOWED'; else echo ' B_TO_B:DENIED'; fi`,
        ].join("; ");
        const resultB = await runWrapped(
          managerB,
          commandB,
          "call-b",
          workdirB,
        );
        managerB.cleanup("call-b");
        expect(resultB.code, `B stderr: ${resultB.stderr}`).toBe(0);
        expect(resultB.stdout).toContain("B_TO_A:DENIED");
        expect(resultB.stdout).toContain("B_TO_B:DENIED");

        expect(serverA.requests).toEqual(["/a1"]);
        expect(serverB.requests).toEqual([]);
      } finally {
        await closeHttpServer(serverA.server);
        await closeHttpServer(serverB.server);
        managerA.cleanup();
        managerB.cleanup();
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    }, 120_000);
  },
);
