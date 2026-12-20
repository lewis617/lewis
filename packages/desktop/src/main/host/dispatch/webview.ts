/**
 * Webview message dispatcher — routes each IPC command to its domain group.
 *
 * The upstream host kept all 159 switch cases inside one ~900-line method.
 * Each group lives in its own module under host/dispatch and returns false for
 * commands it does not own.
 */
import type { DesktopHost } from "../../desktopHost";
import { ScheduledDispatchDomain } from "./scheduledDispatch";
import { DevserversDispatchDomain } from "./devServersDispatch";
import { WorkspaceDispatchDomain } from "./workspaceDispatch";
import { ChatDispatchDomain } from "./chatDispatch";
import { SessionsDispatchDomain } from "./sessionsDispatch";
import { TerminalDispatchDomain } from "./terminalDispatch";
import { PanelsDispatchDomain } from "./panelsDispatch";
import { ConfigDispatchDomain } from "./configDispatch";
import { McpDispatchDomain } from "./mcpDispatch";
import { PluginsDispatchDomain } from "./pluginsDispatch";
import { TasksDispatchDomain } from "./tasksDispatch";
import { FilesDispatchDomain } from "./filesDispatch";
import { MiscDispatchDomain } from "./miscDispatch";

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- mixin pattern: dispatch methods are copied onto prototype below
export class WebviewDispatchDomain {
  async handleWebviewMessage(
    this: DesktopHost,
    message: Record<string, unknown>,
  ): Promise<void> {
    const msg = message;
    // Pane the webview command targets (defaults to the focused pane).
    const pid = (msg.paneId as string) || this.focusedPaneId;
    if (await this.dispatchScheduled(msg, pid)) return;
    if (await this.dispatchDevservers(msg, pid)) return;
    if (await this.dispatchWorkspace(msg, pid)) return;
    if (await this.dispatchChat(msg, pid)) return;
    if (await this.dispatchSessions(msg, pid)) return;
    if (await this.dispatchTerminal(msg, pid)) return;
    if (await this.dispatchPanels(msg, pid)) return;
    if (await this.dispatchConfig(msg, pid)) return;
    if (await this.dispatchMcp(msg, pid)) return;
    if (await this.dispatchPlugins(msg, pid)) return;
    if (await this.dispatchTasks(msg, pid)) return;
    if (await this.dispatchFiles(msg, pid)) return;
    if (await this.dispatchMisc(msg, pid)) return;
    console.warn("[DesktopHost] Unhandled webview command:", msg.command);
  }
}

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging -- mixin pattern: merges dispatch group method types
export interface WebviewDispatchDomain
  extends ScheduledDispatchDomain, DevserversDispatchDomain, WorkspaceDispatchDomain, ChatDispatchDomain, SessionsDispatchDomain, TerminalDispatchDomain, PanelsDispatchDomain, ConfigDispatchDomain, McpDispatchDomain, PluginsDispatchDomain, TasksDispatchDomain, FilesDispatchDomain, MiscDispatchDomain {}

function applyDispatchMixins(
  target: { prototype: object },
  sources: Array<{ prototype: object }>,
): void {
  for (const source of sources) {
    for (const name of Object.getOwnPropertyNames(source.prototype)) {
      if (name === "constructor") continue;
      const descriptor = Object.getOwnPropertyDescriptor(source.prototype, name);
      if (descriptor) Object.defineProperty(target.prototype, name, descriptor);
    }
  }
}

applyDispatchMixins(WebviewDispatchDomain, [
  ScheduledDispatchDomain,
  DevserversDispatchDomain,
  WorkspaceDispatchDomain,
  ChatDispatchDomain,
  SessionsDispatchDomain,
  TerminalDispatchDomain,
  PanelsDispatchDomain,
  ConfigDispatchDomain,
  McpDispatchDomain,
  PluginsDispatchDomain,
  TasksDispatchDomain,
  FilesDispatchDomain,
  MiscDispatchDomain,
]);
