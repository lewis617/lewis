/**
 * Which shell this session has.
 *
 * One decision, several consumers: the tool *registry* asks whether the Bash
 * tool belongs in the session's tool set, the system prompt names the shell,
 * and everything that routes a command — hooks, helper commands, skill
 * `!`cmd`` blocks — asks `resolveSessionShell()` for the binary that will
 * run it. Both read the same question (`isBashAvailable()`), so a session can
 * never see the tool without being able to run it (or run it without being able
 * to see it).
 *
 * The only shell is bash (Git Bash on Windows). A machine without it has no
 * shell tool at all, and every entry point reports the same actionable message
 * instead of silently downgrading to another shell: hooks and skills are written
 * in bash syntax, and `cmd /c` does not even strip quotes after the first token
 * (issue #1773). `LEWIS_GIT_BASH_PATH` and `LEWIS_SHELL` are OS-env-only because
 * they decide *path discovery*, which is fixed at process start.
 */

import { isBashAvailable } from "../bashAvailability.js";
import { resolveShellPath } from "../shellResolver.js";

/** Every input the decision needs. */
export interface ShellToolGateInput {
  hasGitBash: boolean;
}

/** The two answers: whether this session can run shell commands. */
export type ShellKindChoice = "bash" | "none";

/**
 * Which shell a command from this session should run in.
 *
 * `"none"` is a real answer, not an error: the caller reports it as a tool-level
 * failure ("install Git for Windows, or set `LEWIS_GIT_BASH_PATH`"). A library
 * must not `process.exit` because a probe came back empty — the host would lose
 * the whole app, not just the tool.
 */
export function resolveShellKind(input: ShellToolGateInput): ShellKindChoice {
  return input.hasGitBash ? "bash" : "none";
}

/**
 * Gather the input: Git Bash discovery, the one environment fact the decision
 * rests on. Impure by design — everything above it is a pure function of it.
 */
export function collectShellToolGateInput(): ShellToolGateInput {
  return { hasGitBash: isBashAvailable() };
}

/**
 * The binary that will actually run a command for this session, or an
 * actionable message why there is none.
 *
 * Callers that must spawn a shell themselves — hooks, the telemetry helper,
 * skill-injected `!`cmd`` blocks — pick the shell here rather than on their
 * own. There is deliberately no `cmd.exe` fallback: it was a silent downgrade
 * (hooks are written in bash syntax; `cmd /c` does not even strip quotes after
 * the first token, issue #1773) and it let a session be judged in one shell and
 * executed in another. Claude Code's Bash-hook branch throws in the same
 * situation and never reaches for cmd.exe (`src/utils/hooks.ts:976`).
 */
export type SessionShell = { shellPath: string } | { problem: string };

/** No shell: Git Bash was not found. */
export const MSG_NO_SHELL =
  "No shell is available to run this command: Git Bash was not found. " +
  "Install Git for Windows (https://git-scm.com/downloads/win), or set " +
  "LEWIS_GIT_BASH_PATH to its bash.exe.";

/** Resolve the session's shell binary. */
export function resolveSessionShell(): SessionShell {
  const kind = resolveShellKind(collectShellToolGateInput());
  if (kind === "bash") {
    const shellPath = resolveShellPath();
    return shellPath ? { shellPath } : { problem: MSG_NO_SHELL };
  }
  return { problem: MSG_NO_SHELL };
}
