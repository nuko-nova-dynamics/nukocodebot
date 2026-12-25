import type { DesktopBridge } from "@t3tools/contracts/ipc";

type GlassWindowBridge = Pick<DesktopBridge, "setGlassWindow">;
type MaterialRoot = Pick<HTMLElement, "dataset">;

const materialListeners = new Set<() => void>();

/** Whether the page sits on the Mac app's native vibrancy (index.html's boot script or the sync). */
export function hasNativeVibrancy(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.dataset.windowMaterial === "vibrancy"
  );
}

export function subscribeNativeVibrancy(listener: () => void): () => void {
  materialListeners.add(listener);
  return () => materialListeners.delete(listener);
}

function markVibrancy(root: MaterialRoot, vibrancy: boolean): void {
  if ((root.dataset.windowMaterial === "vibrancy") === vibrancy) return;
  if (vibrancy) root.dataset.windowMaterial = "vibrancy";
  else delete root.dataset.windowMaterial;
  for (const listener of materialListeners) listener();
}

/**
 * Asks the Mac app for native vibrancy while Glass is active and marks the root
 * `data-window-material="vibrancy"` once the window has it. Leaving Glass drops the mark first, so
 * the page turns opaque before the window does.
 */
export function createGlassWindowMaterialSync() {
  let requested: boolean | null = null;
  let generation = 0;

  return (bridge: GlassWindowBridge | undefined, root: MaterialRoot, glass: boolean): void => {
    if (!glass) markVibrancy(root, false);
    if (typeof bridge?.setGlassWindow !== "function") {
      markVibrancy(root, false);
      return;
    }
    if (requested === glass) return;
    requested = glass;
    generation += 1;
    const request = generation;
    void bridge.setGlassWindow(glass).then(
      (material) => {
        if (request !== generation) return;
        markVibrancy(root, glass && material === "vibrancy");
      },
      () => {
        if (request !== generation) return;
        // Ask again on the next sync; until then the page stays opaque.
        requested = null;
        markVibrancy(root, false);
      },
    );
  };
}

export const syncGlassWindowMaterial = createGlassWindowMaterialSync();
