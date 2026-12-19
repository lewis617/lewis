/**
 * CLI 读取的用户设置子集（`~/.lewis/settings.json`）。
 *
 * CLI 只需要启动时读两个顶层键：`viewMode`（持久默认视图）与
 * `prefersReducedMotion`（减少动效），其余键忽略。
 */
import { existsSync, readFileSync } from "fs";
import { getUserConfigPaths } from "./configPaths.js";
import type { ViewMode } from "../types/configuration.js";

export interface CliSettings {
  viewMode?: ViewMode;
  prefersReducedMotion?: boolean;
}

/** 只认 `"focus"`；未设置或其他值都是默认的完整转录。 */
function asViewMode(raw: unknown): ViewMode | undefined {
  return raw === "focus" ? raw : undefined;
}

function parseSettingsFile(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf-8");
  if (raw.trim() === "") return {};
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${filePath} 的顶层必须是 JSON 对象`);
  }
  return parsed as Record<string, unknown>;
}

export function readCliSettings(
  filePath: string = getUserConfigPaths()[0],
): CliSettings {
  let data: Record<string, unknown>;
  try {
    data = parseSettingsFile(filePath);
  } catch {
    return {};
  }
  const settings: CliSettings = {};
  const viewMode = asViewMode(data.viewMode);
  if (viewMode !== undefined) settings.viewMode = viewMode;
  if (typeof data.prefersReducedMotion === "boolean") {
    settings.prefersReducedMotion = data.prefersReducedMotion;
  }
  return settings;
}
