/**
 * Browser-safe subset of the host surface.
 *
 * The webview bundle runs in a sandboxed renderer and must only share pure
 * types and constants with the CLI. The main `./host` entry also exports Node
 * helpers (daemon transport, hidden subprocess wrappers), so bundling it for a
 * browser fails on `node:*` imports. Package exports route the `browser`
 * condition to this constants-only entry while Node hosts keep the full one.
 */
export * from "../core/constants/index.js";
