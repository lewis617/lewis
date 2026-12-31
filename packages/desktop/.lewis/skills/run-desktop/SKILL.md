---
name: run-desktop
description: Build, run, start, and drive the Lewis desktop app (Electron). Use when asked to start the desktop app, open Lewis, build it, take a screenshot of its UI, or click/type in the running app.
---

Lewis desktop is an Electron app (main process in `src/main/`, bundled to
`dist/main/index.cjs`) that hosts the React chat webview generated into
`webview/index.html`. It is driven through a custom CDP driver —
`.lewis/skills/run-desktop/driver.mjs` — which spawns Electron with
`--remote-debugging-port=9333`, talks to the renderer over the Chrome
DevTools Protocol using Node's built-in `WebSocket` (no Playwright, no
xvfb, no screen-recording permission), and can eval JS, click, type, and
save real screenshots to disk.

All paths below are relative to `packages/desktop/`. Commands that start
with `pnpm run` are run from the repo root unless marked otherwise.

## Prerequisites

Node 22+ (global `WebSocket` — verified on v26.13.1), pnpm, and a macOS
session with a display. There are no extra system packages to install: the
app runs on the local machine with Electron already in the store, and the
driver uses Electron's own bundled Chromium over CDP.

## Setup

```bash
pnpm install --offline --frozen-lockfile
```

## Build

From the repo root — builds the CLI, the webview bundle, and the desktop
main/preload bundle, and regenerates `webview/index.html`:

```bash
pnpm run build:desktop
```

The driver does **not** rebuild. After touching `src/` or
`packages/webview/`, re-run this before driving again.

## Run (agent path)

From `packages/desktop/`:

```bash
node .lewis/skills/run-desktop/driver.mjs launch
node .lewis/skills/run-desktop/driver.mjs wait '.message-input' 30000
node .lewis/skills/run-desktop/driver.mjs eval 'JSON.stringify({theme: document.documentElement.dataset.theme, title: document.title})'
node .lewis/skills/run-desktop/driver.mjs shot /tmp/lewis-shot.png
```

`launch` checks the build artifacts, spawns Electron detached with
`--no-sandbox --remote-debugging-port=9333`, waits for the
`webview/index.html` page target and a mounted `#root`, and prints
`{ pid, port, url, title, rootChildren, log }`. Every other command is a
short-lived process that reconnects to the same running app; state lives in
`$TMPDIR/lewis-desktop-driver.json`.

| command | what it does |
|---|---|
| `launch` | build check + spawn Electron with the debug port (reuses a live driver instance) |
| `eval '<js>'` | evaluate in the webview renderer, print the value (JSON for objects) |
| `eval -` | same, but read the JS from stdin — use for multi-line or backtick-heavy code |
| `wait '<css>' [ms]` | poll until an element exists (default 20s) |
| `click '<css>'` | scroll into view and `.click()` |
| `type '<css>' '<text>'` | focus the element and `Input.insertText` the text |
| `key Enter\|Escape\|Tab` | dispatch a key press |
| `shot [out.png]` | CDP screenshot of the window contents (default `$TMPDIR/lewis-shot.png`) |
| `status` | recorded pid/port and the open page targets |
| `targets` | raw CDP targets with websocket URLs |
| `quit` | SIGTERM (then SIGKILL) the process group and clear the state file |
| `help` | command list |

Screenshots go wherever you pass to `shot` (e.g. `/tmp/lewis-shot.png`) —
they are 1280x840 @ dpr 2 = 2560x1680 PNGs of the renderer, i.e. the whole
chat UI. App logs stay at `~/.lewis/logs/desktop.log`; the driver's captured
child stdout/stderr is at `$TMPDIR/lewis-desktop-driver.log`.

Example: open the model picker and read a computed style —

```bash
node .lewis/skills/run-desktop/driver.mjs click '.model-picker-trigger'
node .lewis/skills/run-desktop/driver.mjs wait '.model-picker-menu' 5000
node .lewis/skills/run-desktop/driver.mjs eval 'getComputedStyle(document.querySelector(".model-picker-vision")).color'
node .lewis/skills/run-desktop/driver.mjs shot /tmp/lewis-picker.png
node .lewis/skills/run-desktop/driver.mjs key Escape
```

Stop it when done:

```bash
node .lewis/skills/run-desktop/driver.mjs quit
```

## Run (human path)

```bash
pnpm run build:desktop
cd packages/desktop && node scripts/dev.mjs   # -> opens the "Lewis" window; Ctrl-C only kills the wrapper
```

## Test

From `packages/desktop/`:

```bash
pnpm test tests/brandingGuard.test.ts
```

Plain `pnpm test` runs the full vitest suite in `tests/`.

## Gotchas

- **`screencapture` is blocked** by the sandbox ("could not create image
  from display"), so there is no way to screenshot the Dock or the native
  window frame. `shot` uses CDP `Page.captureScreenshot`, which only needs
  the debug port — it captures the whole chat UI. The app icon itself is
  verified by rasterizing `assets/icon.svg` (headless Chrome works; ImageMagick's
  built-in MSVG does not render SVG gradients).
- **Single instance lock** — `app.requestSingleInstanceLock()` in
  `src/main/index.ts` means a second `electron .` just focuses the first
  window and exits without binding `--remote-debugging-port`. The driver
  handles the recorded instance: if the pid is alive but the port does not
  answer (a dying app, e.g. right after `pkill`), it prints `pid N is alive
  but not answering on port 9333 — restarting it` and respawns. For an
  app started some other way (e.g. `scripts/dev.mjs`), kill it yourself:
  `pkill -f 'electron/dist/Electron.app/Contents/MacOS/Electron'` — that
  pattern also matches the daemon, and the next `launch` starts a fresh one.
- **`Ctrl-C` on `scripts/dev.mjs` only kills the wrapper** — Electron is a
  child of it and keeps running with the window open. Kill the Electron pid,
  not the wrapper.
- **`quit` does not clean up everything** — the daemon stays up, and one
  orphaned `Electron Helper` process can be left behind. Neither blocks a
  subsequent `launch` (verified: `launch` right after `quit` paints the UI).
- **The daemon outlives the app.** `packages/cli/bin/lewis.js --daemon` runs
  detached and listens on `~/.lewis/daemon.sock`; `quit` does not stop it and
  the next `launch` reattaches to the same daemon (that is why the UI paints
  immediately with your models/workspaces).
- **The composer is a contenteditable div, not a textarea.** `type` into
  `.message-input` (`div.message-input.content-editable-input`, placeholder
  `/快捷指令，@添加上下文...`). `type 'textarea' ...` fails with
  `no element matches textarea`.
- **`--no-sandbox` is required** (same flag `scripts/dev.mjs` passes); the
  driver always passes it.
- **Dev dock icon** comes from `app.dock?.setIcon(...assets/icon.png)` in
  `src/main/index.ts` when `!app.isPackaged`; dev user data lives in
  `~/Library/Application Support/lewis-desktop-dev`. The icon is re-read on
  every launch, so a rebuilt `assets/icon.png` shows up after a restart.
- **Backticks in JS expressions get eaten by zsh** when the expression sits
  inside double quotes. Either single-quote it or pipe it through `eval -`
  with a heredoc.
- **`#root` mounts before the daemon handshake finishes** — `launch` waits for
  `rootChildren > 0`, but if the sidebar looks empty, `wait` on a concrete
  selector such as `.message-input` before screenshotting.

## Troubleshooting

- **`driver error: missing dist/main/index.cjs — build first: pnpm run build:desktop`**:
  the desktop bundle has not been built in this worktree. Run
  `pnpm run build:desktop` from the repo root.
- **`driver error: no webview page target on port 9333 ... see
  $TMPDIR/lewis-desktop-driver.log`**: another Electron instance holds the
  single-instance lock, or the app crashed on boot. Read the log; kill the
  stray Electron and `launch` again.
- **`driver error: no element matches <selector>`**: wrong selector or the UI
  has not painted yet. Dump the current DOM with
  `eval 'document.body.innerText.slice(0, 500)'` and retry after `wait`.
- **`CDP websocket failed`**: the app quit between target discovery and
  connect (usually a crash). Check `$TMPDIR/lewis-desktop-driver.log` and
  `~/.lewis/logs/desktop.log`.
