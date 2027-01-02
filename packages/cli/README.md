# Lewis

Personal, local-first AI coding CLI, derived from the MIT-licensed
Wave Agent project.

## Install (from source)

From the repository root:

```bash
pnpm install
pnpm build
node packages/cli/bin/lewis.js --help
```

Within `packages/cli`, run `pnpm build` and then `node bin/lewis.js --help`.

## Configuration

Lewis talks directly to model APIs via API key / base URL configuration:

```bash
export LEWIS_API_KEY=...
export LEWIS_BASE_URL=https://api.anthropic.com/v1   # base URL incl. prefix, e.g. .../hub/v1
export LEWIS_MODEL=claude-sonnet-4-5
lewis
```

Settings live in `~/.lewis/settings.json` (global) and
`<workdir>/.lewis/settings.local.json` (project-local).

### Dynamic API key (`apiKeyHelper`)

If your gateway issues short-lived tokens, let a command mint them instead of
writing a static key into the environment:

```json
{
  "apiKeyHelper": "/path/to/print-api-key.sh"
}
```

The command's stdout (trimmed) is used as the token, sent as
`Authorization: Bearer <token>` — and `x-api-key` as well for the Messages
protocol. Lewis runs it through the session shell with a 30-second timeout and
caches the result for 5 minutes; `LEWIS_API_KEY_HELPER_TTL_MS` overrides the
TTL in milliseconds. When the TTL expires the stale token is still returned
while one background refresh runs; a 401 clears the cache and retries the
request once. An explicitly passed `apiKey` wins over the helper, which wins
over `LEWIS_API_KEY`. Like `otelHeadersHelper`, the key is read **only** from
the user layer (`~/.lewis/settings.json`) — a project's settings file cannot
name a command that runs on this machine.

### Terminal notifications

The interactive TUI notifies you when a turn finishes, when a permission
confirmation is queued, and when `AskUserQuestion` waits for an answer. Pick the
channel with `preferredNotifChannel` in `~/.lewis/settings.json`:

| value                    | what it does                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `auto` (default)         | reads the terminal: iTerm2 / WezTerm → OSC 9, Windows Terminal / Konsole / VTE → OSC 777, anything else → BEL |
| `iterm2`                 | OSC 9 only                                                                                                    |
| `iterm2_with_bell`       | OSC 9, then one bell                                                                                          |
| `terminal_bell`          | one bell                                                                                                      |
| `notifications_disabled` | nothing                                                                                                       |

Notifications are skipped in `-p` / `--print` and `--daemon` runs, and when stdout
is not a TTY. A turn you interrupt (Ctrl+C) never notifies.

If you want your own wording, a sound, or one channel per event, skip the key and
wire two hooks instead — no code needed:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "command": "printf '\\033]9;lewis: 本轮已完成\\007' > /dev/tty" }
        ]
      }
    ],
    "PermissionRequest": [
      {
        "hooks": [
          { "command": "printf '\\033]9;lewis: 需要你确认\\007' > /dev/tty" }
        ]
      }
    ]
  }
}
```

The double backslash is JSON's: the shell ends up with `printf '\033]9;…\007'`,
which writes ESC ] 9 ; … BEL to the terminal. The sequence goes to `/dev/tty`,
never to stdout — a hook's stdout is its JSON response channel. For a terminal that
speaks OSC 777 (Konsole / gnome-terminal / Windows Terminal) use
`\033]777;notify;lewis;本轮已完成\007` instead.

### Terminal title

The interactive TUI sets the terminal tab / window title with OSC 0
(`ESC ] 0 ; <title> BEL`, ST-terminated on kitty), the same mechanism Claude Code
uses. The title is `<mark> <title>`:

- **Mark**: `✳` while idle; `◐` / `◑` alternate every 960 ms while a turn is
  running (the marks Claude Code 2.1.337 uses). The animation pauses in
  tmux / screen / zellij (`TMUX` / `STY` / `ZELLIJ`, keeping `✳`, same as
  Claude Code), while a confirmation or the `/btw` overlay is open, and when
  `prefersReducedMotion` is on.
- **Title**: the session's `/rename` title (unless `terminalTitleFromRename` is
  `false`), else the conversation topic (first real user message, truncated to
  30 characters), else `lewis`.
- **Cleanup**: quitting (normal exit, Ctrl+C, signal) clears the title
  (`ESC ] 0 ; BEL`), with a `process.on("exit")` fallback. On Windows the CLI also
  sets `process.title` for classic conhost and writes OSC 0 in VT terminals
  (Windows Terminal, mintty / Git Bash, VS Code).
- **Off**: nothing is written when stdout is not a TTY, in `-p` / `--print` /
  `--daemon` runs, or when `LEWIS_DISABLE_TERMINAL_TITLE` is truthy
  (`1`/`true`/`yes`/`on`) — disabled also skips the exit clear.

| setting                                          | default | what it does                                             |
| ------------------------------------------------ | ------- | -------------------------------------------------------- |
| `terminalTitleFromRename` (in `settings.json`)   | `true`  | `false` ignores `/rename` titles and uses the topic only |

## License

MIT — see [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
