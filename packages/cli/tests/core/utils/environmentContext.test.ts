import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as os from "node:os";
import {
  buildEnvironmentContextAnnouncement,
  collectEnvironmentContextState,
  ENVIRONMENT_FULL_HEADING,
  ENVIRONMENT_UPDATE_HEADING,
  NOT_WORKTREE_NOTE,
  readEnvironmentSnapshot,
  renderEnvironmentBlock,
  renderEnvironmentPayload,
  renderEnvironmentUpdate,
  WORKTREE_NOTE,
  type EnvironmentAttachmentDraft,
  type EnvironmentContextSnapshot,
} from "@core/utils/environmentContext.js";
import { createAttachmentBlock } from "@core/utils/attachmentBlocks.js";
import { isGitRepository } from "@core/utils/gitUtils.js";
import { resolveShellKind } from "@core/utils/shell/shellToolGate.js";
import { getPowerShellEdition } from "@core/utils/shell/powershellDetection.js";
import type { Message } from "@core/types/messaging.js";
import type { WorktreeSession } from "@core/utils/worktreeSession.js";

vi.mock("node:os");
vi.mock("@core/utils/gitUtils.js", () => ({
  isGitRepository: vi.fn(),
}));
vi.mock("@core/utils/shell/shellToolGate.js", () => ({
  collectShellToolGateInput: vi.fn(),
  resolveShellKind: vi.fn(),
}));
vi.mock("@core/utils/shell/powershellDetection.js", () => ({
  getPowerShellEdition: vi.fn(),
}));

const worktreeSessionActive: WorktreeSession = {
  originalCwd: "/original/repo",
  worktreePath: "/original/repo/.lewis/worktrees/test-feature",
  worktreeBranch: "lewis-test-feature",
  worktreeName: "test-feature",
  isNew: true,
  repoRoot: "/original/repo",
};

function metaMessage(
  draft: EnvironmentAttachmentDraft,
  id = "m",
): Message {
  return {
    id,
    role: "user",
    timestamp: "2026-09-15T00:00:00.000Z",
    isMeta: true,
    blocks: [
      createAttachmentBlock(draft.kind, draft.payload, draft.rendered),
    ],
  };
}

/** Strip the system-reminder wrapper to inspect the rendered body. */
function unwrapRendered(rendered: string): string {
  const lines = rendered.split("\n");
  if (
    lines[0] === "<system-reminder>" &&
    lines[lines.length - 1] === "</system-reminder>"
  ) {
    return lines.slice(1, -1).join("\n");
  }
  return rendered;
}

function bodyLines(draft: EnvironmentAttachmentDraft): string[] {
  return unwrapRendered(draft.rendered).split("\n");
}

function snapshotOf(draft: EnvironmentAttachmentDraft): EnvironmentContextSnapshot {
  return draft.payload.snapshot;
}

describe("environmentContext", () => {
  beforeEach(() => {
    vi.mocked(resolveShellKind).mockReturnValue("bash");
    vi.mocked(isGitRepository).mockReturnValue("Yes");
    vi.mocked(os.platform).mockReturnValue("linux");
    vi.mocked(os.type).mockReturnValue("Linux");
    vi.mocked(os.release).mockReturnValue("6.8.0");
    process.env.SHELL = "/bin/zsh";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("readEnvironmentSnapshot / renderEnvironmentBlock", () => {
    it("renders the full block with the wording the system prompt used", () => {
      const snapshot = readEnvironmentSnapshot({ workdir: "/some/path" })!;
      const body = renderEnvironmentBlock(snapshot);

      expect(body).toContain("# Environment");
      expect(body).toContain("You have been invoked in the following environment:");
      expect(body).toContain("Primary working directory: /some/path");
      expect(body).toContain("Is a git repository: Yes");
      expect(body).toContain("Platform: linux");
      expect(body).toContain("Shell: zsh");
      expect(body).toContain("OS Version: Linux 6.8.0");
      expect(body).not.toContain("Today's date");
    });

    it("uses originalWorkdir for Primary working directory when provided", () => {
      const snapshot = readEnvironmentSnapshot({
        workdir: "/some/path/subdir",
        originalWorkdir: "/some/path",
      })!;

      const body = renderEnvironmentBlock(snapshot);
      expect(body).toContain("Primary working directory: /some/path");
      expect(body).not.toContain(
        "Primary working directory: /some/path/subdir",
      );
    });

    it("computes isGitRepo from the moving workdir", () => {
      vi.mocked(isGitRepository).mockImplementation(
        (workdir: string) => (workdir.startsWith("/repo") ? "Yes" : "No") as
          | "Yes"
          | "No",
      );

      const inRepo = readEnvironmentSnapshot({ workdir: "/repo/sub" })!;
      expect(inRepo.isGitRepo).toBe(true);
      expect(renderEnvironmentBlock(inRepo)).toContain(
        "Is a git repository: Yes",
      );

      const outside = readEnvironmentSnapshot({ workdir: "/tmp/outside" })!;
      expect(outside.isGitRepo).toBe(false);
      expect(renderEnvironmentBlock(outside)).toContain(
        "Is a git repository: No",
      );
    });

    it("adds the worktree warning only when a worktree session is active", () => {
      const withWorktree = readEnvironmentSnapshot({
        workdir: "/original/repo/.lewis/worktrees/test-feature",
        worktreeSession: worktreeSessionActive,
      })!;
      expect(withWorktree.isWorktree).toBe(true);
      expect(renderEnvironmentBlock(withWorktree)).toContain(WORKTREE_NOTE);

      const withoutWorktree = readEnvironmentSnapshot({
        workdir: "/some/path",
      })!;
      expect(withoutWorktree.isWorktree).toBe(false);
      expect(renderEnvironmentBlock(withoutWorktree)).not.toContain(
        "This is a git worktree",
      );
    });

    it("lists additional working directories as bullets", () => {
      const snapshot = readEnvironmentSnapshot({
        workdir: "/some/path",
        additionalWorkingDirectories: ["/some/path/config", "/opt/shared"],
      })!;
      const body = renderEnvironmentBlock(snapshot);

      expect(body).toContain("Additional working directories:");
      expect(body).toContain("  - /some/path/config");
      expect(body).toContain("  - /opt/shared");
      expect(body.indexOf("Additional working directories:")).toBeLessThan(
        body.indexOf("  - /some/path/config"),
      );
    });

    it("omits the additional directories section when empty", () => {
      const snapshot = readEnvironmentSnapshot({ workdir: "/some/path" })!;
      expect(renderEnvironmentBlock(snapshot)).not.toContain(
        "Additional working directories:",
      );
    });

    it("reports the PowerShell shell when the session switched to it", () => {
      vi.mocked(resolveShellKind).mockReturnValue("powershell");
      vi.mocked(getPowerShellEdition).mockReturnValue("core");

      const snapshot = readEnvironmentSnapshot({ workdir: "/some/path" })!;
      expect(renderEnvironmentBlock(snapshot)).toContain("Shell: PowerShell 7");
    });

    it("returns null when there is no working directory", () => {
      expect(readEnvironmentSnapshot({})).toBeNull();
      expect(buildEnvironmentContextAnnouncement(null, {})).toBeNull();
    });
  });

  describe("first announcement (full block)", () => {
    it("carries the complete snapshot in the payload and renders the full block without a marker", () => {
      const draft = buildEnvironmentContextAnnouncement(null, {
        workdir: "/some/path",
      });

      expect(draft).not.toBeNull();
      expect(draft!.kind).toBe("environment");
      expect(draft!.payload).toEqual({
        snapshot: {
          workingDirectory: "/some/path",
          isGitRepo: true,
          isWorktree: false,
          additionalWorkingDirectories: [],
          platform: "linux",
          shell: "zsh",
          osVersion: "Linux 6.8.0",
        },
      });
      expect(draft!.rendered).toContain("<system-reminder>");
      expect(draft!.rendered).not.toContain("environment-context");
      expect(draft!.rendered).not.toContain("<!--");

      const lines = bodyLines(draft!);
      expect(lines[0]).toBe(ENVIRONMENT_FULL_HEADING);
      expect(lines).toContain(" - Primary working directory: /some/path");
    });

    it("renders the same content when falling back to renderEnvironmentPayload", () => {
      const draft = buildEnvironmentContextAnnouncement(null, {
        workdir: "/some/path",
      })!;
      expect(renderEnvironmentPayload(draft.payload)).toBe(draft.rendered);
    });
  });

  describe("incremental updates", () => {
    it("stays silent while the environment is unchanged", () => {
      const options = { workdir: "/some/path" };
      const first = buildEnvironmentContextAnnouncement(null, options)!;
      const state = collectEnvironmentContextState([metaMessage(first)]);

      expect(buildEnvironmentContextAnnouncement(state, options)).toBeNull();
    });

    it("stays silent when additional directories are merely reordered", () => {
      const first = buildEnvironmentContextAnnouncement(null, {
        workdir: "/some/path",
        additionalWorkingDirectories: ["/opt/a", "/opt/b"],
      })!;
      const state = collectEnvironmentContextState([metaMessage(first)]);

      expect(
        buildEnvironmentContextAnnouncement(state, {
          workdir: "/some/path",
          additionalWorkingDirectories: ["/opt/b", "/opt/a"],
        }),
      ).toBeNull();
    });

    it("sends only the git line when the git state flips", () => {
      const options = { workdir: "/some/path" };
      const first = buildEnvironmentContextAnnouncement(null, options)!;
      const state = collectEnvironmentContextState([metaMessage(first)]);

      vi.mocked(isGitRepository).mockReturnValue("No");
      const next = buildEnvironmentContextAnnouncement(state, options)!;

      expect(bodyLines(next)).toEqual([
        ENVIRONMENT_UPDATE_HEADING,
        "Is a git repository: No (was Yes)",
      ]);
      expect(next.payload.changes?.isGitRepo).toEqual({
        from: true,
        to: false,
      });
      // The payload snapshot already carries the new, complete snapshot.
      expect(snapshotOf(next).isGitRepo).toBe(false);
      expect(snapshotOf(next).workingDirectory).toBe("/some/path");
      // Fallback renderer reproduces the frozen rendering.
      expect(renderEnvironmentPayload(next.payload)).toBe(next.rendered);
    });

    it("splits additional directory changes into added / removed lists", () => {
      const first = buildEnvironmentContextAnnouncement(null, {
        workdir: "/some/path",
        additionalWorkingDirectories: ["/opt/old", "/opt/keep"],
      })!;
      const state = collectEnvironmentContextState([metaMessage(first)]);

      const next = buildEnvironmentContextAnnouncement(state, {
        workdir: "/some/path",
        additionalWorkingDirectories: ["/opt/keep", "/opt/new"],
      })!;

      expect(bodyLines(next)).toEqual([
        ENVIRONMENT_UPDATE_HEADING,
        "Additional working directories added:",
        "  - /opt/new",
        "Additional working directories removed:",
        "  - /opt/old",
      ]);
      expect(next.payload.changes).toMatchObject({
        additionalWorkingDirectoriesAdded: ["/opt/new"],
        additionalWorkingDirectoriesRemoved: ["/opt/old"],
      });
      expect(snapshotOf(next).additionalWorkingDirectories).toEqual([
        "/opt/keep",
        "/opt/new",
      ]);
    });

    it("sends only the shell line when the shell switches", () => {
      const options = { workdir: "/some/path" };
      const first = buildEnvironmentContextAnnouncement(null, options)!;
      const state = collectEnvironmentContextState([metaMessage(first)]);

      vi.mocked(resolveShellKind).mockReturnValue("powershell");
      vi.mocked(getPowerShellEdition).mockReturnValue("core");

      const next = buildEnvironmentContextAnnouncement(state, options)!;
      const [heading, line, ...rest] = bodyLines(next);

      expect(heading).toBe(ENVIRONMENT_UPDATE_HEADING);
      expect(line).toMatch(/^Shell: PowerShell 7 .* \(was zsh\)$/);
      expect(rest).toEqual([]);
    });

    it("sends only the platform / OS lines when they change", () => {
      const options = { workdir: "/some/path" };
      const first = buildEnvironmentContextAnnouncement(null, options)!;
      const state = collectEnvironmentContextState([metaMessage(first)]);

      vi.mocked(os.platform).mockReturnValue("darwin");
      vi.mocked(os.type).mockReturnValue("Darwin");
      vi.mocked(os.release).mockReturnValue("24.0.0");

      const next = buildEnvironmentContextAnnouncement(state, options)!;
      expect(bodyLines(next)).toEqual([
        ENVIRONMENT_UPDATE_HEADING,
        "Platform: darwin (was linux)",
        "OS Version: Darwin 24.0.0 (was Linux 6.8.0)",
      ]);
    });

    it("sends the worktree note when a worktree session starts and the off-note when it ends", () => {
      const options = { workdir: "/original/repo" };
      const first = buildEnvironmentContextAnnouncement(null, options)!;
      let state = collectEnvironmentContextState([metaMessage(first)]);

      const started = buildEnvironmentContextAnnouncement(state, {
        workdir: "/original/repo/.lewis/worktrees/test-feature",
        originalWorkdir: "/original/repo",
        worktreeSession: worktreeSessionActive,
      })!;
      expect(bodyLines(started)).toEqual([
        ENVIRONMENT_UPDATE_HEADING,
        WORKTREE_NOTE,
      ]);
      expect(snapshotOf(started).isWorktree).toBe(true);

      state = collectEnvironmentContextState([metaMessage(started)]);
      const ended = buildEnvironmentContextAnnouncement(state, {
        workdir: "/original/repo",
        originalWorkdir: "/original/repo",
        worktreeSession: null,
      })!;
      expect(bodyLines(ended)).toEqual([
        ENVIRONMENT_UPDATE_HEADING,
        NOT_WORKTREE_NOTE,
      ]);
    });

    it("reports a moved primary working directory with (was …)", () => {
      const first = buildEnvironmentContextAnnouncement(null, {
        workdir: "/repo",
        originalWorkdir: "/repo",
      })!;
      const state = collectEnvironmentContextState([metaMessage(first)]);

      const next = buildEnvironmentContextAnnouncement(state, {
        workdir: "/repo-next",
        originalWorkdir: "/repo-next",
      })!;
      expect(bodyLines(next)).toEqual([
        ENVIRONMENT_UPDATE_HEADING,
        "Primary working directory: /repo-next (was /repo)",
      ]);
    });

    it("diffs against the newest snapshot when the moving workdir crosses a repo boundary", () => {
      vi.mocked(isGitRepository).mockImplementation(
        (workdir: string) => (workdir.startsWith("/repo") ? "Yes" : "No") as
          | "Yes"
          | "No",
      );
      const options = { workdir: "/repo/sub", originalWorkdir: "/repo" };
      const first = buildEnvironmentContextAnnouncement(null, options)!;
      const state = collectEnvironmentContextState([metaMessage(first)]);

      const next = buildEnvironmentContextAnnouncement(state, {
        ...options,
        workdir: "/tmp/outside",
      })!;
      // Only the git fact moved; the primary directory did not.
      expect(bodyLines(next)).toEqual([
        ENVIRONMENT_UPDATE_HEADING,
        "Is a git repository: No (was Yes)",
      ]);
    });

    it("chains updates: each one is relative to the snapshot in the previous payload", () => {
      const options = { workdir: "/some/path" };
      const first = buildEnvironmentContextAnnouncement(null, options)!;

      vi.mocked(isGitRepository).mockReturnValue("No");
      const second = buildEnvironmentContextAnnouncement(
        collectEnvironmentContextState([metaMessage(first)]),
        options,
      )!;
      expect(bodyLines(second)).toEqual([
        ENVIRONMENT_UPDATE_HEADING,
        "Is a git repository: No (was Yes)",
      ]);

      // Third change: only the new fact, not a running recap of both changes.
      vi.mocked(resolveShellKind).mockReturnValue("powershell");
      vi.mocked(getPowerShellEdition).mockReturnValue("core");
      const third = buildEnvironmentContextAnnouncement(
        collectEnvironmentContextState([metaMessage(second)]),
        options,
      )!;
      expect(bodyLines(third)).toEqual([
        ENVIRONMENT_UPDATE_HEADING,
        "Shell: PowerShell 7 (pwsh — `&&` and `||` are available) (was zsh)",
      ]);
      // Every payload holds the complete snapshot, so the chain never loses
      // earlier facts.
      expect(snapshotOf(third)).toMatchObject({
        isGitRepo: false,
        shell: "PowerShell 7 (pwsh — `&&` and `||` are available)",
      });

      // Going back to the first value is a change relative to the newest
      // snapshot, not a no-op.
      vi.mocked(isGitRepository).mockReturnValue("Yes");
      const fourth = buildEnvironmentContextAnnouncement(
        collectEnvironmentContextState([metaMessage(third)]),
        options,
      )!;
      expect(bodyLines(fourth)).toEqual([
        ENVIRONMENT_UPDATE_HEADING,
        "Is a git repository: Yes (was No)",
      ]);
    });

    it("stays silent when a change reverts before the next announcement", () => {
      const options = { workdir: "/some/path" };
      const first = buildEnvironmentContextAnnouncement(null, options)!;
      const state = collectEnvironmentContextState([metaMessage(first)]);

      vi.mocked(isGitRepository).mockReturnValue("No");
      vi.mocked(isGitRepository).mockReturnValue("Yes");
      expect(buildEnvironmentContextAnnouncement(state, options)).toBeNull();
    });
  });

  describe("falling back to the full block when no snapshot is readable", () => {
    it("sends the full block again after the history lost its attachments (compaction / rewind)", () => {
      const first = buildEnvironmentContextAnnouncement(null, {
        workdir: "/some/path",
      })!;
      expect(first.rendered).toContain("# Environment");

      const state = collectEnvironmentContextState([
        {
          id: "compact",
          role: "assistant",
          timestamp: "2026-09-15T00:00:00.000Z",
          blocks: [{ type: "compact", content: "Summary of earlier turns" }],
        } as unknown as Message,
      ]);
      expect(state).toBeNull();

      const again = buildEnvironmentContextAnnouncement(state, {
        workdir: "/some/path",
      })!;
      expect(bodyLines(again)[0]).toBe(ENVIRONMENT_FULL_HEADING);
      expect(bodyLines(again)).toContain(
        " - Primary working directory: /some/path",
      );
    });

    it("sends the full block when the newest attachment payload is malformed, even if an older one is readable", () => {
      const options = { workdir: "/some/path" };
      const first = buildEnvironmentContextAnnouncement(null, options)!;
      const broken: Message = {
        id: "broken",
        role: "user",
        timestamp: "2026-09-15T00:00:00.000Z",
        isMeta: true,
        blocks: [
          createAttachmentBlock(
            "environment",
            { snapshot: { workingDirectory: "/some/path" } },
            "<system-reminder>\n# Environment update\nIs a git repository: No (was Yes)\n</system-reminder>",
          ),
        ],
      };

      const state = collectEnvironmentContextState([
        metaMessage(first),
        broken,
      ]);
      expect(state).toBeNull();

      vi.mocked(isGitRepository).mockReturnValue("No");
      const next = buildEnvironmentContextAnnouncement(state, options)!;
      expect(bodyLines(next)[0]).toBe(ENVIRONMENT_FULL_HEADING);
      expect(bodyLines(next)).toContain(" - Is a git repository: No");
    });
  });

  describe("collectEnvironmentContextState", () => {
    it("returns the snapshot of the last environment attachment in the history", () => {
      const first = buildEnvironmentContextAnnouncement(null, {
        workdir: "/some/path",
      })!;
      vi.mocked(isGitRepository).mockReturnValue("No");
      const second = buildEnvironmentContextAnnouncement(
        collectEnvironmentContextState([metaMessage(first)]),
        { workdir: "/some/path" },
      )!;

      const state = collectEnvironmentContextState([
        metaMessage(first, "first"),
        metaMessage(second, "second"),
      ]);

      expect(state).toEqual(snapshotOf(second));
      expect(state).toEqual(
        collectEnvironmentContextState([metaMessage(second)]),
      );
    });

    it("ignores rendered announcements quoted in non-meta messages", () => {
      const announcement = buildEnvironmentContextAnnouncement(null, {
        workdir: "/some/path",
      })!;
      const quoted: Message = {
        id: "u",
        role: "user",
        timestamp: "2026-09-15T00:00:00.000Z",
        blocks: [{ type: "text", content: announcement.rendered }],
      };

      expect(collectEnvironmentContextState([quoted])).toBeNull();
    });

    it("rejects a payload missing required fields instead of throwing", () => {
      const broken: Message = {
        id: "broken",
        role: "user",
        timestamp: "2026-09-15T00:00:00.000Z",
        isMeta: true,
        blocks: [
          createAttachmentBlock(
            "environment",
            { snapshot: { workingDirectory: "/some/path" } },
            "<system-reminder>\n# Environment\n</system-reminder>",
          ),
        ],
      };
      expect(collectEnvironmentContextState([broken])).toBeNull();
    });
  });

  describe("renderEnvironmentPayload", () => {
    it("returns null for malformed payloads", () => {
      expect(renderEnvironmentPayload(null)).toBeNull();
      expect(renderEnvironmentPayload({ snapshot: {} })).toBeNull();
    });

    it("falls back to the full block when changes are malformed", () => {
      const snapshot = readEnvironmentSnapshot({ workdir: "/some/path" })!;
      const rendered = renderEnvironmentPayload({
        snapshot,
        changes: { additionalWorkingDirectoriesAdded: "bad" },
      });
      expect(rendered).toContain("# Environment");
      expect(rendered).toContain("Primary working directory: /some/path");
    });
  });

  describe("renderEnvironmentUpdate", () => {
    it("returns no lines for identical snapshots", () => {
      const snapshot = readEnvironmentSnapshot({ workdir: "/some/path" })!;
      expect(renderEnvironmentUpdate(snapshot, snapshot)).toEqual([]);
    });
  });
});
