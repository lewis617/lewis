import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const { createRequireMock } = vi.hoisted(() => ({
  createRequireMock: vi.fn(),
}));

vi.mock("node:module", () => ({
  createRequire: createRequireMock,
}));

import {
  getRgPath,
  resetRipgrep,
  resolveRipgrep,
} from "@core/utils/ripgrep.js";

/** A require() that fails the way a missing platform package does. */
function missingPlatformPackage(): never {
  throw new Error(
    "Could not find @vscode/ripgrep-darwin-arm64. " +
      "Ensure optionalDependencies are installed for this platform (darwin-arm64).",
  );
}

describe("ripgrep path resolution", () => {
  beforeEach(() => {
    createRequireMock.mockReset();
    resetRipgrep();
  });

  it("stays undefined instead of throwing when the platform binary is missing", () => {
    // A process without the platform package must not crash at module load:
    // only the tools that actually need ripgrep should see it as unavailable.
    createRequireMock.mockReturnValue(missingPlatformPackage);

    expect(getRgPath()).toBeUndefined();
  });

  it("exposes the binary path resolved from @vscode/ripgrep", () => {
    createRequireMock.mockReturnValue(() => ({ rgPath: "/mock/rg" }));

    expect(getRgPath()).toBe("/mock/rg");
  });

  it("memoises a failed resolution until resetRipgrep", () => {
    createRequireMock.mockReturnValue(missingPlatformPackage);
    expect(getRgPath()).toBeUndefined();

    createRequireMock.mockReturnValue(() => ({ rgPath: "/mock/rg" }));
    expect(getRgPath()).toBeUndefined(); // memoised failure — not re-resolved

    resetRipgrep();
    expect(getRgPath()).toBe("/mock/rg");
  });

  it("ignores a module that resolves to something other than a path", () => {
    createRequireMock.mockReturnValue(() => ({ rgPath: 42 }));

    expect(getRgPath()).toBeUndefined();
  });
});

describe("resolveRipgrep", () => {
  it("resolves through an injected require", () => {
    expect(
      resolveRipgrep((() => ({ rgPath: "/cli/rg" })) as unknown as NodeRequire),
    ).toBe("/cli/rg");
  });

  it("returns undefined when the injected require throws", () => {
    expect(
      resolveRipgrep((() => {
        throw new Error("nope");
      }) as unknown as NodeRequire),
    ).toBeUndefined();
  });
});

/**
 * Probing an absent package with `require` can poison Node's module cache for
 * the rest of the process. The check therefore comes from the filesystem — the
 * resolver must not reach `require` for a package that is not on disk.
 */
describe("resolveRipgrep availability gate", () => {
  const gateRoot = path.join(os.tmpdir(), `lewis-ripgrep-gate-${process.pid}`);
  const emptyNodeModules = path.join(gateRoot, "empty", "node_modules");
  const populatedNodeModules = path.join(gateRoot, "populated", "node_modules");

  /** A require() whose candidate node_modules dirs are exactly [dirs]. */
  function fakeRequire(dirs: string[]) {
    const state = { calls: 0 };
    const requireFn = (() => {
      state.calls += 1;
      return { rgPath: "/cli/rg" };
    }) as unknown as NodeRequire;
    (requireFn as unknown as { resolve: { paths: () => string[] } }).resolve = {
      paths: () => dirs,
    };
    return { requireFn, calls: () => state.calls };
  }

  afterAll(() => {
    fs.rmSync(gateRoot, { recursive: true, force: true });
  });

  it("does not require the wrapper when no candidate node_modules has it", () => {
    const { requireFn, calls } = fakeRequire([emptyNodeModules]);

    expect(resolveRipgrep(requireFn)).toBeUndefined();
    expect(calls()).toBe(0);
  });

  it("requires the wrapper when a candidate node_modules has it", () => {
    fs.mkdirSync(path.join(populatedNodeModules, "@vscode", "ripgrep"), {
      recursive: true,
    });
    const { requireFn, calls } = fakeRequire([populatedNodeModules]);

    expect(resolveRipgrep(requireFn)).toBe("/cli/rg");
    expect(calls()).toBe(1);
  });
});
