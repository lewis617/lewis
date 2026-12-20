/**
 * 插件变更提示的逐字文案。
 * 两条都是中性提示，不占成功 / 失败语义色。
 *
 * `PLUGIN_CHANGE_PENDING_MESSAGE` 是插件变更后、重载之前的那一句一次性提示。
 *
 * 放在 `constants/` 而非 pluginManager：只需要这两行文案的调用方不必把整个
 * agent 运行时——连同会在模块求值期抛错的依赖——一起拉进来。
 */
export const PLUGIN_CHANGE_PENDING_MESSAGE =
  "插件已变更。运行 /reload-plugins 使其生效。";
export const PLUGIN_RELOADED_MESSAGE = "插件已重载。";
