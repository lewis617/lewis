/**
 * The /diff overlay against real git.
 *
 * The unit suite mocks getWorkspaceDiff, so the half that turns git's own
 * output into rows — hunk headers, untracked files, the binary note — is only
 * pinned here. A mocked git cannot tell whether parseUnifiedDiff is fed the
 * shape git actually emits.
 */
import React from "react";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup } from "../helpers/inkHarness.js";
import { stripAnsiColors } from "@core/index.js";
import { DiffManager } from "../../src/components/DiffManager.js";

// Real git subprocesses can take longer than vi.waitFor's 1s default on a
// loaded CI runner (Windows in particular); wait long enough for git to answer
// and raise the test timeout to match.
const GIT_WAIT_TIMEOUT_MS = 10_000;
const GIT_TEST_TIMEOUT_MS = 15_000;

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const repoRoot = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lewis-diff-"));
  git(dir, ["init", "-q"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\n");
  git(dir, ["add", "a.txt"]);
  git(dir, [
    "-c",
    "user.email=test@example.com",
    "-c",
    "user.name=Test",
    "commit",
    "-q",
    "-m",
    "init",
  ]);
  // One edit to a tracked file and one untracked file: the two shapes the
  // overlay renders differently (hunks vs. hunks under a "not staged yet"
  // note).
  fs.writeFileSync(path.join(dir, "a.txt"), "one\nTWO\nthree\n");
  fs.writeFileSync(path.join(dir, "b.txt"), "brand new\n");
  return dir;
})();

afterEach(() => {
  cleanup();
});

afterAll(() => {
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

describe("DiffManager against real git", () => {
  it("lists the working tree's changed files", async () => {
    const { lastFrame } = render(
      <DiffManager
        workspaceRoot={repoRoot}
        messages={[]}
        onCancel={() => {}}
        maxHeight={20}
      />,
    );

    await vi.waitFor(
      () => {
        expect(stripAnsiColors(lastFrame() ?? "")).toContain("a.txt");
      },
      { timeout: GIT_WAIT_TIMEOUT_MS },
    );
    const output = stripAnsiColors(lastFrame() ?? "");
    expect(output).toContain("Uncommitted changes");
    expect(output).toContain("git diff HEAD");
    expect(output).toContain("b.txt");
    expect(output).toContain("2 files changed");
  }, GIT_TEST_TIMEOUT_MS);

  it("shows the edited file's real hunks", async () => {
    const { lastFrame, stdin, settle } = render(
      <DiffManager
        workspaceRoot={repoRoot}
        messages={[]}
        onCancel={() => {}}
        maxHeight={20}
      />,
    );
    await vi.waitFor(
      () => {
        expect(stripAnsiColors(lastFrame() ?? "")).toContain("a.txt");
      },
      { timeout: GIT_WAIT_TIMEOUT_MS },
    );

    stdin.write("\r");
    await settle();
    const output = stripAnsiColors(lastFrame() ?? "");
    expect(output).toContain("@@ -1,2 +1,3 @@");
    expect(output).toContain("-two");
    expect(output).toContain("+TWO");
    expect(output).toContain("+three");
  }, GIT_TEST_TIMEOUT_MS);

  it("marks an untracked file as not staged above its lines", async () => {
    const { lastFrame, stdin, settle } = render(
      <DiffManager
        workspaceRoot={repoRoot}
        messages={[]}
        onCancel={() => {}}
        maxHeight={20}
      />,
    );
    await vi.waitFor(
      () => {
        expect(stripAnsiColors(lastFrame() ?? "")).toContain("a.txt");
      },
      { timeout: GIT_WAIT_TIMEOUT_MS },
    );

    stdin.write("\u001B[B");
    await settle();
    stdin.write("\r");
    await settle();
    const output = stripAnsiColors(lastFrame() ?? "");
    expect(output).toContain("New file not yet staged");
    expect(output).toContain("+brand new");
  }, GIT_TEST_TIMEOUT_MS);
});
