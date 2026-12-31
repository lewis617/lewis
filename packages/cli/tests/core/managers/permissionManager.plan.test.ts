import { describe, it, expect, beforeEach, vi } from "vitest";
import { PermissionManager } from "@core/managers/permissionManager.js";
import { Container } from "@core/utils/container.js";
import type { PermissionCallback } from "@core/types/permissions.js";

describe("PermissionManager Plan Mode", () => {
  let permissionManager: PermissionManager;
  let container: Container;
  const planFilePath = "/home/user/.lewis/plans/gentle-breeze.md";

  beforeEach(() => {
    container = new Container();
    container.register("CurrentWorkdir", "/home/user/project");
    permissionManager = new PermissionManager(container, {
      planFilePath,
    });
  });

  it("should allow Bash commands in plan mode if allowed by rule", async () => {
    permissionManager.addTemporaryRules(["Bash(ls)"]);
    const context = permissionManager.createContext("Bash", "plan", undefined, {
      command: "ls",
    });
    const decision = await permissionManager.checkPermission(context);
    expect(decision.behavior).toBe("allow");
  });

  it.each(["npm test", "mkdir dist"])(
    "should allow non-read-only Bash (%s) in plan mode without bypass authorization",
    async (command) => {
      const callback = vi.fn<PermissionCallback>();
      const context = permissionManager.createContext(
        "Bash",
        "plan",
        callback,
        { command, workdir: "/home/user/project" },
      );
      const decision = await permissionManager.checkPermission(context);
      expect(decision.behavior).toBe("allow");
      expect(callback).not.toHaveBeenCalled();
    },
  );

  it("should allow read-only Bash outside the Safe Zone in plan mode without bypass authorization", async () => {
    const callback = vi.fn<PermissionCallback>();
    const context = permissionManager.createContext(
      "Bash",
      "plan",
      callback,
      {
        command: "cat /home/user/other/notes.md",
        workdir: "/home/user/project",
      },
    );
    const decision = await permissionManager.checkPermission(context);
    expect(decision.behavior).toBe("allow");
    expect(callback).not.toHaveBeenCalled();
  });

  it("should still ask for dangerous rm in plan mode", async () => {
    const callback = vi.fn<PermissionCallback>(async () => ({
      behavior: "allow",
    }));
    const context = permissionManager.createContext(
      "Bash",
      "plan",
      callback,
      { command: "rm -rf /", workdir: "/home/user/project" },
    );
    const decision = await permissionManager.checkPermission(context);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(decision.behavior).toBe("allow");
  });

  it("should still block dangerous Bash in plan mode when no callback is available", async () => {
    const context = permissionManager.createContext("Bash", "plan", undefined, {
      command: "rm -rf /",
    });
    const decision = await permissionManager.checkPermission(context);
    expect(decision.behavior).toBe("deny");
    expect(decision.message).toContain("requires permission approval");
  });

  it("should still honor explicit ask rules for Bash in plan mode", async () => {
    const manager = new PermissionManager(container, {
      planFilePath,
      askRules: ["Bash(npm test*)"],
    });
    const callback = vi.fn<PermissionCallback>(async () => ({
      behavior: "allow",
    }));
    const context = manager.createContext("Bash", "plan", callback, {
      command: "npm test",
      workdir: "/home/user/project",
    });
    const decision = await manager.checkPermission(context);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(decision.behavior).toBe("allow");
  });

  it("should still honor deny rules for Bash in plan mode", async () => {
    const manager = new PermissionManager(container, {
      planFilePath,
      instanceDeniedRules: ["Bash(npm test*)"],
    });
    const context = manager.createContext("Bash", "plan", undefined, {
      command: "npm test",
      workdir: "/home/user/project",
    });
    const decision = await manager.checkPermission(context);
    expect(decision.behavior).toBe("deny");
    expect(decision.message).toContain("explicitly denied");
  });

  it("should allow Edit to the plan file in plan mode", async () => {
    const context = permissionManager.createContext("Edit", "plan", undefined, {
      file_path: planFilePath,
    });
    const decision = await permissionManager.checkPermission(context);
    expect(decision.behavior).toBe("allow");
  });

  it("should block Edit to non-plan files in plan mode", async () => {
    const context = permissionManager.createContext("Edit", "plan", undefined, {
      file_path: "/home/user/project/src/index.ts",
    });
    const decision = await permissionManager.checkPermission(context);
    expect(decision.behavior).toBe("deny");
    expect(decision.message).toContain(
      "only allowed to edit the designated plan file",
    );
  });

  it("should block Write to non-plan files in plan mode", async () => {
    const context = permissionManager.createContext("Write", "plan", undefined, {
      file_path: "/home/user/project/src/index.ts",
      content: "x",
    });
    const decision = await permissionManager.checkPermission(context);
    expect(decision.behavior).toBe("deny");
    expect(decision.message).toContain(
      "only allowed to edit the designated plan file",
    );
  });

  it("should allow Read operations in plan mode", async () => {
    const context = permissionManager.createContext("Read", "plan", undefined, {
      file_path: "/home/user/project/src/index.ts",
    });
    const decision = await permissionManager.checkPermission(context);
    expect(decision.behavior).toBe("allow");
  });
});
