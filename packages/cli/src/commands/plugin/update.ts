import { PluginCore } from "../../core/index.js";

export async function updatePluginCommand(argv: { plugin: string }) {
  const pluginCore = new PluginCore(process.cwd());

  try {
    const updated = await pluginCore.updatePlugin(argv.plugin);
    console.log(
      `Successfully updated plugin: ${updated.name} v${updated.version} from ${updated.marketplace}`,
    );
    console.log(`Cache path: ${updated.cachePath}`);
    const dependencyStatus = updated.dependencyStatus;
    if (dependencyStatus && dependencyStatus.status !== "installed") {
      console.log(
        `Dependencies not installed: ${dependencyStatus.reason ?? dependencyStatus.status}`,
      );
    }

    process.exit(0);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to update plugin: ${message}`);
    process.exit(1);
  }
}
