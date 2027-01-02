# Lewis

Personal, local-first AI coding CLI, derived from the MIT-licensed
Wave Agent project.

## Repository layout

- `packages/cli` — the `@lewis617/lewis` CLI published to npm. Exposes
  `@lewis617/lewis/host` for host processes (the desktop app drives a local
  `lewis --daemon` session over its socket). See
  [packages/cli/README.md](./packages/cli/README.md) for installation,
  usage, and configuration.
- `packages/feishu` — private `@lewis617/feishu-bridge` workspace package
  (Feishu bridge for lewis daemon sessions); not published to npm. See
  [packages/feishu/README.md](./packages/feishu/README.md).
- `packages/desktop` — private `@lewis617/lewis-desktop` Electron desktop
  shell: main process + local lewis daemon transport + the webview host page.
  See [packages/desktop/README.md](./packages/desktop/README.md).
- `packages/webview` — private `@lewis617/lewis-webview` React IIFE bundle
  (chat / terminal / editor chunks + CSS themes) consumed by the desktop shell.
  Its `dist/` and `theme/` are inlined into `packages/desktop/webview` by
  `sync:webview`.

## Quick start (from source)

```bash
pnpm install
pnpm build
node packages/cli/bin/lewis.js --help
```

Configure Lewis with `LEWIS_API_KEY`, `LEWIS_BASE_URL`, and `LEWIS_MODEL`
(or `~/.lewis/settings.json`); see the
[CLI README](./packages/cli/README.md#configuration) for details.

## Desktop app

Daily local usage is to build and install over the local app, then launch it
from the OS (Spotlight / `/Applications` on macOS, Start menu on Windows):

```bash
pnpm desktop:install
```

`desktop:install` runs the full desktop build in dependency order (`build:desktop`:
CLI bundle/types → webview bundle → desktop bundle + synced `webview/` host
page), packages with `electron-builder --dir`, and overwrites the installed app:
on macOS it rsyncs `packages/desktop/release/mac-arm64/Lewis.app` to
`/Applications/Lewis.app` (safe while Lewis is running); on Windows it copies
`packages/desktop/release/win-unpacked` over `%LOCALAPPDATA%\Programs\Lewis`
(or `LEWIS_INSTALL_DIR`, or the NSIS InstallLocation from the registry) — quit
Lewis first on Windows. On a clean machine with no existing install it creates
the default directory; the NSIS installer is only needed for the Start menu
shortcut and uninstall entry.

`run` is only for temporary debugging:

```bash
pnpm build:desktop
pnpm --filter @lewis617/lewis-desktop run
```

`dist` is the release path for installers: `pnpm --filter
@lewis617/lewis-desktop dist` builds unsigned dmg + zip (macOS arm64) and an
NSIS installer (Windows) into `packages/desktop/release/`. `packages/desktop`
has no signing, no notarization and no auto-updater. The CLI is not copied into
the app bundle: the packaged app connects to an already-running daemon or
spawns the CLI named by `LEWIS_CLI_PATH` (repo-layout paths only resolve in
dev).

The local app and installers are unsigned. On first open on macOS,
right-click the app → Open (or clear quarantine with `xattr -dr
com.apple.quarantine /Applications/Lewis.app`); on Windows, if SmartScreen
warns, choose "More info" → "Run anyway". See
[packages/desktop/README.md](./packages/desktop/README.md#packaging) for the
full path/config notes.

## CI

Two GitHub Actions workflows gate PRs to `main`. Both filter inside the job
(`dorny/paths-filter`), never on the trigger, so a doc-only PR still reports
every required check run green instead of leaving one stuck on "Expected".

- `.github/workflows/ci.yml` (Linux):
  - `check` (2 shards) — install, `pnpm build` (CLI bundle), CLI vitest suite.
  - `check-extras` — builds CLI + webview + desktop, then runs type-check and
    lint for `cli`, `feishu`, `webview`, `desktop` and the test suites of
    `desktop`, `webview`, `feishu` (including the desktop branding/packaging
    guard over the generated `webview/index.html` and built `dist/`).
- `.github/workflows/ci-windows.yml` (Windows):
  - `check-windows` (2 shards) — CLI build + CLI vitest suite only; the other
    packages' tests are Linux-gated.

The branch ruleset requires five checks: `check (1)`, `check (2)`,
`check-extras`, `check-windows (1)`, `check-windows (2)`, and only allows
squash/rebase merges.

## Publishing

The CLI is published from its workspace package:

```bash
pnpm --filter @lewis617/lewis publish
```

## License

MIT — see [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
