#!/usr/bin/env node
/**
 * electron-builder afterPack hook — ad-hoc re-seal the macOS bundle for local
 * (unsigned) builds, and do nothing else.
 *
 * S1 builds are local-only: no Developer ID signing, no notarization and no
 * auto-update feed/config. electron-builder skips signing entirely with
 * `identity: null`, but its bundle mutation breaks the stock Electron ad-hoc
 * seal, so a local .app needs one `codesign --deep --sign -` pass to launch.
 */
import { execFileSync } from "node:child_process";

export default async function afterPack(context) {
  const { electronPlatformName, appOutDir, packager } = context;
  if (electronPlatformName !== "darwin") return;
  const identity = packager.config?.mac?.identity;
  if (identity != null) return;
  const appPath = `${appOutDir}/${packager.appInfo.productFilename}.app`;
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", appPath], {
    stdio: "inherit",
  });
}
