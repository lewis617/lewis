import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Whether [requireFn] can see a package directory called [name] on disk.
 *
 * ## Why an optional dependency is checked before it is required
 *
 * Probing an *absent* package with `require` is not free: Node can record the
 * miss (keyed by the `package.json` path it went looking for) for the rest of
 * the process. Optional native dependencies are therefore checked on disk before
 * being required.
 *
 * The candidate list is the resolver's own (`require.resolve.paths`), computed
 * without touching the filesystem or any package.json, so the check agrees with
 * what `require` would do: a package that is genuinely resolvable is never
 * skipped. A require function that cannot report its paths (test doubles) is not
 * gated — it never had a poisonable candidate list either.
 */
export function isPackageOnDisk(requireFn: NodeRequire, name: string): boolean {
  const dirs = requireFn.resolve?.paths?.(name);
  if (!dirs) return true;
  return dirs.some((dir) => fs.existsSync(path.join(dir, name)));
}
