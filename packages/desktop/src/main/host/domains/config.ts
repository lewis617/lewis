/**
 * DesktopHost domain module: config.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import type { DesktopHost } from "../../desktopHost";
import { dialog, nativeTheme } from "electron";
import { PLUGIN_RELOADED_MESSAGE } from "@lewis617/lewis/host";
import type { Scope, UserPreferenceSettings, UserPreferenceSettingsView, PluginReloadResult } from "@lewis617/lewis/host";
import { DesktopConfigData, ThemeSource } from "../../configStore";
import { PluginMutationMethod, MarketplaceMutationMethod, PluginListRow, describePreferencePatch } from "../shared";

export class ConfigDomain {
/**
   * 设置页「全局设置」/「记忆」保存（spec「用户偏好的保存路径与重建时机」）：
   * 用户偏好（语言 / 上下文长度 / 自动记忆开关与频率）写入**会话所在进程**的用户级
   * `~/.lewis/settings.json`，由 SDK 实时重载在各会话下一轮开始时生效——不经
   * stdio `updateConfig` 当 `AgentOptions` 覆盖层下发（覆盖层优先级高于
   * settings.json，会永久遮蔽实时值），因此**不重建任何会话**：回执与界面刷新
   * 在落盘后立即给出，流式输出、排队消息、待确认权限都不受影响。无差异保存同样
   * 只落盘回执。用户偏好**不写入** `lewis-desktop.json`；反过来设置页也不会送来
   * 本地存储的键（模型选择经 `setModel` RPC 管理）。
   *
   * 载荷是**部分更新**：设置页只带用户真正改动过的字段（未设置 / 没改的键不
   * 出现），未提供的键一律保持文件中现值（见 `updateUserPreferences`）。
   */
  async handleUpdateConfiguration(
    this: DesktopHost,
    configData: DesktopConfigData,
  ): Promise<void> {
    try {
      const userPrefs = await this.updateUserPreferences(
        this.currentHost,
        configData,
      );
      // 成功**不弹任何提示**（spec「设置页反馈语义」）：控件翻到新状态本身就是
      // 回执，而即时提交下一次交互可能只隔几百毫秒——每次改动弹一条「保存成功」
      // 会把唯一有信息量的失败提示淹掉。configurationResponse 仍回发以刷新设置页
      // 展示值（对比生效视图，纠正被组织配置覆盖的键）。
      this.postMessage({ command: "configurationUpdated" });
      this.postMessage({
        command: "configurationResponse",
        configurationData: {
          ...this.cachedConfigurationData(),
          ...userPrefs,
        },
      });
      this.postMessage({ command: "focusInput" });
      this.postMessage({ command: "scrollToBottom" });
    } catch (error) {
      console.error("[DesktopHost] Failed to save configuration:", error);
      const message = error instanceof Error ? error.message : String(error);
      // 失败提示要**具名**（spec「设置页反馈语义」）：即时提交没有保存动作可
      // 回溯，光说「保存失败」用户不知道是哪个控件没生效。键名取共享标签表
      // （一次写入只含一个键）。**不给「打开设置文件」之类的按钮**：失败原因是
      // 权限/磁盘/远端连接，打开那份文件帮不上忙，真正的补救是界面已经回滚到
      // 生效值（2026-11-04 拍板）。
      this.showToast({
        message: `设置未写入「${describePreferencePatch(
          configData as Record<string, unknown>,
        )}」：${message}`,
        type: "error",
      });
      // configurationError 仅用于复位 webview 的提交中状态（控件重新可用）。
      this.postMessage({
        command: "configurationError",
        error: `Failed to save configuration: ${error}`,
      });
    }
  }

/** 桌面本地配置 + 最近一次读到的用户偏好（同步，供 getStatus 回包）。 */
  cachedConfigurationData(this: DesktopHost): DesktopConfigData {
    // 配置回包只承载**用户偏好**（落 ~/.lewis/settings.json）。本地存储里的
    // model / fastModel 不进回包：模型经 `setModel` RPC 管理。
    return { ...(this.userPreferencesByHost.get(this.currentHost) ?? {}) };
  }

/** 读会话所在进程的用户级偏好（写入缓存；RPC 失败保留上次成功值）。 */
  async readUserPreferences(
    this: DesktopHost,
    host: string,
  ): Promise<UserPreferenceSettingsView> {
    try {
      const settings = (await this.utilityClientFor(host).request(
        "getUserSettings",
      )) as UserPreferenceSettingsView;
      this.userPreferencesByHost.set(host, settings);
      return settings;
    } catch (error) {
      console.warn(`[DesktopHost] 读取用户偏好失败(${host}):`, error);
      return this.userPreferencesByHost.get(host) ?? {};
    }
  }

/**
   * 把设置页载荷里的用户偏好写进会话所在进程的用户级 settings.json。
   *
   * 载荷是**部分更新**语义（spec agent-config 边界说明「省略键 = 不改该键」）：
   * 只把设置页真正提供的键放进 RPC patch，未提供的键保持文件中现值——设置页
   * 用「不提供该键」表达「未设置 / 没改」，宿主不得给它补默认值（补默认值会
   * 把「省略」翻译成一次写入，例如把系统环境里的 LEWIS_CONTEXT_WINDOW 钉成
   * 200000）。CLI 侧 `updateUserPreferenceSettings` 同样按已提供的键读-改-写。
   *
   * 回包是**生效视图**（值 + 来源层）：保存后设置页仍要看到被组织配置覆盖的键
   * 的生效值，不能回退成用户文件里的值。
   */
  async updateUserPreferences(
    this: DesktopHost,
    host: string,
    configData: DesktopConfigData,
  ): Promise<UserPreferenceSettingsView> {
    const patch: UserPreferenceSettings = {};
    if (configData.language !== undefined) patch.language = configData.language;
    if (typeof configData.contextLength === "number") {
      patch.contextLength = configData.contextLength;
    }
    if (configData.autoMemoryEnabled !== undefined) {
      patch.autoMemoryEnabled = configData.autoMemoryEnabled;
    }
    if (typeof configData.autoMemoryFrequency === "number") {
      patch.autoMemoryFrequency = configData.autoMemoryFrequency;
    }
    if (configData.prefersReducedMotion !== undefined) {
      patch.prefersReducedMotion = configData.prefersReducedMotion;
    }
    // 核心工具收进 REPL（Code Mode）（顶层 `enableReplCoreTools`，缺省为关）。总开关
    // `enableRepl` 不在本载荷里，设置页也没有它的入口。
    if (configData.enableReplCoreTools !== undefined) {
      patch.enableReplCoreTools = configData.enableReplCoreTools;
    }
    // 视图档位（顶层 `viewMode`，缺省是聚焦视图，只有显式 `verbose` 才是完整转录；
    // spec ui/focus-view.md 场景 1）：
    // 设置页「视图档位」下拉写的就是这一键，可写的只有这两档（`default`
    // 已退役，读到它按未设置处理，不往盘上写）。
    if (configData.viewMode === "focus" || configData.viewMode === "verbose") {
      patch.viewMode = configData.viewMode;
    }
    const settings = (await this.utilityClientFor(host).request(
      "updateUserSettings",
      patch,
    )) as UserPreferenceSettingsView;
    this.userPreferencesByHost.set(host, settings);
    return settings;
  }

/**
   * Set the app appearance preference (跟随系统/浅色/深色) from the settings
   * page: persist it, drive Electron's nativeTheme (whose `shouldUseDarkColors`
   * then resolves the effective theme), and broadcast both the applied
   * effective theme (data-theme swap, FR-018) and the preference itself so
   * every instance's settings selection stays in sync. `nativeTheme.themeSource`
   * emits `updated` when it actually changes, but we broadcast unconditionally
   * so re-picking the current value still converges state.
   */
  handleSetThemeSource(this: DesktopHost, raw: string): void {
    const source: ThemeSource =
      raw === "light" || raw === "dark" ? raw : "system";
    this.configStore.setThemeSource(source);
    nativeTheme.themeSource = source;
    this.postMessage({
      command: "desktopThemeChange",
      effective: this.getCurrentEffectiveTheme(),
    });
    this.postMessage({ command: "desktopThemeSource", source });
  }

/**
   * Server-side destroy + recreate with restored session, applied to every live
   * agent (FR-031). Plugin changes use `/reload-plugins`; this is retained for
   * full session re-initialization. Runs are serialized on `configRecreateTail`:
   * the CLI
   * bridge deletes a session entry while its updateConfig recreates it, so two
   * overlapping applies on the same session would make the second fail with
   * "Session not found" and leave the session permanently gone. A session that
   * is already absent on the CLI (stale pool entry) is skipped and logged
   * instead of aborting the whole apply — the operation that triggered the
   * apply has already succeeded.
   */
  updateAgentConfig(this: DesktopHost): Promise<void> {
    // Defer starting the run inside the chain: an async body executes
    // synchronously up to its first await, so invoking recreateAgentsForConfig
    // eagerly here would let overlapping calls interleave despite the chain.
    const chained = this.configRecreateTail.then(() =>
      this.recreateAgentsForConfig(),
    );
    this.configRecreateTail = chained.catch(() => {});
    return chained;
  }

async recreateAgentsForConfig(this: DesktopHost): Promise<void> {
    // 桌面不再下发任何会话级配置：应用级设置（模型经底栏模型选择器 / 用户偏好经
    // 用户级 settings.json + 实时重载）各有独立通路（spec「分层职责」）。这里只做
    // 重建，让 agent 重新走一遍初始化。
    //
    // configRecreateInFlight 覆盖整个窗口：重建期间 bridge 会先摘掉会话的注册表
    // 项，读到 "Session not found" 是这场重建的一部分，不是「会话已被删除」，
    // 读消息的失败路径据此不清理侧边栏条目。
    this.configRecreateInFlight += 1;
    try {
      for (const [oldSid, agent] of [...this.agents]) {
        const wasStreaming = agent.isStreaming;
        try {
          await agent.updateConfig({});
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          if (
            message.startsWith("Session not found") ||
            message.includes("not found on disk")
          ) {
            // The CLI no longer hosts this session (a stale pool entry, or a
            // session destroyed by an earlier failed recreate). Keep applying to
            // the remaining healthy sessions — the pane restores a dead session
            // from disk when it is re-selected. Do NOT surface this as a failed
            // config apply: the triggering operation itself already succeeded.
            console.error(
              `[DesktopHost] 会话 ${oldSid} 不在 CLI 上，跳过重建:`,
              error,
            );
            continue;
          }
          // Genuine config errors (bad baseURL/model …) still abort the apply so
          // the caller can report them.
          throw error;
        }
        if (agent.sessionId && agent.sessionId !== oldSid) {
          this.rekeyAgent(agent, agent.sessionId);
        }
        if (wasStreaming) {
          agent.isStreaming = false;
          const paneId = this.paneIdForAgent(agent);
          if (paneId) {
            this.postMessage({ command: "endStreaming", paneId });
          }
        }
      }
      await this.clearQueue();
    } finally {
      this.configRecreateInFlight -= 1;
    }
  }

/**
   * 插件变更（装卸 / 启用禁用 / 更新 / 换作用域 / 内置开关）落盘后：**不重建任何
   * 会话、不弹重建确认框**，只发一次「待应用」信号（docs/specs/ecosystem/plugin.md
   * 「插件变更的就地重载」；重建路径已整体废弃）。
   *
   * 信号的呈现是 webview 里的**强引导**确认框，不是一句 toast：顶部轻提示会被忽略，
   * 插件装完没人运行 `/reload-plugins`，插件就一直不生效（2026-09-23 需求）。用户在
   * 框里点「立即重新加载」回发既有的 `reloadPlugins` 命令，走的就是 `/reload-plugins`
   * 那条就地重载路径；点「稍后」则什么都不做（与改动前一样可以随时手动敲命令）。
   */
  notifyPluginChange(this: DesktopHost): void {
    this.postMessage({ command: "pluginChangePending" });
  }

/**
   * `/reload-plugins`：让 CLI 侧把磁盘上的插件状态就地换装进其进程内的全部 live
   * 会话（不重建会话、不打断正在生成的回合），完成后给一次性提示；有插件加载失败
   * 时如实回显失败清单——不回滚已成功的那部分（spec 场景 11）。
   */
  async handleReloadPlugins(this: DesktopHost): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "reloadPlugins",
      )) as PluginReloadResult;
      if (result.failures.length > 0) {
        this.showToast({
          message: `${PLUGIN_RELOADED_MESSAGE}部分插件加载失败：${result.failures
            .map((failure) => `${failure.path}: ${failure.error}`)
            .join("；")}`,
          type: "error",
        });
        return;
      }
      this.showToast({ message: PLUGIN_RELOADED_MESSAGE, type: "info" });
    } catch (error) {
      this.showToast({ message: `插件重载失败: ${error}`, type: "error" });
    }
  }

/**
   * AGENTS.md settings UI: fetch user (~/.lewis/AGENTS.md), project
   * (<workdir>/AGENTS.md) or local / personal (<workdir>/AGENTS.local.md)
   * memory file content.
   *
   * The project and local scopes are resolved against the target pane's session
   * *project* root (projectRootForPane — stable initialize-time cwd), mirroring
   * the other project-scoped settings RPCs (getProjectSettings/getHooksConfig/
   * getMcpConfig) — the webview cannot supply a trustworthy workdir because the
   * desktop settings full-page lives on the root instance, which owns no
   * session of its own and must follow the focused pane. Trusting a
   * webview-sent path made the editor read/write whichever directory happened
   * to sit at the head of the window's recents instead of the current
   * project's file.
   *
   * The pane's session id rides along on the RPC envelope (sessionIdForPane) so
   * the CLI answers/saves through that session's live agent — the read sees the
   * current memory, the save invalidates its cache (spec 场景 3).
   */
  async handleGetAgentsContent(
    this: DesktopHost,
    paneId: string,
    scope: "user" | "project" | "local",
  ): Promise<void> {
    try {
      // 只有用户级不带 workdir；项目级与个人级（AGENTS.local.md）都落在当前
      // 项目的根上，同一个 projectRootForPane。
      const workdir =
        scope === "user" ? undefined : this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request(
        "getAgentsContent",
        { scope, workdir },
        this.sessionIdForPane(paneId),
      )) as {
        content: string;
        path?: string;
        exists?: boolean;
        readable?: boolean;
        hash?: string | null;
        error?: string;
      };
      this.postMessage({
        command: "agentsContentResponse",
        scope,
        content: result.content,
        // 读状态原样透传（spec 场景 8/10）：编辑器靠 hash 做并发校验、靠
        // exists/readable 区分「文件不存在」「读失败」与「文件是空的」。宿主不
        // 重算 hash、也不改判定，CLI 给了什么就放什么。
        path: result.path,
        exists: result.exists,
        readable: result.readable,
        hash: result.hash,
        ...(result.error !== undefined ? { error: result.error } : {}),
      });
    } catch (error) {
      console.error("[DesktopHost] 获取 AGENTS.md 内容失败:", error);
      this.postMessage({
        command: "agentsContentResponse",
        scope,
        content: "",
        // RPC 本身失败 = 读不到。回包形状与 CLI 自己「读不到」（EACCES 等）时
        // 一致：exists 只是占位，真正让编辑器只读并**禁止保存**的是
        // `readable: false`（spec 场景 10）——不能只回一个空串，那会被当成空文件。
        exists: true,
        readable: false,
        hash: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

/**
   * AGENTS.md settings UI: persist content via the stdio setAgentsContent RPC.
   * The workdir for the project scope (<workdir>/AGENTS.md) and the local /
   * personal scope (<workdir>/AGENTS.local.md) is resolved from the target
   * pane's session project root, same as handleGetAgentsContent (see above).
   * The pane's session id rides along on the envelope (sessionIdForPane) so the
   * CLI writes through the live agent and clears its memory cache — without it
   * the running session keeps injecting the old content (spec 场景 3).
   *
   * Concurrency: the `expectedHash` the webview read with is forwarded verbatim
   * (absence = no check) and the CLI's `conflict` verdict comes back untouched —
   * the host never re-hashes a file nor decides who wins.
   */
  async handleSetAgentsContent(
    this: DesktopHost,
    paneId: string,
    scope: "user" | "project" | "local",
    content: string,
    expectedHash?: string | null,
  ): Promise<void> {
    try {
      const workdir =
        scope === "user" ? undefined : this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request(
        "setAgentsContent",
        {
          scope,
          content,
          workdir,
          // 并发保护的期望值原样带给 CLI（spec 场景 12/13）。三态必须区分开：
          // 字符串 = 编辑时读到的内容 hash；`null` = 编辑时文件还不存在（磁盘上
          // 后来**出现**了文件也算冲突）；属性省略 = 不校验（老 webview）。
          ...(expectedHash !== undefined ? { expectedHash } : {}),
        },
        this.sessionIdForPane(paneId),
      )) as { ok?: boolean; conflict?: boolean; error?: string } | undefined;
      const ok = result?.ok !== false;
      // 冲突与失败都是 CLI 的判定（宿主只转述）：成功才提示保存成功，否则把 CLI
      // 给的原因原样带出来 —— 冲突时编辑器的正文还在，用户重载即可再编辑。
      if (ok) {
        this.showToast({ message: "保存成功", type: "success" });
      } else {
        const reason =
          result?.error ?? (result?.conflict ? "文件已被外部改动" : "未知错误");
        this.showToast({ message: `保存失败：${reason}`, type: "error" });
      }
      // AGENTS.md 保存结果经全局 toast 提示（spec「设置页反馈语义」）；
      // agentsContentSaved 仍回发以复位 webview 的保存中状态。
      this.postMessage({
        command: "agentsContentSaved",
        scope,
        ok,
        conflict: result?.conflict,
        error: result?.error,
      });
    } catch (error) {
      console.error("[DesktopHost] 保存 AGENTS.md 失败:", error);
      const message = error instanceof Error ? error.message : String(error);
      this.showToast({ message: `保存失败：${message}`, type: "error" });
      this.postMessage({
        command: "agentsContentSaved",
        scope,
        ok: false,
        error: String(error),
      });
    }
  }

/**
   * `refreshed` 标记：本次回包是「打开界面触发的后台清单刷新」结束后的补发，
   * webview 据此收起界面内的「检查更新中」提示（spec 插件市场场景 12/13）。
   * 返回插件行供变更后的提示文案反查显示名/版本；拉取失败时已提示，返回 null。
   *
   * 取列表这一刻的当前工程即锚点（spec 插件市场 A-018）：桌面端当前工程跟着
   * 聚焦分屏 / 选中对话走，而插件视图只在挂载时拉一次列表，所以「打开视图时的
   * 当前工程」= 用户看到的那份作用域呈现。锚点钉在这里，随后的写操作沿用同一
   * 个值，不读会被切走的 this.workdir（切换对话会先关闭整页，见场景 2）。
   */
  async handleListPlugins(
    this: DesktopHost,
    refreshed = false,
  ): Promise<PluginListRow[] | null> {
    this.pluginAnchorWorkdir = this.workdir;
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "listPlugins",
        {
          workdir: this.pluginAnchorWorkdir,
        },
      )) as { plugins: PluginListRow[] };
      this.postMessage({
        command: "listPluginsResponse",
        plugins: result.plugins,
        ...(refreshed ? { refreshed: true } : {}),
        // 锚点原样回带（场景 12/13/22）：弹窗的 project / local 两档据此标明
        // 写进哪个工程，缺省时 webview 把这两档置灰（锚点为空时 project /
        // local 记录无从判断，写下去也只会落到 CLI 子进程的随机 cwd）
        anchorWorkdir: this.pluginAnchorWorkdir,
      });
      return result.plugins;
    } catch (error) {
      this.showToast({ message: `获取插件列表失败: ${error}`, type: "error" });
      return null;
    }
  }

/**
   * 插件变更成功后的结果提示（spec 插件「插件市场操作提示」）：文案与原型/
   * 需求文档逐字一致，中性色顶部轻提示。显示名与升级后版本从刷新后的插件列表
   * 里按 `pluginId`（`<name>@<marketplace>`）反查，查不到时退回 id 的名称段。
   * 安装/卸载/更新/更换作用域之外的动作（启用/禁用）在文档口径外，不提示。
   */
  showPluginMutationToast(
    this: DesktopHost,
    method: PluginMutationMethod,
    params: Record<string, unknown>,
    plugins: PluginListRow[] | null,
  ): void {
    const pluginId = String(params.pluginId ?? "");
    const hit = (plugins ?? []).find((p) => p.id === pluginId);
    const name = hit?.name ?? pluginId.split("@")[0];
    const scope = params.scope ? String(params.scope) : "user";
    switch (method) {
      case "installPlugin":
        this.showToast({
          message: `已安装「${name}」（作用域：${scope}）`,
          type: "success",
        });
        break;
      case "uninstallPlugin":
        this.showToast({ message: `已卸载「${name}」`, type: "success" });
        break;
      case "updatePlugin": {
        const version = hit?.version ?? hit?.latestVersion;
        this.showToast({
          message: version
            ? `已更新「${name}」至 v${version}`
            : `已更新「${name}」`,
          type: "success",
        });
        break;
      }
      default:
        break;
    }
  }

async handlePluginMutation(
    this: DesktopHost,
    method: PluginMutationMethod,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.utilityClientFor(this.currentHost).request(method, {
        ...params,
        // 用列表那一次的锚点，不用「此刻的当前工程」（spec A-018）——用户可能刚
        // 点了保存就切走对话，那时 this.workdir 已经是另一条对话的工程了。
        workdir: this.pluginAnchorWorkdir ?? this.workdir,
      });
      const plugins = await this.handleListPlugins();
      this.showPluginMutationToast(method, params, plugins);
      // 插件装卸不再重建会话：只提示一次，由用户敲 /reload-plugins 就地生效
      // （docs/specs/ecosystem/plugin.md「插件变更的就地重载」）。
      this.notifyPluginChange();
    } catch (error) {
      this.showToast({ message: `插件操作失败: ${error}`, type: "error" });
    }
  }

async handleGetProjectSettings(this: DesktopHost, paneId: string): Promise<void> {
    try {
      const workdir = this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request("getProjectSettings", { workdir })) as {
        enabledPlugins: Record<string, boolean>;
      };
      this.postMessage({
        command: "projectSettings",
        paneId,
        enabledPlugins: result.enabledPlugins,
        // 归属键：请求所用 workdir 恒回带（webview 据此过期即弃 + 键控缓存）
        workdir,
      });
    } catch (error) {
      this.showToast({ message: `获取项目设置失败: ${error}`, type: "error" });
    }
  }

async handleGetHooksConfig(
    this: DesktopHost,
    paneId: string,
    scope?: string,
  ): Promise<void> {
    try {
      const workdir = this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request("getHooksConfig", {
        scope,
        workdir,
        sessionId: this.agentForPane(paneId)?.sessionId,
      })) as { hooks?: Record<string, unknown> };
      this.postMessage({
        command: "hooksConfigResponse",
        paneId,
        scope: scope ?? "user",
        hooks: result.hooks,
      });
    } catch (error) {
      this.showToast({ message: `获取钩子配置失败: ${error}`, type: "error" });
    }
  }

async handleGetMcpConfig(
    this: DesktopHost,
    paneId: string,
    scope?: string,
  ): Promise<void> {
    try {
      const workdir = this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request("getMcpConfig", {
        scope,
        workdir,
        sessionId: this.agentForPane(paneId)?.sessionId,
      })) as { mcpServers: Record<string, unknown> };
      this.postMessage({
        command: "mcpConfigResponse",
        paneId,
        scope: scope ?? "user",
        mcpServers: result.mcpServers,
      });
    } catch (error) {
      this.showToast({ message: `获取 MCP 配置失败: ${error}`, type: "error" });
    }
  }

async handleSetBuiltinPluginEnabled(
    this: DesktopHost,
    paneId: string,
    pluginId: string,
    enabled: boolean,
    scope?: Scope,
  ): Promise<void> {
    try {
      const workdir = this.projectRootForPane(paneId);
      const result = (await this.utilityClientFor(
        this.hostForPane(paneId),
      ).request("setBuiltinPluginEnabled", {
        pluginId,
        enabled,
        scope,
        workdir,
      })) as { enabledPlugins: Record<string, boolean> };
      this.postMessage({
        command: "projectSettings",
        paneId,
        enabledPlugins: result.enabledPlugins,
        // 归属键：请求所用 workdir 恒回带（同 handleGetProjectSettings）
        workdir,
      });
      // 内置插件开关（项目设置 SDD）同样不再重建：只提示一次，由 /reload-plugins
      // 就地生效（spec builtin-sdd-plugin /「插件变更的就地重载」）。
      this.notifyPluginChange();
    } catch (error) {
      this.showToast({ message: `修改项目设置失败: ${error}`, type: "error" });
    }
  }

/**
   * 设置页插件市场「新建市场 → 本地路径」：打开系统目录选择器，把选中路径
   * 回给 webview（webview 再发 addMarketplace 走统一的新增/报错路径）。用户
   * 取消时只回 requestId，path 缺省。系统对话框只能选本地目录（与
   * handleSelectWorkdir 同语义，但不激活工作目录、不切主机）。
   */
  async handleSelectPluginMarketFolder(
    this: DesktopHost,
    requestId: string,
  ): Promise<void> {
    if (!this.mainWindow || !requestId) return;
    const result = await dialog.showOpenDialog(this.mainWindow, {
      title: "选择插件市场目录",
      properties: ["openDirectory"],
    });
    this.postMessage({
      command: "pluginMarketFolderSelected",
      requestId,
      ...(result.canceled || result.filePaths.length === 0
        ? {}
        : { path: result.filePaths[0] }),
    });
  }

async handleListMarketplaces(this: DesktopHost, refreshed = false): Promise<void> {
    try {
      const marketplaces = await this.utilityClientFor(
        this.currentHost,
      ).request("listMarketplaces", { workdir: this.workdir });
      this.postMessage({
        command: "listMarketplacesResponse",
        marketplaces,
        ...(refreshed ? { refreshed: true } : {}),
      });
    } catch (error) {
      this.showToast({ message: `获取市场列表失败: ${error}`, type: "error" });
    }
  }

/**
   * 打开设置页插件市场视图时的后台清单刷新：只拉各市场检出、不升级任何插件
   * （spec 插件市场 A-013 场景 5）。刷新在后台进行、不阻塞界面，完成后把两份
   * 最新列表推给已打开的视图（场景 2）；失败按场景 9 静默记日志、不打扰用户。
   */
  async handleRefreshMarketplaces(this: DesktopHost): Promise<void> {
    try {
      await this.utilityClientFor(this.currentHost).request(
        "refreshMarketplaces",
        { workdir: this.workdir },
      );
    } catch (error) {
      console.error("[DesktopHost] 刷新市场清单失败:", error);
    } finally {
      await this.handleListMarketplaces(true);
      await this.handleListPlugins(true);
    }
  }

/**
   * 新增 / 移除市场。插件按所属市场组织，市场增减会改变插件集合 → 市场列表与插件
   * 列表都刷新（spec 插件市场场景 15）。更新市场走 [handleUpdateMarketplace]
   * （需要拿到升级数量）。成功后按原型/需求文档逐字提示（新建用 SDK 返回的市场名，
   * 移除用请求里的名字）。
   */
  async handleMarketplaceMutation(
    this: DesktopHost,
    method: MarketplaceMutationMethod,
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        method,
        {
          ...params,
          workdir: this.workdir,
        },
      )) as { name?: string } | null;
      await this.handleListMarketplaces();
      await this.handleListPlugins();
      if (method === "addMarketplace") {
        this.showToast({
          message: `已添加市场「${result?.name ?? ""}」`,
          type: "success",
        });
      } else if (method === "removeMarketplace") {
        this.showToast({
          message: `已移除市场「${String(params.name ?? "")}」`,
          type: "success",
        });
      }
    } catch (error) {
      this.showToast({ message: `市场操作失败: ${error}`, type: "error" });
    }
  }

/**
   * 批量更新插件：按当前清单升级该市场内所有已安装且有新版本的插件（升级发生在
   * SDK 侧），不拉取检出——清单刷新由打开插件市场视图时的 refreshMarketplaces
   * 承担（spec 插件市场 A-013/场景 14）。按实际升级数量提示——0 个时提示
   * 「已是最新」（场景 13）。插件版本可能变化 → 两个列表都刷新。
   */
  async handleUpdateMarketplace(this: DesktopHost, name?: string): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "updateMarketplace",
        { name, workdir: this.workdir },
      )) as { updated?: number };
      await this.handleListMarketplaces();
      await this.handleListPlugins();
      const updated = result?.updated ?? 0;
      const marketLabel = name ? `「${name}」` : "当前市场";
      this.showToast({
        message:
          updated > 0
            ? `${marketLabel}已更新 ${updated} 个插件`
            : `${marketLabel}已是最新`,
        type: "success",
      });
      // 批量更新同属插件变更：只有真的升级了插件才产生「待应用」信号
      // （spec plugin「插件变更的就地重载」场景 1）。
      if (updated > 0) this.notifyPluginChange();
    } catch (error) {
      this.showToast({ message: `更新市场失败: ${error}`, type: "error" });
    }
  }

async handleRequestHistory(this: DesktopHost, requestId: string): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "getPromptHistory",
      )) as { history: unknown[] };
      this.postMessage({
        command: "historyResponse",
        // 归属键：请求 requestId 原样带回（webview 过期即弃）
        requestId,
        history: result.history,
      });
    } catch (error) {
      console.error("[DesktopHost] 获取历史记录失败:", error);
      this.postMessage({
        command: "historyError",
        error: `获取历史记录失败: ${error}`,
      });
    }
  }

async handleSearchHistory(
    this: DesktopHost,
    query: string,
    requestId: string,
  ): Promise<void> {
    try {
      const result = (await this.utilityClientFor(this.currentHost).request(
        "searchPromptHistory",
        { query },
      )) as { history: unknown[] };
      this.postMessage({
        command: "historyResponse",
        // 归属键：请求 requestId 原样带回（webview 过期即弃）
        requestId,
        history: result.history,
      });
    } catch (error) {
      console.error("[DesktopHost] 搜索历史记录失败:", error);
      this.postMessage({
        command: "historyError",
        error: `搜索历史记录失败: ${error}`,
      });
    }
  }
}
