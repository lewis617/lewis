import React from "react";
import { resolve } from "node:path";
import { cleanup, render } from "../helpers/inkHarness.js";
import { afterEach, describe, it, expect, vi } from "vitest";
import type { Message, ToolBlock } from "../../src/core/index.js";
import { stripAnsiColors } from "@core/index.js";
import { DiffManager } from "../../src/components/DiffManager.js";
import { getWorkspaceDiff } from "../../src/core/index.js";
import type { WorkspaceDiffResult } from "../../src/core/utils/workspaceDiff.js";

vi.mock("../../src/core/utils/workspaceDiff.ts", () => ({
  getWorkspaceDiff: vi.fn(),
}));

const DOWN = "\u001B[B";
const UP = "\u001B[A";
const RIGHT = "\u001B[C";
const LEFT = "\u001B[D";
const ENTER = "\r";
const ESC = "\u001B";
const PAGE_DOWN = "\u001B[6~";
const PAGE_UP = "\u001B[5~";

const WORKSPACE_ROOT = resolve("/fake/repo");

const workspaceResult: Extract<WorkspaceDiffResult, { kind: "ok" }> = {
  kind: "ok",
  root: WORKSPACE_ROOT,
  base: { label: "HEAD", sha: "abc", kind: "head", ref: null },
  scope: { kind: "uncommitted" },
  commits: [],
  files: [
    {
      path: "src/a.ts",
      status: "modified",
      additions: 2,
      deletions: 1,
      hunks: [
        "@@ -1,2 +1,3 @@",
        " context",
        "-old line",
        "+new line",
        "+extra",
      ].join("\n"),
      truncated: false,
      binary: false,
    },
    {
      path: "src/b.ts",
      status: "untracked",
      additions: 1,
      deletions: 0,
      hunks: "+only line",
      truncated: false,
      binary: false,
    },
  ],
};

const editBlock = (
  filePath: string,
  oldString: string,
  newString: string,
): ToolBlock => ({
  type: "tool",
  name: "Edit",
  parameters: JSON.stringify({
    file_path: filePath,
    old_string: oldString,
    new_string: newString,
  }),
  stage: "end",
  success: true,
  startLineNumber: 1,
});

const turnMessages = (
  prompt: string,
  filePath: string,
  oldString: string,
  newString: string,
): Message[] => [
  {
    id: "u1",
    role: "user",
    timestamp: new Date().toISOString(),
    blocks: [{ type: "text", content: prompt, stage: "end" }],
  },
  {
    id: "a1",
    role: "assistant",
    timestamp: new Date().toISOString(),
    blocks: [editBlock(filePath, oldString, newString)],
  },
];

const renderDiff = (messages: Message[] = []) => {
  const onCancel = vi.fn();
  const harness = render(
    <DiffManager
      workspaceRoot={WORKSPACE_ROOT}
      messages={messages}
      onCancel={onCancel}
      maxHeight={20}
    />,
  );
  const frame = () => stripAnsiColors(harness.lastFrame() ?? "");
  return { ...harness, onCancel, frame };
};

describe("DiffManager", () => {
  afterEach(() => {
    cleanup();
    vi.mocked(getWorkspaceDiff).mockReset();
  });

  it("lists the uncommitted files with their line counts", async () => {
    vi.mocked(getWorkspaceDiff).mockResolvedValue(workspaceResult);
    const { frame } = renderDiff();

    await vi.waitFor(() => {
      expect(frame()).toContain("src/a.ts");
    });
    const output = frame();
    expect(output).toContain("Uncommitted changes");
    expect(output).toContain("2 files changed");
    expect(output).toContain("+3");
    expect(output).toContain("-1");
    expect(output).toContain("src/b.ts");
    expect(getWorkspaceDiff).toHaveBeenCalledWith(WORKSPACE_ROOT, {
      uncommitted: true,
    });
  });

  it("opens the selected file's hunks and goes back with Escape", async () => {
    vi.mocked(getWorkspaceDiff).mockResolvedValue(workspaceResult);
    const { frame, stdin, settle } = renderDiff();
    await vi.waitFor(() => expect(frame()).toContain("src/a.ts"));

    stdin.write(ENTER);
    await settle();
    let output = frame();
    expect(output).toContain("@@ -1,2 +1,3 @@");
    expect(output).toContain("-old line");
    expect(output).toContain("+new line");
    expect(output).toContain("Esc back");

    // A lone ESC is held by ink's pending-escape timer before it dispatches,
    // so this one has to be waited for rather than settled.
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("@@"));
    output = frame();
    expect(output).toContain("Uncommitted changes");
    expect(output).toContain("▶ src/a.ts");
  });

  it("walks the file list with the arrow keys", async () => {
    vi.mocked(getWorkspaceDiff).mockResolvedValue(workspaceResult);
    const { frame, stdin, settle } = renderDiff();
    await vi.waitFor(() => expect(frame()).toContain("src/a.ts"));

    expect(frame()).toContain("▶ src/a.ts");
    stdin.write(DOWN);
    await settle();
    expect(frame()).toContain("▶ src/b.ts");

    stdin.write(ENTER);
    await settle();
    expect(frame()).toContain("+only line");

    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("+only line"));
    stdin.write(UP);
    await settle();
    expect(frame()).toContain("▶ src/a.ts");
  });

  it("closes the overlay on Escape from the list", async () => {
    vi.mocked(getWorkspaceDiff).mockResolvedValue(workspaceResult);
    const { frame, stdin, onCancel } = renderDiff();
    await vi.waitFor(() => expect(frame()).toContain("src/a.ts"));

    stdin.write(ESC);
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });

  it("switches to a turn's own changes with the right arrow", async () => {
    vi.mocked(getWorkspaceDiff).mockResolvedValue(workspaceResult);
    const { frame, stdin, settle } = renderDiff(
      turnMessages("fix the greeting", "src/turn.ts", "hello", "hi"),
    );
    await vi.waitFor(() => expect(frame()).toContain("src/a.ts"));

    stdin.write(RIGHT);
    await settle();
    let output = frame();
    expect(output).toContain("Turn 1");
    expect(output).toContain('"fix the greeting"');
    expect(output).toContain("src/turn.ts");

    stdin.write(ENTER);
    await settle();
    output = frame();
    expect(output).toContain("-hello");
    expect(output).toContain("+hi");

    // Left goes back to the uncommitted range.
    stdin.write(ESC);
    await vi.waitFor(() => expect(frame()).not.toContain("@@"));
    stdin.write(LEFT);
    await vi.waitFor(() => expect(frame()).toContain("Uncommitted changes"));
  });

  it("scrolls a hunk that is taller than the detail viewport", async () => {
    const lines = Array.from({ length: 60 }, (_, i) => `+line ${i}`);
    vi.mocked(getWorkspaceDiff).mockResolvedValue({
      ...workspaceResult,
      files: [
        {
          path: "src/big.ts",
          status: "modified",
          additions: 60,
          deletions: 0,
          hunks: ["@@ -0,0 +1,60 @@", ...lines].join("\n"),
          truncated: false,
          binary: false,
        },
      ],
    });
    const { frame, stdin, settle } = renderDiff();
    await vi.waitFor(() => expect(frame()).toContain("src/big.ts"));

    stdin.write(ENTER);
    await settle();
    expect(frame()).toContain("line 0");
    expect(frame()).not.toContain("line 59");

    // One page per press, so a single keypress already moves the viewport off
    // the top.
    //
    // Yield one macrotask before the key: the detail frame is painted from the
    // commit where the row count is still 0 (nothing to scroll), and the
    // measured count only lands in the *next* commit — which React schedules as
    // its own macrotask, after `settle()`'s stdout barrier (a microtask) is
    // already done. A page key written in that window is handled by a viewport
    // that still believes there is nothing to scroll and is swallowed.
    await new Promise((resolve) => setImmediate(resolve));
    stdin.write(PAGE_DOWN);
    await vi.waitFor(() => expect(frame()).toContain("↑"));
    expect(frame()).not.toContain("line 0");
    expect(frame()).toContain("Esc back");

    stdin.write(PAGE_UP);
    await vi.waitFor(() => expect(frame()).toContain("line 0"));
  });

  it("explains why there is nothing to show outside a git repository", async () => {
    vi.mocked(getWorkspaceDiff).mockResolvedValue({ kind: "not-a-repo" });
    const { frame } = renderDiff();

    await vi.waitFor(() => {
      expect(frame()).toContain("Not a git repository");
    });
    // No diff ran, so the header has no command to name.
    expect(frame()).not.toContain("git diff");
  });

  it("names the range it actually diffed when there is no commit yet", async () => {
    vi.mocked(getWorkspaceDiff).mockResolvedValue({
      ...workspaceResult,
      base: { label: "索引", sha: null, kind: "index", ref: null },
    });
    const { frame } = renderDiff();

    await vi.waitFor(() => expect(frame()).toContain("src/a.ts"));
    expect(frame()).toContain("git diff --cached");
    expect(frame()).not.toContain("git diff HEAD");
  });

  it("keeps the overlay inside its row budget with a long file list", async () => {
    const files = Array.from({ length: 30 }, (_, index) => ({
      path: `src/file-${index}.ts`,
      status: "modified" as const,
      additions: 1,
      deletions: 0,
      hunks: "@@ -1 +1 @@\n-old\n+new",
      truncated: false,
      binary: false,
    }));
    vi.mocked(getWorkspaceDiff).mockResolvedValue({
      ...workspaceResult,
      files,
    });
    const { frame, stdin, settle } = renderDiff();

    await vi.waitFor(() => expect(frame()).toContain("src/file-0.ts"));
    // maxHeight={20} is the whole overlay: borders, title, stats and hint
    // included, not just the scrolling list.
    expect(frame().split("\n")).toHaveLength(20);
    expect(frame()).toContain("Esc close");

    stdin.write(ENTER);
    await settle();
    expect(frame()).toContain("@@ -1 +1 @@");
    expect(frame()).toContain("Esc back");
    expect(frame().split("\n").length).toBeLessThanOrEqual(20);
  });

  it("shows an untracked file's note above its lines", async () => {
    vi.mocked(getWorkspaceDiff).mockResolvedValue(workspaceResult);
    const { frame, stdin, settle } = renderDiff();
    await vi.waitFor(() => expect(frame()).toContain("src/a.ts"));

    stdin.write(DOWN);
    await settle();
    stdin.write(ENTER);
    await settle();
    const output = frame();
    expect(output).toContain("New file not yet staged");
    expect(output).toContain("+only line");
  });

  it("does not reset the file cursor when an arrow hits the end of the sources", async () => {
    vi.mocked(getWorkspaceDiff).mockResolvedValue(workspaceResult);
    const twoFileTurn: Message[] = [
      {
        id: "u1",
        role: "user",
        timestamp: new Date().toISOString(),
        blocks: [{ type: "text", content: "edit two files", stage: "end" }],
      },
      {
        id: "a1",
        role: "assistant",
        timestamp: new Date().toISOString(),
        blocks: [
          editBlock("src/turn-a.ts", "one", "1"),
          editBlock("src/turn-b.ts", "two", "2"),
        ],
      },
    ];
    const { frame, stdin, settle } = renderDiff(twoFileTurn);
    await vi.waitFor(() => expect(frame()).toContain("src/a.ts"));

    stdin.write(DOWN);
    await settle();
    expect(frame()).toContain("▶ src/b.ts");

    // On the first source ← has nowhere to go: the file cursor must stay put
    // instead of jumping back to the top for a switch that never happened.
    stdin.write(LEFT);
    await settle();
    expect(frame()).toContain("▶ src/b.ts");

    // → switches to the turn, and that switch does reset the cursor.
    stdin.write(RIGHT);
    await settle();
    expect(frame()).toContain("Turn 1");
    expect(frame()).toContain("▶ src/turn-a.ts");

    stdin.write(DOWN);
    await settle();
    expect(frame()).toContain("▶ src/turn-b.ts");

    // Already on the last source: → must leave the cursor on src/turn-b.ts.
    stdin.write(RIGHT);
    await settle();
    expect(frame()).toContain("▶ src/turn-b.ts");
  });

  it("refuses to present a half-finished merge as the user's diff", async () => {
    vi.mocked(getWorkspaceDiff).mockResolvedValue({
      kind: "transient",
      operation: "rebase",
    });
    const { frame } = renderDiff();

    await vi.waitFor(() => {
      expect(frame()).toContain("A rebase is in progress");
    });
  });
});
