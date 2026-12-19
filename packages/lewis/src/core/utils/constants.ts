/**
 * Application constants definition
 */

import path from "path";
import os from "os";

/**
 * Application data storage directory
 * Used to store debug logs, command history and other data
 */
export const DATA_DIRECTORY = path.join(os.homedir(), ".lewis");

/**
 * Prompt history file path
 */
export const PROMPT_HISTORY_FILE = path.join(DATA_DIRECTORY, "history.jsonl");

/**
 * Error log directory path
 */
export const ERROR_LOG_DIRECTORY = path.join(DATA_DIRECTORY, "error-logs");

/**
 * User-level memory file path
 */
export const USER_MEMORY_FILE = path.join(DATA_DIRECTORY, "AGENTS.md");

/**
 * AI related constants
 */
/** Default context window: the input + output budget of one request (aligned with Claude Code). */
export const DEFAULT_LEWIS_CONTEXT_WINDOW = 200000;
export const DEFAULT_LEWIS_MAX_OUTPUT_TOKENS = 32000; // Default output token limit (aligned with Claude Code)

/**
 * AI 回复语言的默认值（未设置 `language` 时生效）。
 *
 * 该值原样注入系统提示的 `# Language\nAlways respond in <值>` 指令；设置界面与
 * 这里共用同一个默认串（`zh-CN` / `en-US`），避免「显示中文、实际生效却不是」。
 */
export const DEFAULT_LANGUAGE = "zh-CN";
