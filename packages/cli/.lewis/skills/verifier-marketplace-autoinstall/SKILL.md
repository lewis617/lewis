---
name: verifier-marketplace-autoinstall
description: Isolated end-to-end recipe for CLI startup + background marketplace plugin auto-install/notification using a temp HOME, fake slow/failing git wrapper, and Python pty TUI driver
---

# Verifier: marketplace background auto-install (CLI, isolated)

Verified 2027-01-02 on the marketplace-pull-startup worktree. Nothing touches the
real ~/.lewis or network: every run uses a throwaway HOME/workdir and a local git
fixture.

## Recipe

1. **Build the bundle first** — `bin/lewis.js` imports `packages/cli/dist/bundle/lewis.mjs`:
   `pnpm -F @lewis617/lewis build`.
2. **Fixture** (`mktemp -d /tmp/verify-autoinstall-XXXXXX`):
   - `$BASE/home/.lewis/settings.json`: a marketplace pointing at a git source
     (`source: "git", url: "https://example.invalid/demo-marketplace.git"`) and
     `enabledPlugins: { "test-plugin@official": true }` with no installed registry.
   - `$BASE/marketplace-src`: git repo with
     `.lewis-plugin/marketplace.json` (`{name, owner, plugins:[{name:"test-plugin",source:"./plugins/test-plugin",description}]}`),
     `plugins/test-plugin/.lewis-plugin/plugin.json`, and
     `plugins/test-plugin/skills/hello/SKILL.md` (frontmatter name/description) so the
     loaded plugin is observable as the `/test-plugin:hello` slash command.
   - `$BASE/work`: git repo used as cwd.
   - `$BASE/bin/git` wrapper placed first on PATH: for `$1 = clone`, `sleep 4` then
     exec real `/usr/bin/git clone "$FIXTURE_REPO" "$last"`; other subcommands pass
     through. This makes startup blocking measurable without any network.
3. **Drive with Python pty** (`pty.openpty` + `TIOCSWINSZ` 30x120 + minimal ANSI
   Screen emulator handling CSI A/B/C/D/G/H/f/J/K/m, \r/\n/\b). Strip all
   `LEWIS_*` env; set `HOME=$BASE/home`, `TERM=xterm-256color`,
   `PATH=$BASE/bin:...`, `FIXTURE_REPO=$BASE/marketplace-src`; run
   `node <worktree>/packages/cli/bin/lewis.js` with cwd `$BASE/work`.
4. **Flows worth driving**:
   - Slow clone: first screen `Type your message` must appear in ~0.5s (while git
     clone sleeps 4s), with hint `正在后台安装插件：test-plugin@official…`; later hint
     `已在后台安装并加载插件：test-plugin@official。` appears, and
     `$HOME/.lewis/plugins/installed_plugins.json` + cache dir exist.
   - Second run (same HOME, plugin installed): fast path silent — no background
     install hint; type `/hello` and see `/test-plugin:hello` in the Command Selector
     (proves the plugin actually loaded).
   - Failure probe (fresh HOME, wrapper exits 128 for clone/pull): TUI still opens in
     ~0.5s, stays alive; `cli.log` has `Failed to clone/update marketplace` +
     `Failed to auto-install plugin`; no crash and no installed registry entry.
5. **Gotchas**:
   - Delete `$BASE/home/.lewis/plugins` and `logs` before reusing the same BASE for
     another flow; old marketplace clone short-circuits the git path.
   - Ink incremental redraw leaves stale lines in a minimal screen emulator; assert
     key text presence, not a pristine screen.
   - Quit with \x03 then kill the process group; close the pty master.
