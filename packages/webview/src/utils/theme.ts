/**
 * Dark theme detection.
 * - The desktop preload sets <html data-theme="dark|light">.
 * - Legacy theme classes on <body> (vscode-dark / vscode-light /
 *   vscode-high-contrast(-light)) are still checked first, for
 *   backwards compatibility with older shells.
 */
export const isDarkTheme = (): boolean => {
  const bodyClass = document.body?.classList;
  if (
    bodyClass?.contains("vscode-dark") ||
    bodyClass?.contains("vscode-high-contrast")
  ) {
    return true;
  }
  if (
    bodyClass?.contains("vscode-light") ||
    bodyClass?.contains("vscode-high-contrast-light")
  ) {
    return false;
  }
  return document.documentElement.getAttribute("data-theme") === "dark";
};
