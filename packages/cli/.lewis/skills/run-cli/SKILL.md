---
name: run-cli
description: Build, run, start, and drive the Lewis CLI (the Ink terminal UI). Use when asked to start the lewis CLI, build it, type into it, open a slash command such as /diff, take a screenshot of its TUI, or test the terminal app end to end.
---

Lewis CLI is an Ink (React for terminals) TUI. `bin/lewis.js` loads the
esbuild single-file bundle `dist/bundle/lewis.mjs` (built by
`scripts/bundle.mjs`), which renders the chat interface from
`src/components/`. It is driven through a tmux-backed harness —
`.lewis/skills/run-cli/driver.mjs` — which starts the CLI inside a detached
tmux session, feeds keys with `tmux send-keys`, reads the screen with
`tmux capture-pane`, and rasterizes that screen into a PNG through a
headless Chromium/Edge (ANSI → HTML → screenshot). No display, no
screen-recording permission, no Playwright.

All paths below are relative to `packages/cli/`.

## Prerequisites

Node 22+ (verified on v26.13.1), pnpm (v12.18.0), and tmux (verified on
3.6a, `/opt/homebrew/bin/tmux`). `shot` also needs a Chromium-based
browser to produce the PNG — Edge or Chrome in `/Applications`, or any
path in `LEWIS_SHOT_BROWSER` / `CHROME_PATH`; without one `shot` still
writes the raw `.ansi` capture and prints its path.

## Setup

From the repo root:

```bash
pnpm install --offline --frozen-lockfile
```

## Build

From `packages/cli/` (or `pnpm -F @lewis617/lewis build` from the repo
root) — bundles the CLI to `dist/bundle/lewis.mjs` (3.9 MB) plus the host
entrypoints, in about 1.5s:

```bash
pnpm build
```

The driver does **not** rebuild. After touching `src/`, re-run this before
driving again.

## Run (agent path)

From `packages/cli/`:

```bash
FIX=$(node .lewis/skills/run-cli/driver.mjs fixture)
node .lewis/skills/run-cli/driver.mjs launch --dir "$FIX" --size 120x30
node .lewis/skills/run-cli/driver.mjs type '/diff'
node .lewis/skills/run-cli/driver.mjs send Enter
node .lewis/skills/run-cli/driver.mjs wait 'files changed' 5000
node .lewis/skills/run-cli/driver.mjs shot /tmp/lewis-cli-shot.png
node .lewis/skills/run-cli/driver.mjs send Down
node .lewis/skills/run-cli/driver.mjs send Enter
node .lewis/skills/run-cli/driver.mjs wait 'Esc back' 5000
node .lewis/skills/run-cli/driver.mjs shot /tmp/lewis-cli-detail.png
node .lewis/skills/run-cli/driver.mjs send Escape
node .lewis/skills/run-cli/driver.mjs wait 'files changed' 5000
node .lewis/skills/run-cli/driver.mjs quit
```

`launch` checks the build, starts the CLI in a detached tmux session
`lewis-cli` (default dir `$PWD`, default size 120x40), waits for the
composer (`Type your message`) and prints
`{ session, dir, size, fromSource, ready: true }`. Every other command is a
short-lived process that attaches to that same session; state lives in
`$TMPDIR/lewis-cli-driver.json`. `wait` echoes the screen it matched.

| command | what it does |
|---|---|
| `launch [--dir <p>] [--size 120x40] [--session <n>] [--from-source] [--args "<cli args>"] [--env K=V ...] [--no-wait]` | build check + start the TUI in tmux (kills any previous session of the same name) |
| `wait <text> [ms]` | poll the visible screen until it contains `<text>` (prefix `re:` for a regex); default 20s |
| `type <text>` | type literal text into the CLI (`tmux send-keys -l`) — e.g. a slash command |
| `send <key> [key...]` | press named keys: `Enter Escape Tab BTab Up Down Left Right Home End PPage NPage C-c C-d C-l C-a C-e C-u C-k C-r` |
| `capture [--ansi]` | print the current screen as plain text, or with its SGR color escapes |
| `shot [out.png]` | save a PNG (default `$TMPDIR/lewis-cli-shot.png`) plus `<out>.ansi` and `<out>.html` beside it; prints `{ png, ansi, html, cols, rows }` |
| `fixture` | create a scratch git repo (`$TMPDIR/lewis-cli-fixture`) with a modified `README.md` and an untracked `notes.txt`; prints its path |
| `status` | session, whether the CLI is still `running`, pane size, dir |
| `quit` | kill the tmux session |
| `help` | command list |

Screenshots go wherever you pass to `shot`. The PNG is sized to the tmux
pane in characters: 15px Menlo at 22px line-height, 20px padding, device
scale 2 — a 120x30 pane becomes a 2276x1400 PNG of the TUI.

To open something other than `/diff`, type the command and press Enter;
`wait` accepts a regex when the text has variable numbers in it:

```bash
node .lewis/skills/run-cli/driver.mjs wait 're:[0-9]+ files changed' 5000
```

## Run (human path)

```bash
pnpm lewis
```

In a real terminal that boots the TypeScript sources through `tsx`
(`tsx --tsconfig tsconfig.json src/index.ts`, a few seconds); for the
built bundle use `node bin/lewis.js` (needs `pnpm build` first). `Ctrl-C`
quits. The CLI starts with no API key — the header, composer, and local
slash commands all work; only sending a message to the model needs one
(`LEWIS_API_KEY` / `LEWIS_BASE_URL` / `LEWIS_MODEL`, or
`~/.lewis/settings.json`).

## Test

From `packages/cli/` — the unit and integration tests for the `/diff`
overlay (`sessionDiff`, `DiffManager`) as examples:

```bash
pnpm test tests/utils/sessionDiff.test.ts
pnpm test tests/components/DiffManager.integration.test.tsx
```

Plain `pnpm test` runs the full vitest suite. TUI tests use
`tests/helpers/inkHarness.ts` (`render(tree, {columns, rows})`, `settle()`,
`lastFrame()`) — no terminal involved, so they are the fast check before
driving the real app.

## Gotchas

- **No API key or login is needed to render the UI.** Launching with a
  throwaway `HOME` still paints the same header, cwd, composer, and mode
  line.
- **tmux keeps the pane after the process exits** (`remain-on-exit on`),
  so `capture`/`shot` can still read the final frame and `has-session`
  stays true. That is why `status` reports `running`, not `alive`: after
  `send C-c` it prints `"running": false` while the last screen is still
  capturable. `quit` drops the session.
- **Anything that is not a recognised slash command is sent to the model**
  when you press Enter. A typo such as `\x2fdiff` instead of `/diff` becomes
  a real chat turn (it costs a model call and scrolls the composer away), so
  always type the literal `/command` and check the screen with `capture`
  before pressing Enter.
- **`wait` only sees the visible screen** — text scrolled off the top is
  gone, so match on something near the bottom (a composer hint, a footer).
- **Untracked files in `/diff` have no `@@` hunk** (a new file renders just
  `+brand new file`), so do not wait on `@@` after opening `notes.txt`.
- **`--from-source` is several seconds slower.** It runs the TS sources
  through `tsx` instead of `dist/bundle/lewis.mjs`, and is the way to drive
  uncommitted changes without rebuilding. The default launch dies with a
  build hint if the bundle is missing.
- **`--dir` should be a git repo for `/diff`.** A non-repo renders a
  `Not a git repository` panel instead of a file list; `fixture` makes a
  scratch repo with one modified and one untracked file.
- **The size you see is the tmux pane, not your terminal.** `--size` sets
  it at launch; `shot` reads the real pane size back from tmux
  (`#{pane_width}x#{pane_height}`) so the image matches what was captured.
- **`capture --ansi` is SGR-only.** `tmux capture-pane -e` emits color runs
  (`\x1b[36m`, `\x1b[0;2m`, `40-47`/`100-107` backgrounds), not cursor
  addressing; the driver's ANSI→HTML renderer relies on that.

## Troubleshooting

- **`driver: launch: dist/bundle/lewis.mjs is missing - build it first: pnpm -F @lewis617/lewis build (or pass --from-source)`**:
  run `pnpm build` in `packages/cli/`, or add `--from-source`.
- **`driver: tmux is not installed (macOS: brew install tmux, Ubuntu: apt-get install -y tmux)`**:
  install tmux — the whole harness is built on it.
- **`driver: launch: the CLI never printed "Type your message" in 30s. Screen: ...`**:
  the app crashed or is showing a different first screen (e.g. a startup
  error, or `--args` opened a mode that does not render the composer). Read
  the printed screen, or `--from-source` to surface a bundle/build issue.
- **`driver: wait: "<text>" did not appear within Nms. Screen: ...`**:
  the key press did not reach the intended view. The screen dump shows what
  the TUI actually rendered — check for a wrong wait string (see Gotchas)
  or send the key again.
- **`driver: shot: the pane is empty - is the CLI running? (driver.mjs status)`**:
  nothing has painted yet or the session is gone; `launch` first, then
  `wait` on a concrete string.
- **`driver: send: unknown key "..."`**: only the names in `KEYS` are
  accepted; use `type` for literal text.
- **`no headless browser found (set LEWIS_SHOT_BROWSER); wrote <out>.ansi only`**:
  no Edge/Chrome/Chromium on this machine; install one or point
  `LEWIS_SHOT_BROWSER` at any Chromium-based binary.
- **`driver: <browser> failed: ...`**: the headless screenshot exited
  non-zero; re-run the same command, and check that the HTML file named in
  the previous `shot` output exists.
