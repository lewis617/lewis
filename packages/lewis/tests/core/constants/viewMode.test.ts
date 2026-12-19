import { describe, expect, it } from "vitest";
import { isFocusViewMode } from "@core/constants/viewMode.js";

/**
 * 视图档位判定：缺省（未设置）是完整转录，只有显式 `"focus"` 才是聚焦视图。
 * 退役的 `"verbose"` / `"default"` 读作未设置。
 */
describe("viewMode", () => {
  it("只有显式 focus 才算聚焦：未设置是完整转录", () => {
    expect(isFocusViewMode(undefined)).toBe(false);
    expect(isFocusViewMode("focus")).toBe(true);
  });
});
