import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Mock } from "vitest";

vi.mock("@core/services/configurationService.js", () => ({
  loadMergedLewisConfig: vi.fn(),
}));

import { loadMergedLewisConfig } from "@core/services/configurationService.js";
import {
  isReplEnabled,
  isReplCoreToolsEnabled,
  REPL_DEFAULT_ENABLED,
  REPL_CORE_TOOLS_DEFAULT_ENABLED,
} from "@core/services/replAvailability.js";

const WORKDIR = "/test/workdir";

function local(settings: unknown): void {
  (loadMergedLewisConfig as Mock).mockReturnValue(settings);
}

describe("replAvailability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should default to enabled", () => {
    expect(REPL_DEFAULT_ENABLED).toBe(true);
  });

  it("should default the core-tool switch to on", () => {
    expect(REPL_CORE_TOOLS_DEFAULT_ENABLED).toBe(true);
  });

  it("should follow the code default when no workdir is given", () => {
    expect(isReplEnabled(undefined)).toBe(REPL_DEFAULT_ENABLED);
    expect(loadMergedLewisConfig).not.toHaveBeenCalled();
  });

  it("should follow the code default when no config exists for the workdir", () => {
    local(null);
    expect(isReplEnabled(WORKDIR)).toBe(REPL_DEFAULT_ENABLED);
    expect(loadMergedLewisConfig).toHaveBeenCalledWith(WORKDIR);
  });

  it("should enable when settings.json sets enableRepl: true", () => {
    local({ enableRepl: true });
    expect(isReplEnabled(WORKDIR)).toBe(true);
  });

  it("should disable when settings.json sets enableRepl: false", () => {
    local({ enableRepl: false });
    expect(isReplEnabled(WORKDIR)).toBe(false);
  });

  it("should still accept the retired enableExec key", () => {
    // A settings file written before the rename has to keep working, both ways.
    local({ enableExec: true });
    expect(isReplEnabled(WORKDIR)).toBe(true);
    local({ enableExec: false });
    expect(isReplEnabled(WORKDIR)).toBe(false);
  });

  it("should prefer enableRepl over enableExec within the local layer", () => {
    local({ enableRepl: true, enableExec: false });
    expect(isReplEnabled(WORKDIR)).toBe(true);
    local({ enableRepl: false, enableExec: true });
    expect(isReplEnabled(WORKDIR)).toBe(false);
  });

  it("should treat a non-boolean as unset rather than coercing it", () => {
    local({ enableRepl: "false" });
    expect(isReplEnabled(WORKDIR)).toBe(true);
  });

  describe("isReplCoreToolsEnabled", () => {
    it("should default to on", () => {
      local(null);
      expect(isReplCoreToolsEnabled(WORKDIR)).toBe(true);
      expect(isReplCoreToolsEnabled(undefined)).toBe(true);
    });

    it("should follow settings.json", () => {
      local({ enableReplCoreTools: false });
      expect(isReplCoreToolsEnabled(WORKDIR)).toBe(false);
    });

    it("should be off whenever the master switch is off", () => {
      // Spec 场景 9: those seven tools must stay declared flat rather than end up
      // neither in `tools[]` nor reachable.
      local({ enableRepl: false, enableReplCoreTools: true });
      expect(isReplCoreToolsEnabled(WORKDIR)).toBe(false);
    });

    it("should be off when the retired key disables the master switch", () => {
      local({ enableExec: false, enableReplCoreTools: true });
      expect(isReplCoreToolsEnabled(WORKDIR)).toBe(false);
    });
  });
});
