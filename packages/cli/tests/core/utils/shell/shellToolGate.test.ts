import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectShellToolGateInput,
  MSG_NO_SHELL,
  resolveSessionShell,
  resolveShellKind,
} from "@core/utils/shell/shellToolGate.js";
import { isBashAvailable } from "@core/utils/bashAvailability.js";
import { resolveShellPath } from "@core/utils/shellResolver.js";

vi.mock("@core/utils/bashAvailability.js", () => ({
  isBashAvailable: vi.fn(),
}));

vi.mock("@core/utils/shellResolver.js", () => ({
  resolveShellPath: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("resolveShellKind", () => {
  it("picks bash when Git Bash is available", () => {
    expect(resolveShellKind({ hasGitBash: true })).toBe("bash");
  });

  it("answers none when Git Bash is missing — there is no fallback shell", () => {
    expect(resolveShellKind({ hasGitBash: false })).toBe("none");
  });
});

describe("collectShellToolGateInput", () => {
  it("reports whether Git Bash is available", () => {
    vi.mocked(isBashAvailable).mockReturnValue(true);
    expect(collectShellToolGateInput()).toEqual({ hasGitBash: true });

    vi.mocked(isBashAvailable).mockReturnValue(false);
    expect(collectShellToolGateInput()).toEqual({ hasGitBash: false });
  });
});

describe("resolveSessionShell", () => {
  it("returns the Git Bash binary when it resolves", () => {
    vi.mocked(isBashAvailable).mockReturnValue(true);
    vi.mocked(resolveShellPath).mockReturnValue(
      "C:\\Program Files\\Git\\bin\\bash.exe",
    );

    expect(resolveSessionShell()).toEqual({
      shellPath: "C:\\Program Files\\Git\\bin\\bash.exe",
    });
  });

  it("reports the unified no-shell problem when Git Bash is missing", () => {
    vi.mocked(isBashAvailable).mockReturnValue(false);

    expect(resolveSessionShell()).toEqual({ problem: MSG_NO_SHELL });
  });

  it("reports the same problem when the gate says bash but no path resolved", () => {
    vi.mocked(isBashAvailable).mockReturnValue(true);
    vi.mocked(resolveShellPath).mockReturnValue(undefined);

    expect(resolveSessionShell()).toEqual({ problem: MSG_NO_SHELL });
  });

  it("names Git for Windows and LEWIS_GIT_BASH_PATH in the shared message", () => {
    expect(MSG_NO_SHELL).toContain("Git for Windows");
    expect(MSG_NO_SHELL).toContain("LEWIS_GIT_BASH_PATH");
  });
});
