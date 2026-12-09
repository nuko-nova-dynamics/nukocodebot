/** The renderer sends the Bot list for the menu-bar icon on this channel. */
export const NUKO_MENU_BAR_BOTS_CHANNEL = "nuko:set-menu-bar-bots";

/**
 * The menu-bar icon is a macOS feature. `NUKO_MENU_BAR=1` shows it on Linux and Windows too, as a
 * tray icon, for development.
 */
export function nukoMenuBarEnabled(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return platform === "darwin" || env.NUKO_MENU_BAR === "1";
}
