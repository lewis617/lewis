# Lewis

Personal, local-first AI coding CLI, derived from the MIT-licensed
Wave Agent project.

## Repository layout

- `packages/cli` — the `@lewis617/lewis` CLI published to npm. See
  [packages/cli/README.md](./packages/cli/README.md) for installation,
  usage, and configuration.
- `packages/feishu` — private `@lewis617/feishu-bridge` workspace package
  (Feishu bridge for lewis daemon sessions); not published to npm. See
  [packages/feishu/README.md](./packages/feishu/README.md).
- `packages/desktop` — private `@lewis617/lewis-desktop` Electron desktop
  shell (S1: main process + local lewis daemon transport; webview UI lands in
  S2). See [packages/desktop/README.md](./packages/desktop/README.md).

## Quick start (from source)

```bash
pnpm install
pnpm build
node packages/cli/bin/lewis.js --help
```

Configure Lewis with `LEWIS_API_KEY`, `LEWIS_BASE_URL`, and `LEWIS_MODEL`
(or `~/.lewis/settings.json`); see the
[CLI README](./packages/cli/README.md#configuration) for details.

## Publishing

The CLI is published from its workspace package:

```bash
pnpm --filter @lewis617/lewis publish
```

## License

MIT — see [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
