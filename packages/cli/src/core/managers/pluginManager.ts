import { logger } from "../utils/globalLogger.js";
import {
  Plugin,
  PluginConfig,
  PluginLoadFailure,
  PluginReloadResult,
} from "../types/index.js";
import { PluginLoader } from "../services/pluginLoader.js";
import * as path from "path";
import { existsSync, readdirSync } from "fs";
import { getBuiltinPluginsDir } from "../utils/configPaths.js";
import { isBuiltinPluginEnabled } from "../builtin/pluginPolicies.js";
import { SkillManager } from "./skillManager.js";
import { HookManager } from "./hookManager.js";
import { LspManager } from "./lspManager.js";
import { McpManager } from "./mcpManager.js";
import { SubagentManager } from "./subagentManager.js";
import { MarketplaceService } from "../services/MarketplaceService.js";
import { emitHostNotice } from "../services/hostNotice.js";
import { ConfigurationService } from "../services/configurationService.js";
import type { SlashCommandManager } from "./slashCommandManager.js";
import { Container } from "../utils/container.js";
import { DEFAULT_PLUGIN_VERSION } from "../constants/plugins.js";
import { WorkflowRegistry } from "../workflow/workflowRegistry.js";

export interface PluginManagerOptions {
  workdir: string;
  enabledPlugins?: Record<string, boolean>;
}

/** A missing enabled plugin deferred to a background install. */
interface PendingAutoInstall {
  pluginId: string;
  marketplaceName: string;
  /** The marketplace checkout could not be read locally — refresh it first. */
  needsMarketplaceRefresh: boolean;
  marketplaceService: MarketplaceService;
}

export class PluginManager {
  private plugins = new Map<string, Plugin>();
  private workdir: string;
  private enabledPlugins: Record<string, boolean>;
  /** Explicit configs from the last load, replayed by reloadAllPlugins(). */
  private lastLoadConfigs: PluginConfig[] = [];
  /** Failures collected by the current loadPlugins() run. */
  private loadFailures: PluginLoadFailure[] = [];
  /**
   * Serializes plugin (re)loads. A managed-settings sync (or an early
   * `/reload-plugins`) can ask for a reload while the startup load is still
   * running; interleaving them would leave half-unloaded capability registries.
   */
  private loadChain: Promise<unknown> = Promise.resolve();
  /** Missing enabled plugins deferred to a background install, keyed by pluginId. */
  private pendingAutoInstalls = new Map<string, PendingAutoInstall>();
  /** The single background install loop draining [pendingAutoInstalls]. */
  private autoInstallRunning: Promise<void> | null = null;
  /**
   * Set while the reload triggered by a background install runs: that reload's
   * own scan must not re-enqueue the plugins that just failed, or a failing
   * install would retry itself forever.
   */
  private suppressAutoInstallScheduling = false;
  /** Teardown guard: a background install settling after dispose must not reload. */
  private disposed = false;

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const result = this.loadChain.then(task, task);
    // Keep the chain alive after a failure so later reloads still run.
    this.loadChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  constructor(
    private container: Container,
    options: PluginManagerOptions,
  ) {
    this.workdir = options.workdir;
    this.enabledPlugins = options.enabledPlugins || {};
  }

  private get skillManager(): SkillManager | undefined {
    return this.container.get<SkillManager>("SkillManager");
  }

  private get hookManager(): HookManager | undefined {
    return this.container.get<HookManager>("HookManager");
  }

  private get lspManager(): LspManager | undefined {
    return this.container.get<LspManager>("LspManager");
  }

  private get mcpManager(): McpManager | undefined {
    return this.container.get<McpManager>("McpManager");
  }

  private get configurationService(): ConfigurationService | undefined {
    return this.container.get<ConfigurationService>("ConfigurationService");
  }

  private get subagentManager(): SubagentManager | undefined {
    return this.container.get<SubagentManager>("SubagentManager");
  }

  private get workflowRegistry(): WorkflowRegistry | undefined {
    return this.container.get<WorkflowRegistry>("WorkflowRegistry");
  }

  /**
   * Update enabled plugins configuration
   */
  updateEnabledPlugins(enabledPlugins: Record<string, boolean>): void {
    this.enabledPlugins = enabledPlugins;
  }

  /**
   * Stop background auto-installs from reloading the plugin registries or
   * notifying after the owning agent has been torn down. An in-flight git
   * child process is left to settle (or die with the process).
   */
  dispose(): void {
    this.disposed = true;
    this.pendingAutoInstalls.clear();
  }

  /**
   * Load plugins installed via marketplace
   */
  private async loadInstalledPlugins(): Promise<void> {
    try {
      // If configurationService is provided, use it to get the latest merged enabled plugins
      if (this.configurationService) {
        this.enabledPlugins = this.configurationService.getMergedEnabledPlugins(
          this.workdir,
        );
      }

      const marketplaceService = new MarketplaceService(
        this.workdir,
        this.configurationService,
      );

      const installedRegistry = await marketplaceService.getInstalledPlugins();
      const knownMarketplaces = await marketplaceService.listMarketplaces();

      // Identify missing enabled plugins. Auto-install no longer runs inline:
      // startup must not await marketplace git (clone/pull can hang for the
      // whole git timeout). Only the local manifest pre-check stays here, so a
      // stale enabled entry is still dropped without touching the network;
      // everything else is deferred to a background install.
      const missingPlugins: PendingAutoInstall[] = [];
      for (const pluginId of Object.keys(this.enabledPlugins)) {
        if (this.enabledPlugins[pluginId] !== true) continue;

        const [name, marketplaceName] = pluginId.split("@");
        if (!name || !marketplaceName) continue;
        // `@builtin` entries are loaded by loadBuiltinPlugins, not the marketplace.
        if (marketplaceName === "builtin") continue;

        const isInstalled = installedRegistry.plugins.some(
          (p) => p.name === name && p.marketplace === marketplaceName,
        );
        if (isInstalled) continue;

        const marketplace = knownMarketplaces.find(
          (m) => m.name === marketplaceName,
        );
        if (!marketplace) {
          logger?.warn(
            `Plugin ${pluginId} is enabled but marketplace ${marketplaceName} is unknown. Skipping auto-install.`,
          );
          continue;
        }

        let needsMarketplaceRefresh = false;
        try {
          const marketplacePath = marketplaceService.getMarketplacePath(
            marketplace.source,
          );
          const manifest =
            await marketplaceService.loadMarketplaceManifest(marketplacePath);
          const pluginExists = manifest.plugins.some((p) => p.name === name);
          if (!pluginExists) {
            logger?.warn(
              `Plugin ${pluginId} is enabled but no longer exists in marketplace ${marketplaceName}. Removing from enabledPlugins.`,
            );
            await this.configurationService?.removeEnabledPlugin(
              this.workdir,
              "user",
              pluginId,
            );
            continue;
          }
        } catch {
          // Manifest read failed — marketplace may not be cloned yet; the
          // background install refreshes the marketplace before installing.
          needsMarketplaceRefresh = true;
        }

        missingPlugins.push({
          pluginId,
          marketplaceName,
          needsMarketplaceRefresh,
          marketplaceService,
        });
      }

      if (!this.suppressAutoInstallScheduling && missingPlugins.length > 0) {
        this.scheduleMissingPluginInstalls(missingPlugins);
      }

      // 同一插件在本机可能有多条安装记录（各作用域/各项目各一条）；按插件去重，否则同一个 cachePath 会被加载多次。
      const loaded = new Set<string>();
      for (const p of installedRegistry.plugins) {
        const pluginId = `${p.name}@${p.marketplace}`;
        if (this.enabledPlugins[pluginId] !== true) {
          logger?.debug(`Plugin ${pluginId} is not enabled via configuration`);
          continue;
        }
        if (loaded.has(pluginId)) continue;
        loaded.add(pluginId);
        // Fire-and-forget: a missing node_modules must not hold up startup.
        // The plugin loads immediately; the install (or its recorded failure)
        // settles in the background. ensurePluginDependencies already catches
        // and logs every failure, and the trailing catch guarantees a rejected
        // promise can never surface as an unhandled rejection.
        void this.ensurePluginDependencies(
          marketplaceService,
          p.cachePath,
        ).catch((error) => {
          logger?.warn(
            `Background plugin dependency install failed for ${p.cachePath}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
        await this.loadSinglePlugin(p.cachePath);
      }
    } catch (error) {
      logger?.error("Failed to load installed plugins:", error);
    }
  }

  /**
   * Queue missing enabled plugins for a background install. Startup returns
   * immediately; the queue is drained one plugin at a time and, once any
   * plugin lands, the plugin registries are reloaded in place and a host
   * notice is sent.
   */
  private scheduleMissingPluginInstalls(entries: PendingAutoInstall[]): void {
    if (this.disposed) return;
    const queued = entries.filter(
      (entry) => !this.pendingAutoInstalls.has(entry.pluginId),
    );
    if (queued.length === 0) return;

    for (const entry of queued) {
      this.pendingAutoInstalls.set(entry.pluginId, entry);
    }

    emitHostNotice({
      kind: "pluginAutoInstalling",
      message: `正在后台安装插件：${queued.map((entry) => entry.pluginId).join("、")}…`,
    });

    this.ensureAutoInstallRunning();
  }

  private ensureAutoInstallRunning(): void {
    if (
      this.disposed ||
      this.autoInstallRunning ||
      this.pendingAutoInstalls.size === 0
    ) {
      return;
    }
    this.autoInstallRunning = this.runPendingAutoInstalls()
      .catch((error) => {
        logger?.warn(
          `Background plugin auto-install failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      })
      .finally(() => {
        this.autoInstallRunning = null;
        // An entry queued as the loop was finishing up needs a fresh run.
        this.ensureAutoInstallRunning();
      });
  }

  private async runPendingAutoInstalls(): Promise<void> {
    const installed: string[] = [];
    while (!this.disposed && this.pendingAutoInstalls.size > 0) {
      const next = this.pendingAutoInstalls.entries().next();
      if (next.done) break;
      const [pluginId, entry] = next.value;
      this.pendingAutoInstalls.delete(pluginId);
      const ok = await this.autoInstallMissingPlugin(entry);
      if (ok) installed.push(pluginId);
    }
    if (this.disposed || installed.length === 0) return;
    await this.reloadAfterBackgroundInstall(installed);
  }

  /**
   * Refresh the marketplace checkout (when it could not be read locally) and
   * install one missing enabled plugin. Runs off the startup path; failures
   * are logged and never propagate.
   */
  private async autoInstallMissingPlugin(
    entry: PendingAutoInstall,
  ): Promise<boolean> {
    const { pluginId, marketplaceName, marketplaceService } = entry;
    const [pluginName] = pluginId.split("@");
    try {
      // Another session/process may have installed it while this task waited
      // on the queue or the marketplace lock.
      const registry = await marketplaceService.getInstalledPlugins();
      if (
        pluginName &&
        registry.plugins.some(
          (p) => p.name === pluginName && p.marketplace === marketplaceName,
        )
      ) {
        logger?.info(
          `Missing plugin ${pluginId} is already installed; picking it up.`,
        );
        return true;
      }

      if (entry.needsMarketplaceRefresh) {
        try {
          await marketplaceService.updateMarketplace(marketplaceName);
        } catch (updateError) {
          logger?.warn(
            `Failed to clone/update marketplace ${marketplaceName}: ${
              updateError instanceof Error
                ? updateError.message
                : String(updateError)
            }`,
          );
        }
      }

      // The agent may have been disposed while the marketplace refresh ran.
      if (this.disposed) return false;

      logger?.info(`Auto-installing missing plugin: ${pluginId}`);
      await marketplaceService.installPlugin(pluginId);
      return true;
    } catch (installError) {
      if (this.disposed) return false;
      if (
        installError instanceof Error &&
        installError.message.includes("not found in marketplace")
      ) {
        logger?.warn(
          `Plugin ${pluginId} no longer found in marketplace. Removing from enabledPlugins.`,
        );
        try {
          await this.configurationService?.removeEnabledPlugin(
            this.workdir,
            "user",
            pluginId,
          );
        } catch (removeError) {
          logger?.warn(
            `Failed to remove stale enabled plugin ${pluginId}: ${
              removeError instanceof Error
                ? removeError.message
                : String(removeError)
            }`,
          );
        }
      } else {
        logger?.error(
          `Failed to auto-install plugin ${pluginId}:`,
          installError,
        );
      }
      return false;
    }
  }

  /**
   * In-place reload after a background install landed, reusing the same
   * reloadAllPlugins path as /reload-plugins, then tell the UI/host.
   */
  private async reloadAfterBackgroundInstall(
    installed: string[],
  ): Promise<void> {
    if (this.disposed) return;
    let reloaded = false;
    try {
      this.suppressAutoInstallScheduling = true;
      await this.reloadAllPlugins();
      if (this.disposed) return;
      // Plugin skills arrive after SlashCommandManager.initialize(), so their
      // slash commands have to be re-derived (same as Agent.reloadPlugins()).
      const slashCommandManager =
        this.container.get<SlashCommandManager>("SlashCommandManager");
      if (slashCommandManager) {
        slashCommandManager.registerSkillCommands(
          this.skillManager?.getAvailableSkills() ?? [],
        );
      }
      reloaded = true;
    } catch (error) {
      logger?.warn(
        `Failed to reload plugins after background auto-install: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      this.suppressAutoInstallScheduling = false;
    }

    const installedNames = installed.map((id) => id.split("@")[0] ?? id);
    const notLoaded = reloaded
      ? installedNames.filter((name) => !this.plugins.has(name))
      : installedNames;
    if (notLoaded.length > 0) {
      logger?.warn(
        `Plugin(s) installed in the background did not load: ${installed.join("、")}`,
      );
    }
    emitHostNotice({
      kind: "pluginAutoInstalled",
      message:
        notLoaded.length === 0
          ? `已在后台安装并加载插件：${installed.join("、")}。`
          : `已在后台安装插件：${installed.join("、")}，但未加载成功。运行 /reload-plugins 重试。`,
    });
  }

  /**
   * Background dependency check for an already-cached, enabled plugin started
   * at session startup without being awaited. Failures are warnings only: the
   * plugin still loads, with hooks/MCP parts possibly unavailable and a
   * recorded dependencyStatus.
   */
  private async ensurePluginDependencies(
    marketplaceService: MarketplaceService,
    cachePath: string,
  ): Promise<void> {
    if (typeof marketplaceService.ensurePluginDependencies !== "function") {
      return;
    }
    try {
      const status = await marketplaceService.ensurePluginDependencies(
        cachePath,
      );
      if (status && status.status !== "installed") {
        logger?.warn(
          `Plugin dependencies not installed for ${cachePath}: ${status.reason ?? status.status}`,
        );
      }
    } catch (error) {
      logger?.warn(
        `Failed to ensure plugin dependencies for ${cachePath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Load a single plugin from an absolute path
   */
  private async loadSinglePlugin(absolutePath: string): Promise<void> {
    try {
      const manifest = await PluginLoader.loadManifest(absolutePath);

      if (this.plugins.has(manifest.name)) {
        // If already loaded (e.g. via explicit config), skip
        logger?.warn(`Plugin with name '${manifest.name}' is already loaded`);
        return;
      }

      const plugin: Plugin = {
        ...manifest,
        // A manifest without `version` is legal; the default
        // matches what the install path files under `installed_plugins.json`.
        version: manifest.version || DEFAULT_PLUGIN_VERSION,
        path: absolutePath,
        skills: await PluginLoader.loadSkills(absolutePath),
        agents: await PluginLoader.loadAgents(absolutePath),
        lspConfig: await PluginLoader.loadLspConfig(absolutePath),
        mcpConfig: await PluginLoader.loadMcpConfig(
          absolutePath,
          manifest.mcpServers,
        ),
        hooksConfig: await PluginLoader.loadHooksConfig(absolutePath),
        workflows: (await PluginLoader.loadWorkflows(absolutePath)) ?? [],
      };

      // Register components with managers
      if (this.skillManager && plugin.skills.length > 0) {
        this.skillManager.registerPluginSkills(plugin.name, plugin.skills);
      }

      if (this.lspManager && plugin.lspConfig) {
        for (const [language, config] of Object.entries(plugin.lspConfig)) {
          const configWithPluginRoot = { ...config, pluginRoot: plugin.path };
          this.lspManager.registerServer(language, configWithPluginRoot);
        }
      }

      if (this.mcpManager && plugin.mcpConfig) {
        for (const [name, config] of Object.entries(
          plugin.mcpConfig.mcpServers,
        )) {
          // One unusable server declaration must not take the rest of the plugin
          // down with it.
          try {
            const configWithPluginRoot = { ...config, pluginRoot: plugin.path };
            this.mcpManager.addServer(name, configWithPluginRoot);
          } catch (error) {
            logger?.warn(
              `Failed to register MCP server '${name}' from plugin ${plugin.name}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
          }
        }
      }

      if (this.hookManager && plugin.hooksConfig) {
        this.hookManager.registerPluginHooks(plugin.path, plugin.hooksConfig);
      }

      if (this.subagentManager && plugin.agents.length > 0) {
        this.subagentManager.registerPluginAgents(plugin.name, plugin.agents);
      }

      if (this.workflowRegistry && plugin.workflows.length > 0) {
        this.workflowRegistry.registerPluginWorkflows(
          plugin.name,
          plugin.workflows,
        );
      }

      this.plugins.set(manifest.name, plugin);
      logger?.debug(`Loaded plugin: ${manifest.name} v${plugin.version}`);
    } catch (error) {
      this.loadFailures.push({
        path: absolutePath,
        error: error instanceof Error ? error.message : String(error),
      });
      logger?.error(`Failed to load plugin from ${absolutePath}`, error);
    }
  }

  /**
   * Load plugins from configuration
   * @param configs Array of plugin configurations
   * @returns the plugins that failed to load
   */
  async loadPlugins(configs: PluginConfig[]): Promise<PluginLoadFailure[]> {
    return this.serialize(() => this.doLoadPlugins(configs));
  }

  /**
   * The actual load. Reached through [loadPlugins] (which serializes concurrent
   * requests) and directly from [reloadAllPlugins], which already holds the slot.
   */
  private async doLoadPlugins(
    configs: PluginConfig[],
  ): Promise<PluginLoadFailure[]> {
    this.lastLoadConfigs = configs;
    this.loadFailures = [];

    // Load plugins from configuration (e.g. --plugin-dir) first to give them higher priority
    for (const config of configs) {
      if (config.type !== "local") {
        logger?.warn(`Unsupported plugin type: ${config.type}`);
        continue;
      }

      const absolutePath = path.isAbsolute(config.path)
        ? config.path
        : path.resolve(this.workdir, config.path);

      await this.loadSinglePlugin(absolutePath);
    }

    // Load installed plugins from marketplace
    await this.loadInstalledPlugins();

    // Load built-in plugins bundled with the SDK (lowest priority)
    await this.loadBuiltinPlugins();

    return [...this.loadFailures];
  }

  /**
   * Unload a single plugin: drop everything it contributed from the six
   * capability registries, then forget it. Other plugins and the running
   * session are untouched.
   * @returns true if the plugin was loaded
   */
  async unloadPlugin(name: string): Promise<boolean> {
    const plugin = this.plugins.get(name);
    if (!plugin) {
      return false;
    }

    // Managers key their entries off the plugin name (skills/agents/workflows)
    // or the plugin root path (hooks/LSP/MCP), so each needs its own removal.
    this.skillManager?.unregisterPluginSkills(plugin.name);
    this.subagentManager?.unregisterPluginAgents(plugin.name);
    this.workflowRegistry?.unregisterPluginWorkflows(plugin.name);
    this.hookManager?.unregisterPluginHooks(plugin.path);
    await this.lspManager?.unregisterServersForPlugin(plugin.path);
    this.mcpManager?.removeServersForPlugin(plugin.path);

    this.plugins.delete(name);
    logger?.debug(`Unloaded plugin: ${name}`);
    return true;
  }

  /**
   * Re-read every plugin in place — the `/reload-plugins` command.
   *
   * Unloads everything currently loaded, re-reads `enabledPlugins` from the
   * configuration chain (so a settings edit is honored), then replays the
   * original load order (explicit configs → installed → builtin). The session,
   * transcript and sessionId are untouched; only the capability registries are
   * swapped, which is what makes this an in-place reload instead of a rebuild.
   *
   * Unload must happen before any caller-side mutation of the plugin cache dir:
   * hooks, MCP, LSP, skills and agents all bake absolute plugin paths at
   * registration time, so an entry left pointing at a deleted directory is
   * worse than a merely stale one.
   */
  async reloadAllPlugins(): Promise<PluginReloadResult> {
    return this.serialize(async () => {
      if (this.disposed) {
        return { plugins: Array.from(this.plugins.keys()), failures: [] };
      }
      for (const name of Array.from(this.plugins.keys())) {
        await this.unloadPlugin(name);
        if (this.disposed) {
          return { plugins: Array.from(this.plugins.keys()), failures: [] };
        }
      }

      if (this.disposed) {
        return { plugins: Array.from(this.plugins.keys()), failures: [] };
      }
      this.enabledPlugins = this.refreshEnabledPlugins();
      const failures = await this.doLoadPlugins(this.lastLoadConfigs);

      return {
        plugins: Array.from(this.plugins.keys()),
        failures,
      };
    });
  }

  /**
   * Re-read enabled plugins from the merged configuration chain, falling back
   * to the last known value when the service is unavailable.
   */
  private refreshEnabledPlugins(): Record<string, boolean> {
    const merged = this.configurationService?.getMergedEnabledPlugins(
      this.workdir,
    );
    return merged ?? this.enabledPlugins;
  }

  /**
   * Load built-in plugins bundled with the SDK (e.g. diff).
   * Opt-in via `enabledPlugins`, keyed `<name>@builtin`; a plugin with no entry
   * falls back to its own `defaultEnabled` policy (off unless it declares one —
   * see `builtin/pluginPolicies.ts`). Lowest priority: explicit config and
   * marketplace plugins win on name conflicts (loadSinglePlugin skips
   * duplicates).
   */
  private async loadBuiltinPlugins(): Promise<void> {
    try {
      const builtinDir = getBuiltinPluginsDir();
      if (!existsSync(builtinDir)) return;

      // The builtin plugin directory name is the plugin name by convention.
      for (const entry of readdirSync(builtinDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (!isBuiltinPluginEnabled(entry.name, this.enabledPlugins)) continue;
        await this.loadSinglePlugin(path.join(builtinDir, entry.name));
      }
    } catch (error) {
      logger?.error("Failed to load built-in plugins:", error);
    }
  }

  /**
   * Get all loaded plugins
   */
  getPlugins(): Plugin[] {
    return Array.from(this.plugins.values());
  }

  /**
   * Get a plugin by name
   */
  getPlugin(name: string): Plugin | undefined {
    return this.plugins.get(name);
  }
}
