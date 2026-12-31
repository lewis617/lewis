import { describe, expect, it } from "vitest";
import { NAV_GROUPS, type NavKey } from "../../src/components/SettingsPage";
import {
  buildDesktopActions,
  matchDesktopActions,
  type DesktopAction,
} from "../../src/utils/desktopActions";

/** 设置页 NavKey 的全部合法取值 —— 直接取自设置页那份导航表。 */
const NAV_KEYS: NavKey[] = NAV_GROUPS.flatMap((group) =>
  group.items.map((item) => item.key),
);

const isSettings = (
  action: DesktopAction,
): action is DesktopAction & { target: { kind: "settings"; nav: NavKey } } =>
  action.target.kind === "settings";

const labels = (actions: DesktopAction[]) => actions.map((a) => a.label);

describe("buildDesktopActions", () => {
  it("lists the 13 desktop actions and keeps both focus jumps before the local-only restart action", () => {
    const actions = buildDesktopActions();
    expect(actions).toHaveLength(13);
    const navigation = actions.filter((a) => a.group === "navigation");
    expect(navigation.map((a) => a.key)).toEqual([
      "newSession",
      "pluginMarket",
      "focusSidebar",
      "focusComposer",
      "restartDaemon",
    ]);
    expect(actions.map((a) => a.key)).not.toContain("artifacts");
    expect(actions.map((a) => a.key)).not.toContain("settings.remoteControl");
  });

  it("puts every navigation action before every settings action", () => {
    const actions = buildDesktopActions();
    const firstSettings = actions.findIndex((a) => a.group === "settings");
    const lastNavigation = actions
      .map((a) => a.group)
      .lastIndexOf("navigation");
    expect(firstSettings).toBeGreaterThan(lastNavigation);
    expect(lastNavigation).toBe(4);
  });

  it("exposes the local-only Restart daemon action and matches its aliases", () => {
    const all = buildDesktopActions();
    const action = all.find((a) => a.key === "restartDaemon");
    expect(action).toMatchObject({
      label: "Restart daemon",
      group: "navigation",
      groupLabel: "Local daemon",
      target: { kind: "restartDaemon" },
    });
    expect(labels(matchDesktopActions(all, "restart daemon"))).toEqual([
      "Restart daemon",
    ]);
    expect(labels(matchDesktopActions(all, "重启"))).toEqual([
      "Restart daemon",
    ]);
    expect(labels(matchDesktopActions(all, "local"))).toEqual([
      "Restart daemon",
    ]);
  });

  it("attaches focus targets and matches jump / 跳转 / 侧栏 / 输入框", () => {
    const all = buildDesktopActions();
    const byKey = (key: string) => all.find((a) => a.key === key);

    expect(byKey("focusSidebar")?.target).toEqual({ kind: "focusSidebar" });
    expect(byKey("focusComposer")?.target).toEqual({ kind: "focusComposer" });

    expect(labels(matchDesktopActions(all, "jump"))).toEqual([
      "跳到左栏",
      "跳到输入框",
    ]);
    expect(labels(matchDesktopActions(all, "跳转"))).toEqual([
      "跳到左栏",
      "跳到输入框",
    ]);
    expect(labels(matchDesktopActions(all, "侧栏"))).toEqual(["跳到左栏"]);
    expect(labels(matchDesktopActions(all, "composer"))).toEqual([
      "跳到输入框",
    ]);
  });

  it("mirrors NAV_GROUPS order and group labels without remote control or plugins", () => {
    const settings = buildDesktopActions().filter(
      (a) => a.group === "settings",
    );
    expect(settings.map((a) => a.key)).toEqual([
      "settings.basic",
      "settings.desktop",
      "settings.project",
      "settings.personalization",
      "settings.skills",
      "settings.subagents",
      "settings.hooks",
      "settings.mcp",
    ]);
    expect(settings.map((a) => a.groupLabel)).toEqual([
      "设置 → 通用",
      "设置 → 通用",
      "设置 → 工作区",
      "设置 → 自定义",
      "设置 → 自定义",
      "设置 → 自定义",
      "设置 → 自定义",
      "设置 → 自定义",
    ]);
    expect(settings.map((a) => a.key)).not.toContain("settings.plugins");
    expect(settings.map((a) => a.key)).not.toContain("settings.remoteControl");
  });

  it("maps each settings action to the settings page navigation table except plugins", () => {
    const settings = buildDesktopActions()
      .filter(isSettings)
      .map((a) => a.target.nav);
    expect(settings).toEqual(NAV_KEYS.filter((key) => key !== "plugins"));
  });
});

describe("matchDesktopActions", () => {
  const all = buildDesktopActions();

  it("returns every action for empty or whitespace queries", () => {
    expect(matchDesktopActions(all, "")).toHaveLength(all.length);
    expect(matchDesktopActions(all, "   ")).toHaveLength(all.length);
  });

  it("matches MCP case-insensitively", () => {
    const upper = matchDesktopActions(all, "MCP");
    const lower = matchDesktopActions(all, "mcp");
    expect(labels(upper)).toEqual(["MCP 服务"]);
    expect(labels(lower)).toEqual(labels(upper));
  });

  it("matches a label substring", () => {
    expect(labels(matchDesktopActions(all, "服务"))).toEqual(["MCP 服务"]);
  });

  it("matches groupLabel: 通用 hits the two 通用 settings", () => {
    const hits = matchDesktopActions(all, "通用").filter(
      (a) => a.group === "settings",
    );
    expect(labels(hits)).toEqual(["基础设置", "桌面端设置"]);
    expect(hits.every((a) => a.groupLabel === "设置 → 通用")).toBe(true);
  });

  it("仍能用「视图档位」/「聊天显示」搜到基础设置（并回卡片后的别名）", () => {
    expect(labels(matchDesktopActions(all, "视图档位"))).toEqual(["基础设置"]);
    expect(labels(matchDesktopActions(all, "聊天显示"))).toEqual(["基础设置"]);
  });

  it("matches groupLabel: 自定义 hits the five 自定义 settings", () => {
    const hits = matchDesktopActions(all, "自定义").filter(
      (a) => a.group === "settings",
    );
    expect(labels(hits)).toEqual([
      "记忆",
      "技能",
      "子代理",
      "钩子",
      "MCP 服务",
    ]);
    expect(hits.every((a) => a.groupLabel === "设置 → 自定义")).toBe(true);
  });

  it("matches hint aliases", () => {
    expect(labels(matchDesktopActions(all, "连接器"))).toEqual(["MCP 服务"]);
    expect(labels(matchDesktopActions(all, "工作目录"))).toEqual(["项目设置"]);
  });

  it("returns an empty array when nothing matches", () => {
    expect(matchDesktopActions(all, "zzz-not-exist")).toEqual([]);
  });

  it("does not mutate the input array", () => {
    const input = buildDesktopActions();
    const snapshot = input.map((a) => a.key);
    const filtered = matchDesktopActions(input, "mcp");
    const everything = matchDesktopActions(input, "");
    expect(filtered).not.toBe(input);
    expect(everything).not.toBe(input);
    expect(input.map((a) => a.key)).toEqual(snapshot);
    expect(input).toHaveLength(snapshot.length);
  });
});
