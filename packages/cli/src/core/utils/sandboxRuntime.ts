/**
 * `@anthropic-ai/sandbox-runtime` 的动态加载。
 *
 * 这个包是 ESM、带 12MB 的 vendor 二进制（其中 7.3MB 是 Windows 后端），
 * `engines` 还要求 Node >= 22.12。顶层 import 会把这笔体积与「可能加载失败」
 * 带进 bundle，所以模块名放在变量里：字面量会被打包器静态解析并尝试内联整个
 * vendor 目录。它作为普通 dependency 随 npm install 安装，从本包自己的
 * `node_modules` 本地解析。
 */
import { logger } from "./globalLogger.js";

/** sandbox-runtime 里我们用到的接口（按需加载，不静态依赖它的类型）。 */
export interface SandboxRuntimeModule {
  SandboxManager: {
    initialize(config: unknown, askCallback?: unknown): Promise<void>;
    wrapWithSandbox(
      command: string,
      binShell?: string,
      customConfig?: unknown,
      abortSignal?: AbortSignal,
      options?: { commandId?: string; commandText?: string },
    ): Promise<string>;
    annotateStderrWithSandboxFailures(
      commandId: string,
      stderr: string,
    ): string;
    registerCommandNetworkLists(
      commandId: string,
      lists: { allowedDomains?: string[] },
    ): void;
    unregisterCommandNetworkLists(commandId: string): void;
    cleanupAfterCommand(): void;
    isSupportedPlatform(): boolean;
  };
}

const SANDBOX_RUNTIME_SPECIFIER = "@anthropic-ai/sandbox-runtime";

let runtimePromise: Promise<SandboxRuntimeModule | null> | undefined;

/** 动态加载运行时；加载失败返回 `null` 并只警告一次。 */
export async function loadSandboxRuntime(): Promise<SandboxRuntimeModule | null> {
  if (!runtimePromise) {
    runtimePromise = import(SANDBOX_RUNTIME_SPECIFIER)
      .then((mod) => mod as unknown as SandboxRuntimeModule)
      .catch((error: unknown) => {
        logger.warn(
          `[sandbox] sandbox-runtime is not available: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return null;
      });
  }
  return runtimePromise;
}
