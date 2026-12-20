/**
 * Desktop platform helpers.
 *
 * The Electron main process hides the system title bar on darwin only
 * (`titleBarStyle: "hidden"`, spec「macOS 隐藏标题栏」); the webview then has to
 * reserve a window-drag region / traffic-light clearance that Windows/Linux
 * never need. The preload exposes `lewisPlatform` (process.platform), so this is
 * exact rather than UA sniffing.
 */
export const isMacHiddenTitlebar = (): boolean =>
  typeof window !== "undefined" &&
  window.lewisHostType === "desktop" &&
  window.lewisPlatform === "darwin";

/**
 * True inside the Electron desktop host. The desktop host is the single owner of
 * the `[data-host="desktop"]` layer in `host-desktop.css` (see `src/index.tsx`),
 * which is where the desktop-only visual affordances live — including the focus
 * rings that make newly focusable scroll regions discoverable.
 */
export const isDesktopHost = (): boolean =>
  typeof window !== "undefined" && window.lewisHostType === "desktop";
