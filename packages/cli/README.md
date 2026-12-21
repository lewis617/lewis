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

## License

MIT — see [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
