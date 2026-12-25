import type { NukoMenuBarBridge } from "@t3tools/contracts/nuko/menuBar";
import type { IpcRenderer } from "electron";

import { NUKO_MENU_BAR_BOTS_CHANNEL, nukoMenuBarEnabled } from "./menuBarShared.ts";

/** The bridge the renderer reports its Bots through, where the menu-bar icon shows. */
export function nukoMenuBarBridge(ipcRenderer: IpcRenderer): NukoMenuBarBridge | undefined {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Electron exposes the platform and environment in its sandboxed preload process.
  const { platform, env } = process as { platform: NodeJS.Platform; env?: NodeJS.ProcessEnv };
  // CI's preload check runs the bundle with only `process.platform`.
  if (!nukoMenuBarEnabled(platform, env ?? {})) return undefined;
  return { setBots: (bots) => ipcRenderer.invoke(NUKO_MENU_BAR_BOTS_CHANNEL, bots) };
}
