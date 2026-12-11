import type { DesktopBridge } from "@t3tools/contracts";

/**
 * Marks the page when the desktop window behind it is see-through, so styles under
 * `html[data-window-material="vibrancy"]` can let it show. Older desktop builds and browsers
 * report nothing and keep the opaque page.
 */
export function syncDocumentWindowMaterial(
  bridge: Pick<DesktopBridge, "windowMaterial"> | undefined,
  root: Pick<HTMLElement, "dataset">,
): void {
  if (bridge?.windowMaterial === "vibrancy") {
    root.dataset.windowMaterial = "vibrancy";
  } else {
    delete root.dataset.windowMaterial;
  }
}
