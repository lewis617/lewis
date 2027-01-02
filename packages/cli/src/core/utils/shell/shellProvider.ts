/**
 * The seam between the Bash tool and the shell that actually runs a command.
 *
 * There is exactly one implementation (bash, `bashProvider.ts`). What it
 * encapsulates is *how the command string is built and how the process is
 * spawned* — permissions, output decoding and CWD callbacks stay in the tool.
 */

export interface ShellExecOptions {
  /**
   * Directory the CWD-tracking file goes in. A function because the sandbox
   * temp dir must be prepared (by the wrapper) before it can be asked for.
   */
  tempDir: () => string;
  /** false when the temp dir is not writable: run without CWD tracking. */
  cwdTracking: boolean;
}

export interface ShellPrepareOptions {
  /**
   * Directory for per-session scratch files — today the bash shell snapshot.
   * Falls back to the SDK temp dir when absent.
   */
  tempDir?: string;
}

export interface ShellExecCommand {
  /** The exact string handed to spawn (prologue already included). */
  commandString: string;
  /**
   * Native path of the file the shell writes its final CWD to. Always set, so
   * the caller can clean it up; the shell only writes it when `cwdTracking`
   * is true.
   */
  cwdFilePath: string;
}

export interface ShellProvider {
  /** Absolute path of the shell binary. */
  shellPath: string;
  /** true when the shell must run in its own process group. */
  detached: boolean;
  /**
   * Shell-specific prologue plus the command, ready for the sandbox wrapper
   * (bash: the session's shell snapshot and the search shadows from
   * `utils/searchShell.ts`). Async because the snapshot may have to be built
   * first.
   */
  prepareCommand(command: string, opts?: ShellPrepareOptions): Promise<string>;
  /** Final command string for spawn, plus the CWD file it may write. */
  buildExecCommand(command: string, opts: ShellExecOptions): ShellExecCommand;
  /**
   * Leading argv for the shell binary. Empty means "let the `shell` option of
   * spawn invoke it".
   */
  getSpawnArgs(commandString: string): string[];
  /** Env the shell itself needs, merged over the session env. */
  getEnvironmentOverrides(command: string): Record<string, string>;
}
