import type { HostEntrypoint } from "../constants/telemetry.js";

/**
 * 会话此刻的消费者：能接收这条会话输出的一方。
 *
 * 由两半合成 —— 入口推导的静态基础集，加上运行期挂上来的附加项。`terminal`
 * 表示「有人在看」，但终端渲不出富产物，所以这类判断一律走
 * {@link SessionConsumers.hasRenderable}。
 */
export type SessionConsumerKind = "terminal" | "desktop" | "vscode";

const CONSUMER_KINDS: readonly SessionConsumerKind[] = [
  "terminal",
  "desktop",
  "vscode",
];

/** 窄化一个来自宿主的附加消费者名单。 */
export function isSessionConsumerKind(
  value: unknown,
): value is SessionConsumerKind {
  return (
    typeof value === "string" &&
    (CONSUMER_KINDS as readonly string[]).includes(value)
  );
}

/**
 * 基础消费者：由会话入口推导，进程活多久就存在多久。
 *
 * 宿主显式声明的 `renderSurfaces` 优先（交互 CLI 声明 `["terminal"]`，`-p`
 * 声明 `[]`），没声明时按入口推导（桌面端 / IDE 插件端）。
 */
export function baseConsumersOf(
  entrypoint: HostEntrypoint | undefined,
  renderSurfaces?: readonly string[],
): readonly SessionConsumerKind[] {
  const surfaces =
    renderSurfaces ??
    (entrypoint === "desktop"
      ? ["desktop"]
      : entrypoint === "vscode" || entrypoint === "jetbrains"
        ? ["vscode"]
        : []);
  const consumers: SessionConsumerKind[] = [];
  for (const surface of surfaces) {
    if (
      surface === "terminal" ||
      surface === "desktop" ||
      surface === "vscode"
    ) {
      if (!consumers.includes(surface)) consumers.push(surface);
    }
  }
  return consumers;
}

export class SessionConsumers {
  private attached: readonly SessionConsumerKind[] = [];

  constructor(private readonly base: readonly SessionConsumerKind[]) {}

  /** 此刻的消费者（去重，基础集在前）。 */
  current(): readonly SessionConsumerKind[] {
    return Array.from(new Set([...this.base, ...this.attached]));
  }

  /** 是否存在能渲染富产物的消费者（除 terminal 之外还有人在看）。 */
  hasRenderable(): boolean {
    return this.current().some((kind) => kind !== "terminal");
  }

  /** 覆盖附加消费者，返回是否真的变了。 */
  setAttached(kinds: readonly SessionConsumerKind[]): boolean {
    const next = Array.from(new Set(kinds));
    const before = new Set(this.attached);
    const changed =
      next.length !== before.size || next.some((kind) => !before.has(kind));
    this.attached = next;
    return changed;
  }
}
