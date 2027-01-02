/**
 * Run a user-configured credential helper command through the session shell.
 *
 * Shared by the two "command whose stdout is a credential" knobs
 * (`otelHeadersHelper` and `apiKeyHelper`) so both follow exactly one shell
 * convention: the session's own shell — Git Bash with POSIX path conversion
 * when the session has bash, PowerShell otherwise — with `spawnHidden` keeping
 * the Windows console window from flashing. There is no `cmd.exe` downgrade
 * any more: a machine with neither shell reports it as a spawn error instead
 * of silently running the command with different parsing (issue #1773).
 */

import { type ChildProcess } from "node:child_process";
import { spawnHidden } from "./execFileHidden.js";
import { resolveSessionShell } from "./shell/shellToolGate.js";
import { POWERSHELL_SPAWN_FLAGS } from "./shell/powershellProvider.js";
import { toPosixCommand } from "./windowsPaths.js";

export interface HelperRunResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  spawnError?: Error;
}

export interface HelperRunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs: number;
}

export function runShellHelperCommand(
  command: string,
  options: HelperRunOptions,
): Promise<HelperRunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const sessionShell = resolveSessionShell(options.cwd);
    let child: ChildProcess;
    try {
      if ("problem" in sessionShell) {
        throw new Error(sessionShell.problem);
      }
      const spawnArgs =
        sessionShell.kind === "bash"
          ? ["-c", toPosixCommand(command)]
          : // No path conversion and no verdict wrapper: PowerShell reads
            // `C:\...` natively, and this command's exit code only decides
            // "credential or no credential", which any non-zero value already
            // says.
            [...POWERSHELL_SPAWN_FLAGS, command];
      child = spawnHidden(sessionShell.shellPath, spawnArgs, {
        stdio: ["ignore", "pipe", "pipe"],
        cwd: options.cwd ?? process.cwd(),
        env: { ...process.env, ...options.env },
      });
    } catch (error) {
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        spawnError: error as Error,
      });
      return;
    }

    let forceKillHandle: NodeJS.Timeout | undefined;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      forceKillHandle = setTimeout(() => {
        if (!child.killed) child.kill("SIGKILL");
      }, 2_000);
    }, options.timeoutMs);

    const settle = (result: HelperRunResult) => {
      clearTimeout(timeoutHandle);
      if (forceKillHandle) clearTimeout(forceKillHandle);
      resolve(result);
    };

    child.stdout?.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    child.stdout?.on("error", () => {});
    child.stderr?.on("data", (data: Buffer) => {
      stderr += data.toString();
    });
    child.stderr?.on("error", () => {});

    child.on("error", (error: Error) => {
      settle({
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        exitCode: null,
        timedOut,
        spawnError: error,
      });
    });

    child.on("close", (code: number | null) => {
      // A child killed by a signal (including our own timeout kill) reports a
      // null exit code; `timedOut` tells the two apart.
      settle({
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        exitCode: code,
        timedOut,
      });
    });
  });
}
