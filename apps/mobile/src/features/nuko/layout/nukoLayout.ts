import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_NUKO_LAYOUT, type NukoLayout } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../../state/preferences";
import { useAtomCommand } from "../../../state/use-atom-command";

export type NukoHomeMode = "bots" | "threads";

export interface NukoHomeModeState {
  readonly mode: NukoHomeMode;
  readonly setMode: (mode: NukoHomeMode) => void;
}

/**
 * The app's layout on this phone, the same setting as web's Settings, Appearance, Layout: Classic
 * (Bots above the threads in one list) or Bots first ("conversations"), which opens on the Bots
 * with a Bots | Threads switch. Saved per device, as on web; Classic until the user picks.
 */
export function useNukoLayout() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const stored = AsyncResult.isSuccess(preferences) ? preferences.value : undefined;
  return {
    ready: stored !== undefined,
    layout: stored?.nukoLayout ?? DEFAULT_NUKO_LAYOUT,
    setLayout: (layout: NukoLayout) => void save({ nukoLayout: layout }),
    mode: stored?.nukoHomeMode ?? "bots",
    setMode: (mode: NukoHomeMode) => void save({ nukoHomeMode: mode }),
  };
}

/** The home's Bots | Threads switch, or null in the Classic layout. */
export function useNukoHomeMode(): NukoHomeModeState | null {
  const { layout, mode, setMode } = useNukoLayout();
  return layout === "conversations" ? { mode, setMode } : null;
}
