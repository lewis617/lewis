/**
 * 视图档位（settings.json 顶层 `viewMode`）的判定。
 *
 * 两档显式值：`"focus"` 聚焦视图、`"verbose"` 完整转录。**缺省是完整转录** ——
 * 没写这个键（或写了无法识别的值，例如已退役的 `"default"`）都按完整转录生效。
 * 所有宿主共用这一个判定口，别在各自那里写判定。
 *
 * 本模块必须保持零依赖（只允许 type import）。
 */
import type { ViewMode } from "../types/configuration.js";

/** 是否走聚焦视图：只有显式 `"focus"` 才是聚焦视图。 */
export function isFocusViewMode(mode: ViewMode | undefined): boolean {
  return mode === "focus";
}
