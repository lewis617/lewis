/**
 * Child-process probe for sandboxProcessIsolation.integration.test.ts.
 *
 * Runs a real SandboxManager in its own process with a fake
 * sandbox-runtime module injected, so each child process exercises the real
 * config conversion / initialize / wrap / cleanup decisions without needing
 * bubblewrap or Seatbelt. The parent spawns two children with different
 * session configs and compares their output: in separate worker processes
 * first-wins fields (unix sockets, local binding, ignoreViolations) must each
 * come from that process's own config, per-call filesystem/network lists stay
 * isolated, and the sandbox temp dir is shared per uid.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  LewisConfiguration,
  SandboxConfiguration,
} from "../../src/core/types/configuration.js";
import { SandboxManager } from "../../src/core/sandbox/SandboxManager.js";
import type { SandboxRuntimeModule } from "../../src/core/utils/sandboxRuntime.js";

interface ProbeInput {
  workdir: string;
  sandbox: SandboxConfiguration;
  additionalDirectories?: string[];
  command: string;
  commandId: string;
  outputPath: string;
}

interface RecordedWrap {
  command: string;
  binShell?: string;
  customConfig: unknown;
  commandId?: string;
  registeredAtWrap: { allowedDomains?: string[] } | null;
}

const rawInput = process.env.SANDBOX_PROBE_INPUT;
if (!rawInput) throw new Error("SANDBOX_PROBE_INPUT is required");
const input = JSON.parse(rawInput) as ProbeInput;

const initializeCalls: unknown[] = [];
const wrapCalls: RecordedWrap[] = [];
const registrations = new Map<string, { allowedDomains?: string[] }>();
const unregisteredKeys: string[] = [];
let cleanupAfterCommandCount = 0;

const fakeRuntime: SandboxRuntimeModule = {
  SandboxManager: {
    async initialize(config) {
      initializeCalls.push(config);
    },
    async wrapWithSandbox(command, binShell, customConfig, _abortSignal, options) {
      wrapCalls.push({
        command,
        binShell,
        customConfig,
        commandId: options?.commandId,
        registeredAtWrap: options?.commandId
          ? (registrations.get(options.commandId) ?? null)
          : null,
      });
      return `sandbox:${command}`;
    },
    annotateStderrWithSandboxFailures(_commandId, stderr) {
      return stderr;
    },
    registerCommandNetworkLists(commandId, lists) {
      registrations.set(commandId, lists);
    },
    unregisterCommandNetworkLists(commandId) {
      unregisteredKeys.push(commandId);
      registrations.delete(commandId);
    },
    cleanupAfterCommand() {
      cleanupAfterCommandCount += 1;
    },
    isSupportedPlatform() {
      return true;
    },
  },
};

async function main(): Promise<void> {
  const configuration = {
    sandbox: input.sandbox,
    permissions: {
      additionalDirectories: input.additionalDirectories ?? [],
    },
  } as unknown as LewisConfiguration;

  const manager = new SandboxManager({
    workdir: input.workdir,
    getConfiguration: () => configuration,
    platform: "darwin",
    loadRuntime: async () => fakeRuntime,
  });

  const decision = await manager.decide(input.command);
  const wrapped = await manager.wrap(input.command, "/bin/sh", input.commandId);
  manager.cleanup(input.commandId);

  const tempDir = manager.prepareTempDir();
  const markerPath = path.join(tempDir, `probe-${process.pid}.txt`);
  fs.writeFileSync(markerPath, "probe");
  const tempDirExisted = fs.existsSync(markerPath);

  const output = {
    pid: process.pid,
    platform: process.platform,
    decision,
    wrapped,
    initializeCalls,
    wrapCalls,
    unregisteredKeys,
    cleanupAfterCommandCount,
    registrationsAfterCleanup: registrations.size,
    tempDir,
    tempDirUnderTmp: tempDir.startsWith(os.tmpdir()),
    tempDirExisted,
  };
  fs.writeFileSync(input.outputPath, JSON.stringify(output));
}

main().catch((error: unknown) => {
  process.stderr.write(
    `sandbox probe failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
  );
  process.exit(1);
});
