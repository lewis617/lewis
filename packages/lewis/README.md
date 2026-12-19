# Lewis

Personal, local-first AI coding CLI, derived from the MIT-licensed
Wave Agent project.

## Install (from source)

From the repository root:

```bash
pnpm install
pnpm build
node packages/lewis/bin/lewis.js --help
```

Within `packages/lewis`, run `pnpm build` and then `node bin/lewis.js --help`.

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

## License

MIT — see [LICENSE](./LICENSE) and [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).
