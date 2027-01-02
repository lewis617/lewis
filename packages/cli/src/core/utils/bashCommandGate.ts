import type { Container } from "./container.js";
import type { BashCommandGate } from "./markdownParser.js";
import type { PermissionManager } from "../managers/permissionManager.js";
import type {
  PermissionCallback,
  PermissionMode,
} from "../types/permissions.js";
import { BASH_TOOL_NAME } from "../constants/tools.js";

/**
 * Build the gate that judges commands injected from skill / custom-command
 * bodies (`!`cmd`` and ```! blocks```).
 *
 * It delegates to the same `PermissionManager` instance, the same effective
 * permission mode and the same `Bash` namespace the shell tool uses, so both
 * paths judge by one rule set instead of two that would drift.
 *
 * The host's `CanUseToolCallback` is passed through, so a command no rule covers
 * reaches the person who is waiting — the same card the shell tool would raise.
 * Without it `PermissionManager` has nobody to ask and answers itself with a
 * deny ("No permission callback configured"). Claude Code asks in that
 * situation; so does lewis now. A deny the person actually answered (or a
 * `dontAsk` mode) still aborts the injection.
 *
 * Returns `undefined` when no permission manager is registered (bare SDK usage
 * without the container wired), which leaves injected commands ungated exactly
 * as before.
 */
export function createBashCommandGate(
  container: Container,
): BashCommandGate | undefined {
  if (!container.has("PermissionManager")) return undefined;

  const permissionManager =
    container.get<PermissionManager>("PermissionManager");
  if (!permissionManager) return undefined;

  const sessionMode = container.has("PermissionMode")
    ? container.get<PermissionMode>("PermissionMode")
    : undefined;
  const effectiveMode = permissionManager.getCurrentEffectiveMode(sessionMode);

  return {
    check: async (command, workdir) => {
      const toolName = BASH_TOOL_NAME;
      // Read per call: the host installs the callback after the agent exists.
      const canUseToolCallback = container.has("CanUseToolCallback")
        ? container.get<PermissionCallback>("CanUseToolCallback")
        : undefined;
      const decision = await permissionManager.checkPermission(
        permissionManager.createContext(
          toolName,
          effectiveMode,
          canUseToolCallback,
          {
            command,
            workdir,
          },
        ),
      );
      return decision.behavior === "allow"
        ? { behavior: "allow" }
        : { behavior: "deny", message: decision.message };
    },
  };
}
