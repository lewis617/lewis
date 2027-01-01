/**
 * OS 级 Bash 沙箱的执行层。
 *
 * 本类只做「判定 + 包装 + 收尾」三件事，真正的隔离由
 * `@anthropic-ai/sandbox-runtime` 提供（macOS `sandbox-exec`、Linux
 * `bubblewrap` + 代理）。运行时包**按需动态加载**：它是 ESM、带 12MB 的
 * vendor 二进制，并在加载时解析平台相关依赖——顶层 import 会把这段代价和
 * 失败风险带进 bundle。
 *
 * 平台支持与 Claude Code 保持一致：macOS、Linux（含 WSL2）支持，Windows
 * 恒为不支持——不包装命令，命令照常走既有权限流程。
 *
 * 已知限制（per-call 边界改完仍存在的语义）：
 * - 进程级 first-wins：srt 只从 initialize() 的配置读取的字段仍按**首个初始化
 *   会话**决定，后起会话无法按调用覆盖：allowUnixSockets / allowAllUnixSockets /
 *   allowLocalBinding / ignoreViolations / ripgrep / seccomp / allowGitConfig /
 *   parentProxy / bwrapPath / socatPath。daemon 模式下每个活跃会话跑在独立
 *   worker 子进程里（`stdio/daemonServer.ts`），所以那些字段在 daemon 里实际是
 *   每会话一份；同进程多会话的 stdio / 内嵌宿主仍是首个会话生效。
 * - refresh() 是 no-op：每次 wrap() 从实时配置现算文件系统与网络名单，但上面
 *   这些进程级字段热重载不生效，改它们需要重启会话（daemon 下即重建 worker）。
 * - deniedDomains 折进 per-invocation allow list 是保守近似：srt 的 per-command
 *   名单只有 allow、没有 deny；与 deny 相交的 allowed 条目会被整条丢弃（例如
 *   allow *.example.com + deny secret.example.com 会丢掉整个 *.example.com），
 *   fail-closed over-deny，语义与旧的全局 deniedDomains 不完全等价。
 * - 真机只在 Linux（bwrap + socat）验证过；macOS Seatbelt 未做真机验证。
 * - cleanup() 漏调会让该次 invocation 的网络登记残留到进程结束；bashTool 的
 *   正常/abort/error/background 退出路径都传 toolCallId 收尾，直接调用方需自行保证。
 * - 临时目录按 uid 共享（getSandboxTempDir 返回 `lewis-sandbox-<uid>`，与
 *   Claude Code 的 per-uid 共享临时根一致）；不按 worker/进程隔离，也不会在
 *   worker 退出时删除，同用户的所有会话共用该目录。
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { logger } from "../utils/globalLogger.js";
import type {
  SandboxConfiguration,
  LewisConfiguration,
} from "../types/configuration.js";
import {
  buildSandboxBaseConfig,
  buildSandboxRuntimeConfig,
  filterAllowedDomainsByDenied,
  getSandboxTempDir,
} from "./runtimeConfig.js";
import type { SandboxRuntimeConfig } from "./runtimeConfig.js";
import {
  isSandboxRuntimeAvailable,
  loadSandboxRuntime,
  resetSandboxRuntime,
} from "../utils/sandboxRuntime.js";
import type { SandboxRuntimeModule } from "../utils/sandboxRuntime.js";
import { ensureRuntimeDeps } from "../utils/runtimeDeps.js";
import { splitBashCommand, stripEnvVars } from "../utils/bashParser.js";

export interface SandboxDecision {
  /** 这条命令是否应该进沙箱。 */
  sandboxed: boolean;
  /** 不沙箱的原因（用于日志与「为什么没生效」的提示）。 */
  reason?: string;
}

export interface SandboxManagerDeps {
  /** 当前生效的合并配置（热重载后应返回新值）。 */
  getConfiguration: () => LewisConfiguration | null;
  workdir: string;
  /** ripgrep 可执行文件路径（Linux 展开 read-deny 通配用）。 */
  getRgPath?: () => string | undefined;
  /** 测试注入：替换动态加载。 */
  loadRuntime?: () => Promise<SandboxRuntimeModule | null>;
  /** 测试注入：覆盖平台判定。 */
  platform?: NodeJS.Platform;
}

/** WSL1 不支持 bubblewrap；WSL2 按 Linux 处理。 */
function isWsl1(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const version = fs.readFileSync("/proc/version", "utf8");
    if (/WSL(\d+)/i.test(version)) {
      return /WSL1\b/i.test(version);
    }
    return /microsoft/i.test(version);
  } catch {
    return false;
  }
}

/** PATH 上找可执行的工具（不 spawn，热路径上不付进程开销）。 */
function findExecutable(
  name: string,
  envPath = process.env.PATH ?? "",
): string | null {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // 继续找下一个目录
    }
  }
  return null;
}

/**
 * 把 `excludedCommands` 的一条模式与命令匹配。
 *
 * 支持三种写法（与权限规则同一套直觉）：`npm run test`（精确）、
 * `npm run test:*`（前缀）、`npm *`（通配）。匹配前会按 `&&`/`||`/`;` 拆子命令，
 * 并剥掉环境变量前缀——否则 `docker ps && curl evil.com` 只要第一个子命令命中
 * 排除清单就能把整条命令带出沙箱。
 */
export function commandMatchesExcludedPattern(
  command: string,
  pattern: string,
): boolean {
  const subcommands = (() => {
    try {
      return splitBashCommand(command);
    } catch {
      return [command];
    }
  })();

  const trimmedPattern = pattern.trim();
  if (!trimmedPattern) return false;

  const matches = (candidate: string): boolean => {
    if (trimmedPattern.endsWith(":*")) {
      const prefix = trimmedPattern.slice(0, -2);
      return candidate === prefix || candidate.startsWith(`${prefix} `);
    }
    if (trimmedPattern.includes("*")) {
      const regex = new RegExp(
        `^${trimmedPattern
          .split("*")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*")}$`,
      );
      return regex.test(candidate);
    }
    return candidate === trimmedPattern;
  };

  return subcommands.some((subcommand) => {
    const stripped = stripEnvVars(subcommand.trim()).trim();
    return matches(subcommand.trim()) || matches(stripped);
  });
}

/**
 * 进程级初始化只做一次（键是运行时模块本身）。
 *
 * `sandbox-runtime` 的 `initialize()` 是**进程级且幂等**的（第二次直接 return），
 * 而它的并发初始化也不安全（第一次还在 await 依赖探测时，第二次会改写全局
 * config）。所以放在进程级 WeakMap 里串行化：同一运行时模块只发起一次
 * `initialize`，其他 `SandboxManager`（一进程多会话 / daemon）等同一个 promise。
 *
 * 会话边界不走全局 `updateConfig()`：那会把共享全局 config 换成某个会话的，
 * 正在跑的长跑子进程（尤其代理按请求读全局 `network`）就被别的会话改规则。
 * 每次 `wrap` 把本会话配置作为 per-call `customConfig` 传下去；网络白名单则用
 * `registerCommandNetworkLists` 绑定到本次 invocation 的随机 commandId（代理按
 * proxy username 取名单，长跑子进程的后续请求同样命中）。
 *
 * 键用运行时模块对象：Node 的模块缓存让同一模块实例共享初始化状态；测试注入
 * 的 fake 模块则各自独立。
 */
const runtimeInitializations = new WeakMap<
  SandboxRuntimeModule,
  Promise<void>
>();

/** 一次 `wrap` 登记的网络白名单与标注 key，命令结束后由 `cleanup` 解除。 */
interface ActiveInvocation {
  runtimeKey: string;
  commandId?: string;
  command: string;
}

export class SandboxManager {
  private readonly deps: SandboxManagerDeps;
  private initialized = false;
  private initializing: Promise<boolean> | null = null;
  private runtime: SandboxRuntimeModule | null = null;
  private readonly warned = new Set<string>();
  private depsCache: { ok: boolean; missing: string[] } | null = null;
  private activeInvocations: ActiveInvocation[] = [];

  constructor(deps: SandboxManagerDeps) {
    this.deps = deps;
  }

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private getSettings(): SandboxConfiguration | undefined {
    return this.deps.getConfiguration()?.sandbox;
  }

  /** 总开关（未配置 = 关）。 */
  isEnabled(): boolean {
    return this.getSettings()?.enabled === true;
  }

  isSupportedPlatform(): boolean {
    if (this.platform === "darwin") return true;
    if (this.platform === "linux") return !isWsl1();
    return false;
  }

  /** 运行时依赖探测（Linux 需要 bwrap + socat + rg；macOS 自带 sandbox-exec）。 */
  private checkDependencies(): { ok: boolean; missing: string[] } {
    if (this.depsCache) return this.depsCache;
    const missing: string[] = [];
    if (this.platform === "linux") {
      if (!findExecutable("bwrap")) missing.push("bubblewrap (bwrap)");
      if (!findExecutable("socat")) missing.push("socat");
      if (!this.deps.getRgPath?.() && !findExecutable("rg"))
        missing.push("ripgrep (rg)");
    }
    this.depsCache = { ok: missing.length === 0, missing };
    return this.depsCache;
  }

  /**
   * 沙箱此刻能不能真的跑：开关 + 平台 + 依赖。
   *
   * 权限层的自动放行必须用这个判定——「以为进了沙箱所以不用问」是安全判断，
   * 只按开关算会让依赖缺失时的命令变成「无边界且无人确认」。
   */
  isAvailable(): boolean {
    return (
      this.isEnabled() &&
      this.isSupportedPlatform() &&
      this.checkDependencies().ok
    );
  }

  /** 配了开关却没生效的可读原因（启动或首次使用时提示一次）。 */
  getUnavailableReason(): string | undefined {
    if (!this.isEnabled()) return undefined;
    if (!this.isSupportedPlatform()) {
      if (this.platform === "win32") {
        return "sandbox is not supported on Windows; commands run without it";
      }
      if (this.platform === "linux") {
        return "sandbox is not supported on WSL1 (requires WSL2)";
      }
      return `sandbox is not supported on ${this.platform}`;
    }
    const { ok, missing } = this.checkDependencies();
    if (!ok) {
      return `sandbox is enabled but dependencies are missing: ${missing.join(
        ", ",
      )} (apt install bubblewrap socat / npm i @vscode/ripgrep)`;
    }
    return undefined;
  }

  /** `failIfUnavailable` 是否生效（配了开关但跑不了时必须让命令失败）。 */
  shouldFailCommand(): boolean {
    return this.isEnabled() && this.getSettings()?.failIfUnavailable === true;
  }

  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) return;
    this.warned.add(key);
    logger.warn(`[sandbox] ${message}`);
  }

  private async loadRuntime(): Promise<SandboxRuntimeModule | null> {
    if (this.runtime) return this.runtime;
    this.runtime = this.deps.loadRuntime
      ? await this.deps.loadRuntime()
      : await loadSandboxRuntime();
    return this.runtime;
  }

  /**
   * 加载运行时；缺包时先按需下载一次再重试，仍失败就警告一次并降级为不启用沙箱。
   *
   * `@anthropic-ai/sandbox-runtime` 不进 CLI bundle（12MB vendor），宿主副本的
   * CLI 也没有 node_modules，所以「装了没装」是运行期的事实。这里把它当第三个
   * 运行时依赖交给 `ensureRuntimeDeps`：只在真的启用沙箱、真的要跑第一条沙箱命令
   * 时付这一次下载；装好之后 `resetSandboxRuntime()` 让同一个进程（daemon）重新
   * 解析。
   */
  private async loadRuntimeWithFallback(): Promise<SandboxRuntimeModule | null> {
    const loaded = await this.loadRuntime();
    if (loaded) return loaded;
    // 测试注入的 loadRuntime（`deps.loadRuntime`）不走按需下载：那条路径是运行期
    // 事实，只在真实加载时成立。
    if (!this.deps.loadRuntime) {
      const installed = await ensureRuntimeDeps({ includeSandbox: true });
      // 只看沙箱自己这一行。`installed.available` 是整批的结论：图片编解码或
      // ripgrep 失败也会把它判成 false，这与「沙箱能不能用」毫无关系，却会让
      // 刚下好的沙箱在本次会话里彻底不生效。
      resetSandboxRuntime();
      if (isSandboxRuntimeAvailable()) {
        this.runtime = null;
        const retried = await this.loadRuntime();
        if (retried) return retried;
      }
      this.warnOnce(
        "runtime-missing",
        `sandbox-runtime is not installed and could not be downloaded${
          installed.reason ? `: ${installed.reason}` : ""
        }; commands run without the sandbox`,
      );
      return null;
    }
    this.warnOnce(
      "runtime-missing",
      "sandbox-runtime is not installed; commands run without the sandbox",
    );
    return null;
  }

  private buildConfig() {
    const config = this.deps.getConfiguration();
    const settings = config?.sandbox;
    if (!settings) return null;
    return buildSandboxRuntimeConfig({
      workdir: this.deps.workdir,
      sandbox: settings,
      additionalDirectories: config?.permissions?.additionalDirectories ?? [],
      rgPath: this.deps.getRgPath?.(),
    });
  }

  /** 进程级基础配置：只有第一次 `initialize` 会采用，见 buildSandboxBaseConfig。 */
  private buildBaseConfig(): SandboxRuntimeConfig | null {
    const config = this.buildConfig();
    if (!config) return null;
    return buildSandboxBaseConfig(config);
  }

  /**
   * 进程级 `initialize` 只发起一次。
   *
   * srt 的 `initialize()` 幂等，但并发调用在它自己的第一个 await 之前就会写
   * 全局 config 并各自往下跑；这里用 WeakMap 串行化，保证同进程只有一个
   * `initialize` 在飞、基础配置只由第一个会话决定。
   */
  private async initializeRuntime(
    runtime: SandboxRuntimeModule,
    baseConfig: SandboxRuntimeConfig,
  ): Promise<void> {
    let initialization = runtimeInitializations.get(runtime);
    if (!initialization) {
      initialization = runtime.SandboxManager.initialize(baseConfig);
      runtimeInitializations.set(runtime, initialization);
      initialization.catch(() => {
        // 失败后允许下一条命令重试，而不是永远卡在被拒绝的 promise 上。
        runtimeInitializations.delete(runtime);
      });
    }
    await initialization;
  }

  /**
   * 初始化运行时（幂等）。失败不抛：沙箱类能力按「降级 + 一次警告」处理，
   * 与 `failIfUnavailable` 的硬失败区分开。
   */
  async ensureInitialized(): Promise<boolean> {
    if (this.initialized) return true;
    if (this.initializing) return this.initializing;

    this.initializing = (async () => {
      // The `finally` has to cover the early returns too: leaving a resolved
      // `false` in `this.initializing` made every later call this session read
      // that promise instead of retrying (the sandbox runtime did get installed
      // by then, but this instance never looked again).
      try {
        const runtime = await this.loadRuntimeWithFallback();
        if (!runtime) return false;
        const baseConfig = this.buildBaseConfig();
        if (!baseConfig) return false;
        await this.initializeRuntime(runtime, baseConfig);
        this.initialized = true;
        return true;
      } catch (error) {
        this.warnOnce(
          "init-failed",
          `sandbox failed to initialize, commands run without it: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return false;
      } finally {
        this.initializing = null;
      }
    })();

    return this.initializing;
  }

  /**
   * 判定一条命令是否进沙箱，并在需要时把运行时准备好。
   *
   * 这个判定同时被两处使用：Bash 工具决定怎么 spawn，权限管理器决定能不能
   * 免确认——两处必须拿到同一个答案。
   */
  async decide(
    command: string,
    dangerouslyDisableSandbox?: boolean,
  ): Promise<SandboxDecision> {
    const settings = this.getSettings();
    if (!settings?.enabled) return { sandboxed: false, reason: "disabled" };

    const reason = this.getUnavailableReason();
    if (reason) {
      this.warnOnce("unavailable", reason);
      return { sandboxed: false, reason };
    }

    if (
      dangerouslyDisableSandbox &&
      (settings.allowUnsandboxedCommands ?? true)
    ) {
      return { sandboxed: false, reason: "requested-by-model" };
    }

    for (const pattern of settings.excludedCommands ?? []) {
      if (commandMatchesExcludedPattern(command, pattern)) {
        return { sandboxed: false, reason: `excluded:${pattern}` };
      }
    }

    const ready = await this.ensureInitialized();
    if (!ready) return { sandboxed: false, reason: "initialization-failed" };
    return { sandboxed: true };
  }

  /**
   * 把命令包装成沙箱内的调用。返回 `null` 表示包装失败（调用方按
   * `failIfUnavailable` 决定失败还是降级）。
   *
   * 会话边界全部 per-call：
   * - 文件系统四个清单作为第三参 `customConfig` 传给本次 `wrapWithSandbox`，
   *   srt 生成 profile/argv 时按调用读，不再碰进程全局 config；
   * - 网络白名单用随机 commandId 注册到 `registerCommandNetworkLists`，同一个
   *   key 通过 `options.commandId` 进 proxy username，长跑子进程后续的每个请求
   *   都按这次登记的那份名单过滤；命令结束时由 `cleanup()` 反注册。
   */
  async wrap(
    command: string,
    shellPath?: string,
    commandId?: string,
  ): Promise<string | null> {
    // 必须先 initialize：`wrapWithSandbox` 依赖运行时建好的代理/CA（以及
    // per-call 覆盖不到的全局字段），没初始化就包装会按运行时的默认配置跑。
    // 生产路径上 `decide()` 总先跑一遍，这里兜住直接调用的场景。
    if (!(await this.ensureInitialized())) return null;
    const runtime = this.runtime;
    if (!runtime) return null;
    const config = this.buildConfig();
    if (!config) return null;

    const runtimeKey = randomBytes(16).toString("base64url");
    const allowedDomains = filterAllowedDomainsByDenied(
      config.network.allowedDomains,
      config.network.deniedDomains,
    );
    try {
      runtime.SandboxManager.registerCommandNetworkLists(runtimeKey, {
        allowedDomains,
      });
    } catch (error) {
      // 名单非法时这条命令的代理侧没有任何 allow list：网络全拒，fail-closed。
      this.warnOnce(
        "network-list-failed",
        `failed to register the per-invocation network allow list: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const invocation: ActiveInvocation = { runtimeKey, commandId, command };
    this.activeInvocations.push(invocation);

    const customConfig: SandboxRuntimeConfig = {
      ...config,
      network: {
        ...config.network,
        // srt 0.0.81 的代理不读 customConfig.network，但这里仍传本会话经
        // denied 收窄后的名单，避免将来语义变化时把 denied 项放出去。
        allowedDomains,
      },
    };

    try {
      return await runtime.SandboxManager.wrapWithSandbox(
        command,
        shellPath,
        customConfig,
        undefined,
        { commandId: runtimeKey },
      );
    } catch (error) {
      this.releaseInvocation(runtime, invocation);
      this.warnOnce(
        "wrap-failed",
        `failed to wrap a command with the sandbox: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  private findInvocation(key: string): ActiveInvocation | undefined {
    for (let i = this.activeInvocations.length - 1; i >= 0; i--) {
      const invocation = this.activeInvocations[i]!;
      if (invocation.commandId === key) return invocation;
    }
    for (let i = this.activeInvocations.length - 1; i >= 0; i--) {
      const invocation = this.activeInvocations[i]!;
      if (invocation.commandId === undefined && invocation.command === key) {
        return invocation;
      }
    }
    return undefined;
  }

  private releaseInvocation(
    runtime: SandboxRuntimeModule,
    invocation: ActiveInvocation,
  ): void {
    const index = this.activeInvocations.indexOf(invocation);
    if (index !== -1) this.activeInvocations.splice(index, 1);
    try {
      runtime.SandboxManager.unregisterCommandNetworkLists(
        invocation.runtimeKey,
      );
    } catch (error) {
      logger.debug(
        `[sandbox] failed to unregister the network allow list: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** 把这次调用里被拦的操作拼到输出尾部，让模型知道是沙箱而不是命令写错了。 */
  annotate(commandId: string, output: string): string {
    const runtime = this.runtime;
    if (!runtime) return output;
    const invocation = this.findInvocation(commandId);
    try {
      return runtime.SandboxManager.annotateStderrWithSandboxFailures(
        invocation?.runtimeKey ?? commandId,
        output,
      );
    } catch {
      return output;
    }
  }

  /**
   * 每条沙箱命令跑完后的收尾：清宿主占位文件，并解除本次 invocation 的网络
   * 白名单登记（登记存活越久，泄露出去的 key 越久有用）。
   *
   * `commandId` 与 `wrap()` 收到的一致；省略时清理没有 commandId 的那些调用。
   */
  cleanup(commandId?: string): void {
    try {
      this.runtime?.SandboxManager.cleanupAfterCommand();
    } catch (error) {
      logger.debug(
        `[sandbox] cleanup failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const runtime = this.runtime;
    if (!runtime) return;
    const remaining: ActiveInvocation[] = [];
    for (const invocation of this.activeInvocations) {
      const matches =
        commandId === undefined
          ? invocation.commandId === undefined
          : invocation.commandId === commandId;
      if (!matches) {
        remaining.push(invocation);
        continue;
      }
      try {
        runtime.SandboxManager.unregisterCommandNetworkLists(
          invocation.runtimeKey,
        );
      } catch (error) {
        logger.debug(
          `[sandbox] failed to unregister the network allow list: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    this.activeInvocations = remaining;
  }

  /**
   * 配置热重载钩子：no-op，不再推送全局 `updateConfig()`。
   *
   * 每次 `wrap()` 都从 `getConfiguration()` 现算文件系统与网络 allowed 名单，
   * 所以这两类改动的下一条命令自然生效；但 srt 进程级 first-wins 的字段
   * （allowUnixSockets / allowAllUnixSockets / allowLocalBinding / ignoreViolations /
   * ripgrep / seccomp / allowGitConfig / parentProxy / bwrapPath / socatPath）
   * 热重载不生效，需要重启进程重新 initialize。
   */
  refresh(): void {
    // Intentionally empty: see the comment above.
  }

  /** 沙箱内命令的临时目录（同时进可写清单与子进程的 TMPDIR）。 */
  getTempDir(): string {
    return getSandboxTempDir();
  }

  /** 确保临时目录存在且仅本用户可读写。 */
  prepareTempDir(): string {
    const dir = this.getTempDir();
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      logger.debug(
        `[sandbox] failed to create temp dir ${dir}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return dir;
  }
}
