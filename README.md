# Lewis

Personal, local-first AI coding CLI, derived from the MIT-licensed
Wave Agent project.

## Repository layout

- `packages/lewis` — the `@lewis617/lewis` CLI published to npm. See
  [packages/lewis/README.md](./packages/lewis/README.md) for installation,
  usage, and configuration.
- `packages/feishu` — private `@lewis617/feishu-bridge` workspace package
  (Feishu bridge for lewis daemon sessions); not published to npm. See
  [packages/feishu/README.md](./packages/feishu/README.md).

## Quick start (from source)

```bash
pnpm install
pnpm build
node packages/lewis/bin/lewis.js --help
```

Configure Lewis with `LEWIS_API_KEY`, `LEWIS_BASE_URL`, and `LEWIS_MODEL`
(or `~/.lewis/settings.json`); see the
[CLI README](./packages/lewis/README.md#configuration) for details.

## Publishing

The CLI is published from its workspace package:

```bash
pnpm --filter @lewis617/lewis publish
```

## License

MIT — see [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
