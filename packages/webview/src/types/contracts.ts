/**
 * Webview-local contract shapes for host ⇄ webview messages.
 * Local copy (no @lewis617/lewis runtime import is allowed here).
 */

export interface DevServerEntry {
  id: string;
  name: string;
  workdir: string;
  status: DevServerStatus;
  port?: number;
  configuredPort?: number;
  startedAt?: number;
  error?: string;
}

export type DevServerStatus =
  | "starting"
  | "running"
  | "failed"
  | "exited"
  | "stopped";

export interface DevServerCandidate {
  name: string;
  framework: string;
  port: number;
  runtimeExecutable: string;
  runtimeArgs: string[];
  blockedReason?: DevServerBlockedReason;
}

export type DevServerBlockedReason =
  | "runner-not-allowed"
  | "shell-metachar"
  | "port-out-of-range"
  | "name-duplicate"
  | "cwd-outside-workdir";

export interface DevServerLogLine {
  line: string;
  stream: "stdout" | "stderr";
  timestamp: number;
}

export interface FileTreeEntry {
  name: string;
  type: "dir" | "file";
}

/** IDE context mention provider (kept type-compatible with host contract). */
export type IdeContextProvider = "terminal" | "problems";

export interface IdeContextProblem {
  line: number;
  column: number;
  severity: "error" | "warning" | "info" | "hint";
  message: string;
  source?: string;
}

export interface IdeContextResult {
  provider: IdeContextProvider;
  ok: boolean;
  terminalText?: string;
  problems?: IdeContextProblem[];
  filePath?: string;
  reason?: string;
}

/**
 * Selectable model entry (type-only re-export of the host contract).
 * Kept here so components can import it from webview-local contracts without a
 * runtime import of the host module.
 */
export type { ConfiguredModel } from "@lewis617/lewis/host";
