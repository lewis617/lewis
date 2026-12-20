/**
 * Desktop-side view of the webview host contract types.
 *
 * S2 will bring the real webview UI and its shared type package; for S1 the
 * main process only needs the handful of payload shapes that cross IPC.
 */

export type ToastAction = {
  type: "focusSession";
  host: string;
  sessionId: string;
};

export type ToastKind = "success" | "info" | "error";
export type ToastPosition = "top" | "bottomRight";

export interface UpdateToast {
  id: string;
  message: string;
  position?: ToastPosition;
  type?: ToastKind;
  actionLabel?: string;
  action?: ToastAction;
  loading?: boolean;
}

export interface DesktopHostOption {
  id: string;
  label: string;
  kind: "local" | "ssh" | "wsl";
  disabled?: boolean;
  hint?: string;
}

export interface FileTreeEntry {
  name: string;
  type: "dir" | "file";
}

export type DevServerStatus =
  | "starting"
  | "running"
  | "failed"
  | "exited"
  | "stopped";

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

export type DevServerBlockedReason =
  | "runner-not-allowed"
  | "shell-metachar"
  | "port-out-of-range"
  | "name-duplicate"
  | "cwd-outside-workdir";

export interface DevServerCandidate {
  name: string;
  framework: string;
  port: number;
  runtimeExecutable: string;
  runtimeArgs: string[];
  blockedReason?: DevServerBlockedReason;
}

export interface DevServerLogLine {
  line: string;
  stream: "stdout" | "stderr";
  timestamp: number;
}

export interface HostToWebviewMessageBase {
  command: string;
  paneId?: string;
}
