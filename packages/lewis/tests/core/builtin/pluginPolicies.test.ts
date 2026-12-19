import { describe, expect, it } from "vitest";
import {
  BUILTIN_PLUGIN_POLICIES,
  isBuiltinPluginEnabled,
} from "@core/builtin/pluginPolicies.js";

describe("isBuiltinPluginEnabled", () => {
  it("defaults to off when no entry and no policy", () => {
    expect(isBuiltinPluginEnabled("demo", {})).toBe(false);
  });

  it("loads a plugin whose policy declares defaultEnabled", () => {
    expect(isBuiltinPluginEnabled("demo", {}, { defaultEnabled: true })).toBe(
      true,
    );
  });

  it("keeps an explicit policy of false off", () => {
    expect(isBuiltinPluginEnabled("demo", {}, { defaultEnabled: false })).toBe(
      false,
    );
  });

  it("lets an explicit true entry override a default-off policy", () => {
    expect(
      isBuiltinPluginEnabled(
        "demo",
        { "demo@builtin": true },
        {
          defaultEnabled: false,
        },
      ),
    ).toBe(true);
  });

  it("lets an explicit false entry override a default-on policy", () => {
    expect(
      isBuiltinPluginEnabled(
        "demo",
        { "demo@builtin": false },
        {
          defaultEnabled: true,
        },
      ),
    ).toBe(false);
  });

  it("keys on <name>@builtin, not the plain plugin name", () => {
    expect(
      isBuiltinPluginEnabled("demo", { demo: true }, { defaultEnabled: false }),
    ).toBe(false);
  });

  it("declares diff on by default", () => {
    expect(BUILTIN_PLUGIN_POLICIES.diff?.defaultEnabled).toBe(true);
    expect(isBuiltinPluginEnabled("diff", {})).toBe(true);
    expect(isBuiltinPluginEnabled("diff", { "diff@builtin": false })).toBe(
      false,
    );
  });
});
