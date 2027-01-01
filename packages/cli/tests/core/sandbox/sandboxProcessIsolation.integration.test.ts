/**
 * Sandbox isolation across worker processes.
 *
 * The daemon runs one session per worker process precisely because
 * @anthropic-ai/sandbox-runtime's initialize() is process-global first-wins.
 * This integration test spawns two real child processes, each running the real
 * SandboxManager with a fake runtime module injected and a different session
 * config. It verifies:
 * - both children call initialize() with their own process-level fields
 *   (allowUnixSockets / allowAllUnixSockets / allowLocalBinding /
 *   ignoreViolations), so neither session's config overrides the other;
 * - per-call customConfig filesystem/network lists and registered allow lists
 *   stay per session, including denied-domain narrowing;
 * - the sandbox temp dir is shared per uid (no pid suffix), resolves to the
 *   same path in both worker processes, and survives worker exit.
 */

import { test, expect } from "vitest";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { SandboxConfiguration } from "../../../src/core/types/configuration.js";
import { canonicalizePath } from "../../../src/core/sandbox/runtimeConfig.js";

const packageRoot = fileURLToPath(new URL("../../../", import.meta.url));
const fixturePath = fileURLToPath(
  new URL("../../fixtures/sandboxWorkerProbe.ts", import.meta.url),
);

interface RuntimeConfigShape {
  network: {
    allowedDomains: string[];
    deniedDomains: string[];
    allowUnixSockets?: string[];
    allowAllUnixSockets?: boolean;
    allowLocalBinding?: boolean;
  };
  filesystem: {
    denyRead: string[];
    allowRead: string[];
    allowWrite: string[];
    denyWrite: string[];
  };
  ignoreViolations?: Record<string, string[]>;
}

interface ProbeOutput {
  pid: number;
  decision: { sandboxed: boolean; reason?: string };
  wrapped: string | null;
  initializeCalls: RuntimeConfigShape[];
  wrapCalls: Array<{
    command: string;
    binShell?: string;
    customConfig: RuntimeConfigShape;
    commandId?: string;
    registeredAtWrap: { allowedDomains?: string[] } | null;
  }>;
  unregisteredKeys: string[];
  cleanupAfterCommandCount: number;
  registrationsAfterCleanup: number;
  tempDir: string;
  tempDirUnderTmp: boolean;
  tempDirExisted: boolean;
}

interface ProbeInput {
  workdir: string;
  sandbox: SandboxConfiguration;
  additionalDirectories?: string[];
  command: string;
  commandId: string;
  outputPath: string;
}

function runProbe(input: ProbeInput, tmpRoot: string): Promise<ProbeOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", fixturePath],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          TMPDIR: tmpRoot,
          TEMP: tmpRoot,
          TMP: tmpRoot,
          SANDBOX_PROBE_INPUT: JSON.stringify(input),
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code !== 0) {
        reject(
          new Error(
            `sandbox probe exited code=${String(code)} signal=${String(signal)}\nstdout: ${stdout}\nstderr: ${stderr}`,
          ),
        );
        return;
      }
      try {
        resolve(
          JSON.parse(fs.readFileSync(input.outputPath, "utf8")) as ProbeOutput,
        );
      } catch (error) {
        reject(
          new Error(
            `invalid sandbox probe output: ${error instanceof Error ? error.message : String(error)}\nstdout: ${stdout}\nstderr: ${stderr}`,
          ),
        );
      }
    });
  });
}

test(
  "two worker processes keep different sandbox configs and per-call lists isolated with a shared sandbox temp dir",
  async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-sandbox-probe-"));
    const uid =
      typeof process.getuid === "function" ? process.getuid() : "user";
    const expectedTempDir = path.join(tempRoot, `lewis-sandbox-${uid}`);
    try {
      const workdirA = path.join(tempRoot, "work-a");
      const workdirB = path.join(tempRoot, "work-b");
      const extraA = path.join(tempRoot, "extra-a");
      const extraB = path.join(tempRoot, "extra-b");
      for (const dir of [workdirA, workdirB, extraA, extraB]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const socketA = path.join(tempRoot, "a.sock");
      const socketB = path.join(tempRoot, "b.sock");

      const configA: SandboxConfiguration = {
        enabled: true,
        network: {
          allowedDomains: ["a.example.com"],
          deniedDomains: ["blocked.a.example.com"],
          allowUnixSockets: [socketA],
          allowAllUnixSockets: false,
          allowLocalBinding: true,
        },
        filesystem: {
          allowWrite: [path.join(workdirA, "write-a")],
          denyWrite: [path.join(workdirA, "deny-a")],
          denyRead: ["~/.ssh"],
          allowRead: [],
        },
        ignoreViolations: { "a-op": ["/a/**"] },
      };
      const configB: SandboxConfiguration = {
        enabled: true,
        network: {
          allowedDomains: ["b.example.com", "shared.example.com"],
          deniedDomains: ["shared.example.com"],
          allowUnixSockets: [socketB],
          allowAllUnixSockets: true,
          allowLocalBinding: false,
        },
        filesystem: {
          allowWrite: [path.join(workdirB, "write-b")],
          denyWrite: [path.join(workdirB, "deny-b")],
          denyRead: ["~/.aws"],
          allowRead: [],
        },
        ignoreViolations: { "b-op": ["/b/**"] },
      };

      const [resultA, resultB] = await Promise.all([
        runProbe(
          {
            workdir: workdirA,
            sandbox: configA,
            additionalDirectories: [extraA],
            command: "echo a",
            commandId: "call-a",
            outputPath: path.join(tempRoot, "out-a.json"),
          },
          tempRoot,
        ),
        runProbe(
          {
            workdir: workdirB,
            sandbox: configB,
            additionalDirectories: [extraB],
            command: "echo b",
            commandId: "call-b",
            outputPath: path.join(tempRoot, "out-b.json"),
          },
          tempRoot,
        ),
      ]);

      expect(resultA.pid).not.toBe(resultB.pid);
      expect(resultA.decision).toEqual({ sandboxed: true });
      expect(resultB.decision).toEqual({ sandboxed: true });
      expect(resultA.wrapped).toBe("sandbox:echo a");
      expect(resultB.wrapped).toBe("sandbox:echo b");

      // Process-level first-wins fields come from each child's own session
      // config: one child cannot override the other because they are separate
      // processes, and each calls initialize() exactly once.
      expect(resultA.initializeCalls).toHaveLength(1);
      expect(resultB.initializeCalls).toHaveLength(1);
      const baseA = resultA.initializeCalls[0]!;
      const baseB = resultB.initializeCalls[0]!;
      expect(baseA.network).toMatchObject({
        allowedDomains: [],
        deniedDomains: [],
        allowUnixSockets: [socketA],
        allowAllUnixSockets: false,
        allowLocalBinding: true,
      });
      expect(baseB.network).toMatchObject({
        allowedDomains: [],
        deniedDomains: [],
        allowUnixSockets: [socketB],
        allowAllUnixSockets: true,
        allowLocalBinding: false,
      });
      expect(baseA.ignoreViolations).toEqual({ "a-op": ["/a/**"] });
      expect(baseB.ignoreViolations).toEqual({ "b-op": ["/b/**"] });
      expect(baseA.filesystem).toEqual({
        denyRead: [],
        allowRead: [],
        allowWrite: [],
        denyWrite: [],
      });
      expect(baseB.filesystem).toEqual({
        denyRead: [],
        allowRead: [],
        allowWrite: [],
        denyWrite: [],
      });
      expect(JSON.stringify(baseA)).not.toContain("b.example.com");
      expect(JSON.stringify(baseB)).not.toContain("a.example.com");

      // Per-call customConfig carries the session's own filesystem lists and
      // network allow list (denied domains narrowed out), plus the shared
      // per-uid sandbox temp dir.
      expect(resultA.wrapCalls).toHaveLength(1);
      expect(resultB.wrapCalls).toHaveLength(1);
      const callA = resultA.wrapCalls[0]!;
      const callB = resultB.wrapCalls[0]!;
      expect(callA.command).toBe("echo a");
      expect(callB.command).toBe("echo b");
      expect(callA.customConfig.network.allowedDomains).toEqual([
        "a.example.com",
      ]);
      expect(callA.customConfig.network.allowUnixSockets).toEqual([socketA]);
      expect(callB.customConfig.network.allowedDomains).toEqual([
        "b.example.com",
      ]);
      expect(callB.customConfig.network.deniedDomains).toEqual([
        "shared.example.com",
      ]);
      expect(callB.customConfig.network.allowUnixSockets).toEqual([socketB]);
      expect(callA.customConfig.filesystem.allowWrite).toContain(
        canonicalizePath(workdirA),
      );
      expect(callA.customConfig.filesystem.allowWrite).toContain(
        canonicalizePath(resultA.tempDir),
      );
      expect(callA.customConfig.filesystem.allowWrite).toContain(
        canonicalizePath(extraA),
      );
      expect(callB.customConfig.filesystem.allowWrite).toContain(
        canonicalizePath(workdirB),
      );
      expect(callB.customConfig.filesystem.allowWrite).toContain(
        canonicalizePath(resultB.tempDir),
      );
      expect(callA.customConfig.filesystem.denyWrite).toContain(
        canonicalizePath(path.join(workdirA, "deny-a")),
      );
      expect(callB.customConfig.filesystem.denyWrite).toContain(
        canonicalizePath(path.join(workdirB, "deny-b")),
      );
      expect(callA.registeredAtWrap).toEqual({
        allowedDomains: ["a.example.com"],
      });
      expect(callB.registeredAtWrap).toEqual({
        allowedDomains: ["b.example.com"],
      });
      expect(callA.commandId).toBeDefined();
      expect(callA.commandId).not.toBe(callB.commandId);
      expect(callA.binShell).toBe("/bin/sh");

      // Cleanup unregisters only that call's allow list and clears host state.
      expect(resultA.unregisteredKeys).toEqual([callA.commandId]);
      expect(resultB.unregisteredKeys).toEqual([callB.commandId]);
      expect(resultA.registrationsAfterCleanup).toBe(0);
      expect(resultB.registrationsAfterCleanup).toBe(0);
      expect(resultA.cleanupAfterCommandCount).toBe(1);
      expect(resultB.cleanupAfterCommandCount).toBe(1);

      // Both worker processes resolve the same per-uid shared sandbox temp dir
      // (no pid suffix), and the dir survives process exit.
      expect(resultA.tempDir).toBe(expectedTempDir);
      expect(resultB.tempDir).toBe(expectedTempDir);
      expect(resultA.tempDir).toBe(resultB.tempDir);
      expect(resultA.tempDirUnderTmp).toBe(true);
      expect(resultB.tempDirUnderTmp).toBe(true);
      expect(resultA.tempDir).toContain(`${path.sep}lewis-sandbox-`);
      expect(resultA.tempDirExisted).toBe(true);
      expect(resultB.tempDirExisted).toBe(true);
      expect(
        fs.existsSync(
          path.join(expectedTempDir, `probe-${resultA.pid}.txt`),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(expectedTempDir, `probe-${resultB.pid}.txt`),
        ),
      ).toBe(true);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
  30000,
);
