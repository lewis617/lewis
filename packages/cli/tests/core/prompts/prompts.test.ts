import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  buildSystemPrompt,
  DEFAULT_SYSTEM_PROMPT,
  getShellInfoLine,
  type SystemPromptBlock,
} from "@core/prompts/index.js";
import * as os from "node:os";
import { isGitRepository } from "@core/utils/gitUtils.js";
import { resolveShellKind } from "@core/utils/shell/shellToolGate.js";
import { getPowerShellEdition } from "@core/utils/shell/powershellDetection.js";
import type { WorktreeSession } from "@core/utils/worktreeSession.js";

vi.mock("node:os");
vi.mock("@core/utils/gitUtils.js");
vi.mock("@core/utils/shell/shellToolGate.js", () => ({
  collectShellToolGateInput: vi.fn(),
  resolveShellKind: vi.fn(),
}));
vi.mock("@core/utils/shell/powershellDetection.js", () => ({
  getPowerShellEdition: vi.fn(),
}));

/** Flatten SystemPromptBlock[] into a single string for string-based assertions */
function flattenBlocks(blocks: SystemPromptBlock[]): string {
  return blocks.map((b) => b.text).join("\n\n");
}

const worktreeSessionActive: WorktreeSession = {
  originalCwd: "/original/repo",
  worktreePath: "/original/repo/.lewis/worktrees/test-feature",
  worktreeBranch: "lewis-test-feature",
  worktreeName: "test-feature",
  isNew: true,
  repoRoot: "/original/repo",
};

describe("prompts", () => {
  beforeEach(() => {
    // A POSIX session by default; the shell-info cases below pick their own.
    vi.mocked(resolveShellKind).mockReturnValue("bash");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("buildSystemPrompt", () => {
    it("keeps the main agent's environment facts out of the system prompt", () => {
      vi.mocked(isGitRepository).mockReturnValue("Yes");
      vi.mocked(os.platform).mockReturnValue("linux");
      vi.mocked(os.type).mockReturnValue("Linux");
      vi.mocked(os.release).mockReturnValue("6.8.0");

      const result = flattenBlocks(
        buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {
          workdir: "/some/path",
          worktreeSession: worktreeSessionActive,
          additionalWorkingDirectories: ["/some/path/config"],
        }),
      );

      // Announced as an isMeta user message instead: a mid-session change to any
      // of these facts must not rewrite the cached prefix (see
      // utils/environmentContext.ts).
      expect(result).not.toContain("# Environment");
      expect(result).not.toContain("Primary working directory");
      expect(result).not.toContain("Is a git repository");
      expect(result).not.toContain("Additional working directories");
      expect(result).not.toContain("This is a git worktree");
      expect(result).not.toContain("OS Version:");
    });

    it("should include autoMemory when provided", () => {
      const result = flattenBlocks(
        buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {
          autoMemory: { directory: "/mem", content: "Memory Content" },
        }),
      );
      expect(result).toContain("auto memory");
      expect(result).toContain("## MEMORY.md\n\nMemory Content");
    });

    it("should handle empty autoMemory content", () => {
      const result = flattenBlocks(
        buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {
          autoMemory: { directory: "/mem", content: "" },
        }),
      );
      expect(result).toContain("auto memory");
      expect(result).not.toContain("## MEMORY.md");
    });

    it("should include language when provided", () => {
      const result = flattenBlocks(
        buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {
          language: "Spanish",
        }),
      );
      expect(result).toContain("# Language\nAlways respond in Spanish.");
    });

    it("should not include plan mode in system prompt (moved to system-reminder messages)", () => {
      const result = flattenBlocks(
        buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {}),
      );
      expect(result).not.toContain("Plan mode is active.");
    });

    it("should not include memory context in system prompt (moved to messages array)", () => {
      const result = flattenBlocks(
        buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {}),
      );
      expect(result).not.toContain("## Memory Context");
    });

    it("keeps the subagent behavioural notes but no environment facts in a subagent's system prompt", () => {
      const originalShell = process.env.SHELL;
      process.env.SHELL = "/bin/bash";

      vi.mocked(isGitRepository).mockReturnValue("Yes");
      vi.mocked(os.platform).mockReturnValue("linux");
      vi.mocked(os.type).mockReturnValue("Linux");
      vi.mocked(os.release).mockReturnValue("6.8.0");

      const result = flattenBlocks(
        buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {
          workdir: "/some/path",
          isSubagent: true,
          worktreeSession: worktreeSessionActive,
          additionalWorkingDirectories: ["/some/path/config", "/opt/shared"],
        }),
      );

      // The behavioural notes are not environment facts and stay.
      expect(result).toContain("Notes:");
      expect(result).toContain(
        "Agent threads always have their cwd reset between shell calls",
      );
      expect(result).toContain("MUST avoid using emojis");
      expect(result).toContain("Do not use a colon before tool calls");

      // Environment facts come from the isMeta user message for every agent,
      // subagents included (see utils/environmentContext.ts).
      expect(result).not.toContain("# Environment");
      expect(result).not.toContain("<env>");
      expect(result).not.toContain("Here is useful information about the environment");
      expect(result).not.toContain("Primary working directory");
      expect(result).not.toContain("Working directory:");
      expect(result).not.toContain("Is directory a git repo");
      expect(result).not.toContain("Is a git repository");
      expect(result).not.toContain("Additional working directories");
      expect(result).not.toContain("This is a git worktree");
      expect(result).not.toContain("original repository root");
      expect(result).not.toContain("Platform:");
      expect(result).not.toContain("Shell:");
      expect(result).not.toContain("OS Version:");
      expect(result).not.toContain("Today's date");

      process.env.SHELL = originalShell;
    });

    describe("getShellInfoLine", () => {
      it("names PowerShell 7 and says && is available", () => {
        vi.mocked(resolveShellKind).mockReturnValue("powershell");
        vi.mocked(getPowerShellEdition).mockReturnValue("core");

        expect(getShellInfoLine("/some/path")).toBe(
          "Shell: PowerShell 7 (pwsh — `&&` and `||` are available)",
        );
      });

      it("warns a 5.1 session that && is not available", () => {
        vi.mocked(resolveShellKind).mockReturnValue("powershell");
        vi.mocked(getPowerShellEdition).mockReturnValue("desktop");

        expect(getShellInfoLine("/some/path")).toBe(
          "Shell: Windows PowerShell 5.1 (no `&&` / `||` — chain with `A; if ($?) { B }`)",
        );
      });

      it("assumes 5.1 when the PowerShell edition could not be detected", () => {
        vi.mocked(resolveShellKind).mockReturnValue("powershell");
        vi.mocked(getPowerShellEdition).mockReturnValue(undefined);

        expect(getShellInfoLine("/some/path")).toContain(
          "assume Windows PowerShell 5.1",
        );
      });

      it("reports a session that has no shell at all", () => {
        vi.mocked(resolveShellKind).mockReturnValue("none");

        const line = getShellInfoLine("/some/path");
        expect(line).toContain("Shell: none available");
        // Nothing to teach: no syntax advice for a shell that cannot run.
        expect(line).not.toContain("Unix shell syntax");
      });

      it("keeps the Unix-syntax hint only for a Git Bash executor on win32", () => {
        const originalShell = process.env.SHELL;
        process.env.SHELL = "/bin/bash";
        vi.mocked(os.platform).mockReturnValue("win32");
        vi.mocked(resolveShellKind).mockReturnValue("bash");

        expect(getShellInfoLine("/some/path")).toContain("Unix shell syntax");

        process.env.SHELL = originalShell;
      });
    });

  });

  describe("buildSystemPrompt block structure", () => {
    it("should return an array of SystemPromptBlock", () => {
      const blocks = buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {
        workdir: "/some/path",
      });

      expect(Array.isArray(blocks)).toBe(true);
      expect(blocks.length).toBeGreaterThanOrEqual(1);
      blocks.forEach((block) => {
        expect(block).toHaveProperty("text");
        expect(block).toHaveProperty("cacheable");
        expect(typeof block.text).toBe("string");
        expect(typeof block.cacheable).toBe("boolean");
      });
    });

    it("should mark the first block as cacheable (static)", () => {
      const blocks = buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {
        workdir: "/some/path",
      });

      expect(blocks[0].cacheable).toBe(true);
      expect(blocks[0].text).toContain(DEFAULT_SYSTEM_PROMPT);
    });

    it("should mark session blocks as not cacheable", () => {
      const blocks = buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {
        language: "English",
        autoMemory: { directory: "/mem", content: "some memory" },
      });

      const dynamicBlock = blocks.find((b) => !b.cacheable);
      expect(dynamicBlock).toBeDefined();
      expect(dynamicBlock!.text).toContain("# Language");
      expect(dynamicBlock!.text).toContain("auto memory");
      // Environment facts are an isMeta message now, not a session section.
      expect(dynamicBlock!.text).not.toContain("# Environment");
    });

    it("should keep static block stable regardless of dynamic content changes", () => {
      const blocks1 = buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {
        language: "Spanish",
      });
      const blocks2 = buildSystemPrompt(DEFAULT_SYSTEM_PROMPT, [], {
        language: "French",
      });

      // Static block (cacheable) should be identical regardless of workdir
      const static1 = blocks1
        .filter((b) => b.cacheable)
        .map((b) => b.text)
        .join("\n\n");
      const static2 = blocks2
        .filter((b) => b.cacheable)
        .map((b) => b.text)
        .join("\n\n");
      expect(static1).toBe(static2);

      // Dynamic blocks should differ
      const dynamic1 = blocks1
        .filter((b) => !b.cacheable)
        .map((b) => b.text)
        .join("\n\n");
      const dynamic2 = blocks2
        .filter((b) => !b.cacheable)
        .map((b) => b.text)
        .join("\n\n");
      expect(dynamic1).not.toBe(dynamic2);
    });
  });
});
