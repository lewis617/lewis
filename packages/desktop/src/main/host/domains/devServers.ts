/**
 * DesktopHost domain module: devServers.
 * Split out of desktopHost.ts; methods are mixed into DesktopHost.prototype.
 */
import type { DesktopHost } from "../../desktopHost";
import * as fs from "fs";
import * as path from "path";
import { DevServerCandidate, DevServerEntry } from "../../types/webview";
import { appendDevServerConfig } from "../../devServers/launchConfig";
import { validateDevServerCandidate } from "../../devServers/discovery";
import { hostLog } from "../../hostLog";

export class DevserversDomain {
/**
   * 快照广播。**不带 paneId** —— 每个 webview 只留 `entry.workdir` 等于自己工作根
   * 的那几条，所以多分屏各自看各自的，宿主不需要 pane→工作根反查表。
   */
  pushDevServers(this: DesktopHost, servers: DevServerEntry[]): void {
    this.postMessage({
      command: "devServersChange",
      servers,
      unavailableByWorkdir: Object.fromEntries(this.devServerUnavailable),
    });
  }

/**
   * webview 送来的工作根归一成绝对路径。manager 内部也 `path.resolve`，两边的 key
   * 必须是同一个字符串，否则卡片按 workdir 过滤会拿到空数组。
   */
  devServerWorkdirOf(this: DesktopHost, value: unknown): string | undefined {
    return typeof value === "string" && value !== ""
      ? path.resolve(value)
      : undefined;
  }

/** 读一次配置 → 记下不可用条数 → 挂上文件轮询（第一次问某个工作根时顺手做掉）。 */
  async refreshDevServers(this: DesktopHost, workdir: string): Promise<void> {
    let unavailableCount = 0;
    try {
      const snapshot = await this.devServers.refresh(workdir);
      unavailableCount = snapshot.unavailableCount;
    } catch (error) {
      hostLog.warn("[desktop] dev servers refresh failed:", error);
    }
    this.devServerUnavailable.set(workdir, unavailableCount);
    this.watchDevServerConfig(workdir);
    // manager.refresh 自己已经推过一次，但它推的时候这个 map 还是旧值；再推一次把
    // `N 条配置不可用` 带下去。两次内容几乎总是相同，webview 收到即整表覆盖。
    this.pushDevServers(this.devServers.listAll());
  }

/**
   * 配置文件热更新（场景 24）：用户在编辑器里改完 launch.json 保存，卡片与下拉要
   * 自己跟上；正在跑的服务不受影响（manager 按 name 沿用运行态）。
   *
   * 用 `fs.watchFile` 轮询而不看目录：`.lewis/` 此刻可能还不存在（用户第一次点
   * 「用这个」之前），watchFile 对「之后才出现的文件」同样生效；目录级 watch 在
   * Windows 上还会因为权限和整棵子树扫描报错。
   */
  watchDevServerConfig(this: DesktopHost, workdir: string): void {
    if (this.devServerWatchers.has(workdir)) return;
    const files = [".lewis/launch.json", ".claude/launch.json"].map((rel) =>
      path.join(workdir, rel),
    );
    const reload = (): void => {
      void this.refreshDevServers(workdir);
    };
    for (const file of files) fs.watchFile(file, { interval: 1000 }, reload);
    this.devServerWatchers.set(workdir, () => {
      for (const file of files) fs.unwatchFile(file, reload);
    });
  }

/** 某个工作根不再有用它的会话了：把 1s 轮询收掉（否则访问过 N 个项目就有 N 组）。 */
  unwatchDevServerConfig(this: DesktopHost, workdir: string): void {
    this.devServerWatchers.get(workdir)?.();
    this.devServerWatchers.delete(workdir);
    this.devServerUnavailable.delete(workdir);
  }

/** 退出/更新重启时的收尾：SIGTERM 整棵进程树，宽限期后 SIGKILL（场景 26）。 */
  async disposeDevServers(this: DesktopHost): Promise<void> {
    for (const stopWatching of this.devServerWatchers.values()) stopWatching();
    this.devServerWatchers.clear();
    // 退出流程总共只有 5 秒预算（quitHandler 的 SHUTDOWN_TIMEOUT_MS），manager 的
    // 宽限期是 3 秒，不能让它把整个退出拖爆：信号已经全部发出，这里只等有限时间，
    // 剩下的交给已经排好的 SIGKILL 计时器。
    await Promise.race([
      this.devServers.dispose(),
      new Promise<void>((resolve) => setTimeout(resolve, 4000)),
    ]);
  }

/** 「用这个」：校验候选 → 追加进 .lewis/launch.json → 立刻启动（场景 20/22）。 */
  async handleDevServerAdd(
    this: DesktopHost,
    workdir: string | undefined,
    raw: DevServerCandidate | undefined,
    paneId: string,
    requestId: string,
  ): Promise<void> {
    const name = raw?.name ?? "";
    let ok = false;
    let error: string | undefined;
    if (workdir === undefined || raw === undefined) {
      error = "缺少工作根或候选";
    } else if (validateDevServerCandidate(raw).blockedReason !== undefined) {
      // 候选来自页面，落盘前必须自己再验一遍：不可用的候选绝不能一键启动，
      // 也不能写进配置文件。
      error =
        "这条候选不可用：" + validateDevServerCandidate(raw).blockedReason;
    } else {
      const candidate = validateDevServerCandidate(raw);
      const appended = await appendDevServerConfig(workdir, {
        name: candidate.name,
        runtimeExecutable: candidate.runtimeExecutable,
        runtimeArgs: candidate.runtimeArgs,
        port: candidate.port,
      });
      if (!appended.ok) {
        error = appended.error;
      } else {
        ok = true;
        await this.refreshDevServers(workdir);
        // 写进配置就立刻启动。启动失败不算这一笔失败（配置已经写好了）：卡片会
        // 显示「启动失败」并自动展开日志，用户改配置即可。
        const started = await this.devServers.start(workdir, candidate.name);
        if (!started.ok) {
          hostLog.warn(
            "[desktop] dev server start after add failed:",
            started.error,
          );
        }
      }
    }
    this.postMessage({
      command: "desktopDevServerAddResult",
      paneId,
      requestId,
      name,
      ok,
      ...(error === undefined ? {} : { error }),
    });
  }
}
