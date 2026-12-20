import { CustomSlashCommand } from "./commands.js";
import { Skill } from "./skills.js";
import { LspConfig } from "./lsp.js";
import { McpConfig, McpServerConfig } from "./mcp.js";
import { PartialHookConfiguration } from "./configuration.js";
import { SubagentConfiguration } from "../utils/subagentParser.js";
import { WorkflowMeta } from "../workflow/types.js";

/**
 * Plugin manifest structure (.lewis-plugin/plugin.json)
 */
export interface PluginManifest {
  name: string;
  description: string;
  /**
   * Optional: plugins in the Claude Code ecosystem often omit it. Install and load both fall back to `1.0.0`.
   */
  version?: string;
  author?: {
    name: string;
  };
  /**
   * Inline MCP server declarations, equivalent to a sibling `.mcp.json`. Claude Code also allows a path string or array of
   * paths here; only the object form is supported.
   */
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * 插件自己的配置 schema（社区写法）。
   *
   * 只有 `default` 参与取值；`type` / `title` / `description` 留作将来的配置界面用，
   * 现在原样保存、不做解释。
   */
  userConfig?: Record<string, PluginUserConfigField>;
}

/** `userConfig` 里的一项。 */
export interface PluginUserConfigField {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
}

/**
 * Plugin configuration in AgentOptions or lewis.settings.json
 */
export interface PluginConfig {
  type: "local";
  path: string;
}

/** A plugin root that failed to load during the most recent load/reload. */
export interface PluginLoadFailure {
  path: string;
  error: string;
}

/** Result of `Agent.reloadPlugins()` / `PluginManager.reloadAllPlugins()`. */
export interface PluginReloadResult {
  /** Plugin names loaded after the reload. */
  plugins: string[];
  /** Plugins that could not be loaded; the reload does not roll back. */
  failures: PluginLoadFailure[];
}

/**
 * A workflow script shipped by a plugin (`<pluginRoot>/workflows/<name>.js`).
 *
 * The invocation name is `<pluginName>:<name>`, where `<name>` is the file stem
 * — not `meta.name`, which is display-only.
 */
export interface PluginWorkflow {
  /** File stem of the script, e.g. `scan` for `workflows/scan.js`. */
  name: string;
  description: string;
  /** Absolute path inside the installed plugin version directory. */
  path: string;
  meta: WorkflowMeta;
}

/**
 * Represents a loaded plugin in the system
 */
export interface Plugin extends PluginManifest {
  /** Always resolved on load: a missing manifest version becomes `1.0.0` (A-022). */
  version: string;
  path: string;
  commands: CustomSlashCommand[];
  skills: Skill[];
  agents: SubagentConfiguration[];
  lspConfig?: LspConfig;
  mcpConfig?: McpConfig;
  hooksConfig?: PartialHookConfiguration;
  workflows: PluginWorkflow[];
}
