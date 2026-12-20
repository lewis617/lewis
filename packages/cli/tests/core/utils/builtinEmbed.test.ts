import { describe, it, expect, vi, beforeEach } from "vitest";
import { join } from "path";

vi.mock("os", () => ({
  tmpdir: () => "/tmp",
}));

vi.mock("fs", async () => {
  const actual = await vi.importActual<typeof import("fs")>("fs");
  return {
    ...actual,
    existsSync: vi.fn(),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
  };
});

vi.mock("@core/builtin/index.js", () => ({
  BUILTIN_CONTENT: {
    "skills/loop/SKILL.md": "loop content",
    "subagents/explore.md": "explore content",
    "plugins/demo/plugin.json": "plugin content",
  },
}));

import * as fs from "fs";
import { getBuiltinCacheKey } from "@core/utils/builtinEmbed.js";

// ensureBuiltinMaterialized memoizes per module instance, so each test that
// exercises materialization runs on a fresh module.
async function freshMaterializer(): Promise<
  typeof import("@core/utils/builtinEmbed.js")
> {
  vi.resetModules();
  return await import("@core/utils/builtinEmbed.js");
}

describe("builtinEmbed", () => {
  const expectedDir = join("/tmp", "lewis-builtin", getBuiltinCacheKey());

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("computes a deterministic content-hash key", () => {
    expect(getBuiltinCacheKey()).toMatch(/^[0-9a-f]{16}$/);
    expect(getBuiltinCacheKey()).toBe(getBuiltinCacheKey());
  });

  it("materializes builtin content under tmpdir/lewis-builtin/<hash>", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const { ensureBuiltinMaterialized } = await freshMaterializer();

    const dir = ensureBuiltinMaterialized();

    expect(dir).toBe(expectedDir);
    expect(fs.mkdirSync).toHaveBeenCalledWith(
      expectedDir,
      expect.objectContaining({ recursive: true, mode: 0o700 }),
    );
    for (const rel of [
      "skills/loop/SKILL.md",
      "subagents/explore.md",
      "plugins/demo/plugin.json",
    ]) {
      expect(fs.writeFileSync).toHaveBeenCalledWith(
        join(expectedDir, rel),
        expect.any(String),
      );
    }
    // Nested dirs are created before their files.
    expect(fs.mkdirSync).toHaveBeenCalledWith(
      join(expectedDir, "skills/loop"),
      expect.any(Object),
    );
  });

  it("writes the completion marker last", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const { ensureBuiltinMaterialized } = await freshMaterializer();

    ensureBuiltinMaterialized();

    const markerIndex = vi.mocked(fs.writeFileSync).mock.calls.length - 1;
    expect(vi.mocked(fs.writeFileSync).mock.calls[markerIndex][0]).toBe(
      join(expectedDir, ".lewis-builtin-complete"),
    );
  });

  it("memoizes: a second call does not rewrite", async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const { ensureBuiltinMaterialized } = await freshMaterializer();

    ensureBuiltinMaterialized();
    const firstWriteCount = vi.mocked(fs.writeFileSync).mock.calls.length;

    ensureBuiltinMaterialized();

    expect(vi.mocked(fs.writeFileSync).mock.calls.length).toBe(firstWriteCount);
  });

  it("skips writing when the marker already exists", async () => {
    vi.mocked(fs.existsSync).mockImplementation((p) => {
      return p === join(expectedDir, ".lewis-builtin-complete");
    });
    const { ensureBuiltinMaterialized } = await freshMaterializer();

    expect(ensureBuiltinMaterialized()).toBe(expectedDir);
    expect(fs.mkdirSync).not.toHaveBeenCalled();
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });
});
