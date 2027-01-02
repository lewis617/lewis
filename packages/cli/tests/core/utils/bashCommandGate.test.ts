/**
 * Injected commands are judged in the `Bash` permission namespace — the only
 * shell tool left — through the same PermissionManager instance the shell tool
 * uses.
 */

import { describe, expect, it, vi } from "vitest";
import { Container } from "@core/utils/container.js";
import { PermissionManager } from "@core/managers/permissionManager.js";
import type { PermissionCallback } from "@core/types/permissions.js";
import { createBashCommandGate } from "@core/utils/bashCommandGate.js";
import { BASH_TOOL_NAME } from "@core/constants/tools.js";

const createPermissionManager = () => ({
  getCurrentEffectiveMode: () => "default",
  createContext: vi.fn(
    (
      toolName: string,
      mode: string,
      callback: unknown,
      input: { command: string; workdir: string },
    ) => ({ toolName, mode, callback, input }),
  ),
  checkPermission: vi.fn(),
});

const createContainer = (
  permissionManager: ReturnType<typeof createPermissionManager>,
  canUseToolCallback?: unknown,
) =>
  ({
    has: (key: string) =>
      key === "PermissionManager" ||
      (key === "CanUseToolCallback" && canUseToolCallback !== undefined),
    get: (key: string) =>
      key === "CanUseToolCallback" ? canUseToolCallback : permissionManager,
  }) as unknown as Container;

describe("createBashCommandGate", () => {
  it("judges with the Bash tool name", async () => {
    const permissionManager = createPermissionManager();
    permissionManager.checkPermission.mockResolvedValue({ behavior: "allow" });
    const gate = createBashCommandGate(createContainer(permissionManager));

    await gate!.check("gh pr view", "/work");

    expect(permissionManager.createContext).toHaveBeenCalledWith(
      BASH_TOOL_NAME,
      "default",
      undefined,
      { command: "gh pr view", workdir: "/work" },
    );
  });

  it("turns anything but 'allow' into a deny carrying the rule's message", async () => {
    const permissionManager = createPermissionManager();
    permissionManager.checkPermission.mockResolvedValue({
      behavior: "deny",
      message: "blocked by rule",
    });
    const gate = createBashCommandGate(createContainer(permissionManager));

    await expect(gate!.check("rm -rf /", "/work")).resolves.toEqual({
      behavior: "deny",
      message: "blocked by rule",
    });
  });

  it("hands the host's permission callback to the decision", async () => {
    const permissionManager = createPermissionManager();
    permissionManager.checkPermission.mockResolvedValue({ behavior: "allow" });
    const canUseToolCallback = vi.fn();
    const gate = createBashCommandGate(
      createContainer(permissionManager, canUseToolCallback),
    );

    await gate!.check("gh pr view", "/work");

    expect(permissionManager.createContext).toHaveBeenCalledWith(
      BASH_TOOL_NAME,
      "default",
      canUseToolCallback,
      { command: "gh pr view", workdir: "/work" },
    );
  });

  it("returns no gate when there is no permission manager to ask", () => {
    const gate = createBashCommandGate({
      has: () => false,
      get: () => undefined,
    } as unknown as Container);

    expect(gate).toBeUndefined();
  });
});

describe("createBashCommandGate with a real PermissionManager", () => {
  // The whole point of forwarding the callback: without it an uncovered command
  // is denied by the manager itself ("No permission callback configured"), with
  // it the person is asked — Claude Code asks in the same situation.
  const workdir = process.cwd();

  const createRealContainer = (canUseToolCallback?: PermissionCallback) => {
    const container = new Container();
    const permissionManager = new PermissionManager(container);
    container.register("PermissionManager", permissionManager);
    if (canUseToolCallback) {
      container.register("CanUseToolCallback", canUseToolCallback);
    }
    return container;
  };

  it("denies an uncovered command when nobody can be asked", async () => {
    const gate = createBashCommandGate(createRealContainer());

    const decision = await gate!.check("gh pr view 42", workdir);

    expect(decision).toEqual({
      behavior: "deny",
      message:
        "Tool 'Bash' requires permission approval. No permission callback configured.",
    });
  });

  it("asks the person when the host registered a callback", async () => {
    const canUseToolCallback = vi.fn(async () => ({
      behavior: "allow" as const,
    }));
    const gate = createBashCommandGate(createRealContainer(canUseToolCallback));

    const decision = await gate!.check("gh pr view 42", workdir);

    expect(canUseToolCallback).toHaveBeenCalledTimes(1);
    expect(decision).toEqual({ behavior: "allow" });
  });
});
