import { resolveShellPath } from "../shellResolver.js";
import { createBashProvider } from "./bashProvider.js";
import type { ShellProvider } from "./shellProvider.js";

/**
 * Resolve the bash provider, or `undefined` when no shell is available on this
 * machine.
 *
 * Deliberately not memoized: `resolveShellPath()` is re-probed on every call
 * today (a Git Bash installed mid-session starts working without a restart).
 */
export function getBashProvider(): ShellProvider | undefined {
  const shellPath = resolveShellPath();
  if (!shellPath) return undefined;
  return createBashProvider(shellPath);
}
