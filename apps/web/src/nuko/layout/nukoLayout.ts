import { DEFAULT_NUKO_LAYOUT, type NukoLayout } from "@t3tools/contracts/settings";
import { useLayoutEffect } from "react";

import {
  getClientSettings,
  isClientSettingsHydrated,
  useClientSettings,
  useClientSettingsHydrated,
} from "~/hooks/useSettings";

/**
 * A copy of the saved layout on this device, read before client settings hydrate. Client settings
 * load asynchronously, so without it a Conversations user would see the Classic layout flash on
 * every launch.
 */
const NUKO_LAYOUT_MIRROR_KEY = "nuko:layout:v1";

export function parseNukoLayout(value: unknown): NukoLayout {
  return value === "conversations" || value === "classic" ? value : DEFAULT_NUKO_LAYOUT;
}

function readMirroredLayout(): NukoLayout {
  try {
    return parseNukoLayout(localStorage.getItem(NUKO_LAYOUT_MIRROR_KEY));
  } catch {
    return DEFAULT_NUKO_LAYOUT;
  }
}

function writeMirroredLayout(layout: NukoLayout): void {
  try {
    if (layout === DEFAULT_NUKO_LAYOUT) localStorage.removeItem(NUKO_LAYOUT_MIRROR_KEY);
    else localStorage.setItem(NUKO_LAYOUT_MIRROR_KEY, layout);
  } catch {}
}

/** The app's layout: Classic (stock T3 Code) or Conversations. */
function useNukoLayout(): NukoLayout {
  const hydrated = useClientSettingsHydrated();
  const saved = useClientSettings((settings) => settings.nukoLayout);
  return hydrated ? saved : readMirroredLayout();
}

/** Whether the Conversations layout is on: the rail, the Desk and Messages-style Bot chats. */
export function useNukoConversations(): boolean {
  return useNukoLayout() === "conversations";
}

export function nukoConversationsNow(): boolean {
  const layout = isClientSettingsHydrated() ? getClientSettings().nukoLayout : readMirroredLayout();
  return layout === "conversations";
}

/**
 * Marks the root with `data-nuko-layout="conversations"` while that layout is on, so the layout's
 * stylesheets key on it and Classic matches none of them.
 */
function syncNukoLayoutMarker(root: HTMLElement, layout: NukoLayout): void {
  if (layout === "conversations") root.dataset.nukoLayout = layout;
  else delete root.dataset.nukoLayout;
}

/** Keeps the root marker and the device copy in step with the saved layout. Renders nothing. */
export function NukoLayoutRootMarker(): null {
  const hydrated = useClientSettingsHydrated();
  const layout = useNukoLayout();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mirrors the saved layout onto <html> and localStorage before paint, both outside React
  useLayoutEffect(() => {
    syncNukoLayoutMarker(document.documentElement, layout);
    // Before hydration the layout came from the copy itself; only a saved value may replace it.
    if (hydrated) writeMirroredLayout(layout);
  }, [hydrated, layout]);
  return null;
}
