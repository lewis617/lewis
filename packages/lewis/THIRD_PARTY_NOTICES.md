# 第三方许可汇总（Third-party notices）

Lewis 派生自 MIT 许可的 Wave Agent（见 `LICENSE`）。本仓库只保留 CLI 与 Agent SDK，
原先桌面端 / Webview 附带的第三方图标数据（`@pierre/trees`）已随对应包一并移除，
不再包含任何自带（非 npm 依赖）的第三方源码或数据。

运行时依赖的许可由 `package.json` 与各自的 npm 包携带。其中需要特别说明的：

- **`wave-search-tools`**：公开发布的 npm 依赖（包名沿用了上游命名，无法重命名），
  其许可随包分发。
- **`@anthropic-ai/sandbox-runtime` / `@vscode/ripgrep` / `sharp` / `esbuild`**：
  按各自 npm 包许可分发，均为直接依赖。
