# Lewis Desktop

Private Electron desktop shell for Lewis (`@lewis617/lewis-desktop`).
It runs locally only: no signing, no notarization, and no auto-updater.

S1 contains the main process and the local lewis daemon transport
(`@lewis617/lewis/host` `LewisDaemonClient`) plus a minimal webview
placeholder. The real webview UI is S2.

## Local development

```bash
pnpm install
pnpm --filter @lewis617/lewis-desktop compile
pnpm --filter @lewis617/lewis-desktop test
pnpm --filter @lewis617/lewis-desktop run
```

`pnpm compile` generates the placeholder `webview/index.html` and bundles
`dist/main/index.cjs`, `dist/main/preload.cjs`, and
`dist/main/pickerPreload.cjs`.

## Runtime paths and environment

- App config: `userData/lewis-desktop.json` (dev uses `lewis-desktop-dev`).
- Logs: `~/.lewis/logs/desktop.log` and `~/.lewis/logs/daemon.log`.
- Daemon socket: `~/.lewis/daemon.sock` (Windows named pipe on Windows).
- CLI entry: resolved from the workspace `packages/cli/bin/lewis.js`, or
  override with `LEWIS_CLI_PATH`.
- User settings: `~/.lewis/settings.json` via daemon RPC
  (`getUserSettings` / `updateUserSettings`).
- Deep links: `lewis://`.

## Packaging

`pnpm --filter @lewis617/lewis-desktop dist` builds an unsigned local package
via electron-builder: macOS `identity: null` / `hardenedRuntime: false` /
`notarize: false`, Windows NSIS. The CLI is not copied into app resources;
the desktop spawns the workspace or installed `lewis` CLI daemon directly.
