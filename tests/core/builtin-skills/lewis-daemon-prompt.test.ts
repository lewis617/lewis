import { describe, it, expect } from "vitest";
import { resolve as resolvePath } from "path";
import {
  buildLewisDaemonPrompt,
  lewisDaemonSkill,
} from "@core/builtin/skills/lewis-daemon.js";
import { BUILTIN_SKILL_HOOKS } from "@core/builtin/index.js";
import type { SkillPromptContext } from "@core/builtin/skillHooks.js";

// npm 全局安装后 PATH 上未必有 `lewis`——正文里那几十条 `lewis daemon …` 需要
// 用当前进程自己的入口重执行。这三项事实只有在进程里才拿得到，所以覆盖段由代码钩子追加。
const RUNTIME = resolvePath("/fake/runtime/node");
const ENTRY = resolvePath(
  "/fake/global/node_modules/@lewis617/lewis/bin/lewis.js",
);
// dev 时 `LEWIS_CLI_PATH` 指向工作区构建，入口是 bundle 本身
const BUNDLE = resolvePath("/repo/dist/bundle/lewis.mjs");

function ctx(cli: Partial<SkillPromptContext["cli"]> = {}): SkillPromptContext {
  return {
    toolNames: [],
    availableSkills: [],
    gitRemoteUrl: null,
    cli: { entry: ENTRY, runtime: RUNTIME, electron: false, ...cli },
  };
}

describe("buildLewisDaemonPrompt", () => {
  it("replaces the leading lewis with this session own CLI", () => {
    const text = buildLewisDaemonPrompt(ctx());
    expect(text).toContain(`"${RUNTIME}" "${ENTRY}" daemon list`);
    // 非 Electron 运行时不需要那个环境变量，给了反而误导
    expect(text).not.toContain("ELECTRON_RUN_AS_NODE");
    // socket 不变：前缀换的只是可执行文件
    expect(text).toContain("~/.lewis/daemon.sock");
  });

  it("gives both shell spellings when the runtime is Electron", () => {
    const text = buildLewisDaemonPrompt(ctx({ electron: true }));
    expect(text).toContain(
      `ELECTRON_RUN_AS_NODE=1 "${RUNTIME}" "${ENTRY}" daemon list`,
    );
    // PowerShell 会话里 `VAR=1 cmd` 不成立
    expect(text).toContain(
      `$env:ELECTRON_RUN_AS_NODE=1; & "${RUNTIME}" "${ENTRY}"`,
    );
  });

  it("stays silent when the entry cannot be re-executed", () => {
    // `pnpm run lewis` 用 tsx 直跑源码：照源文件重执行跑不起来
    expect(
      buildLewisDaemonPrompt(
        ctx({ entry: resolvePath("/repo/packages/code/src/index.ts") }),
      ),
    ).toBe("");
    expect(buildLewisDaemonPrompt(ctx({ entry: null }))).toBe("");
  });

  it("stays silent for a PATH shim, where lewis itself is the command", () => {
    // npm 全局安装：`process.argv[1]` 是 bin 软链本身，正文里的 `lewis` 直接可用
    // 且已被 `Bash(lewis daemon *)` 预授权；换成绝对路径只会多要一次确认
    expect(
      buildLewisDaemonPrompt(ctx({ entry: resolvePath("/usr/local/bin/lewis") })),
    ).toBe("");
  });

  it("covers the bundle entry the dev hosts run directly", () => {
    // `LEWIS_CLI_PATH` 指向 `dist/bundle/lewis.mjs` 时注入是对的，但允许规则也得
    // 认这个入口，否则每条命令都要确认
    expect(buildLewisDaemonPrompt(ctx({ entry: BUNDLE }))).toContain(
      `"${BUNDLE}" daemon list`,
    );
    expect(lewisDaemonSkill["skills/lewis-daemon/SKILL.md"]).toContain(
      "Bash(*/dist/bundle/lewis.mjs daemon *)",
    );
  });

  it("is registered as the builtin hook and pre-authorizes the absolute form", () => {
    // 钩子按 `(raw, ctx)` 的位置取 ctx，结果与直接调用一致
    expect(BUILTIN_SKILL_HOOKS["lewis-daemon"]?.buildPrompt?.("", ctx())).toBe(
      buildLewisDaemonPrompt(ctx()),
    );
    // 绝对路径形式不在 `Bash(lewis daemon *)` 的覆盖范围内，否则每轮都要审批；
    // 规则按「目录 + 文件名」钉住入口，别把任意解释器 + 同名文件一起放开
    const body = lewisDaemonSkill["skills/lewis-daemon/SKILL.md"];
    expect(body).toContain("Bash(*/bin/lewis.js daemon *)");
    expect(body).not.toContain("Bash(*lewis.js daemon *)");
  });
});
