import { describe, expect, it } from "vite-plus/test";

import { syncDocumentWindowMaterial } from "./windowMaterial";

function makeRoot(dataset: Record<string, string> = {}) {
  return { dataset: dataset as DOMStringMap };
}

describe("syncDocumentWindowMaterial", () => {
  it("marks the page when the desktop window has vibrancy", () => {
    const root = makeRoot();
    syncDocumentWindowMaterial({ windowMaterial: "vibrancy" }, root);
    expect(root.dataset.windowMaterial).toBe("vibrancy");
  });

  it("leaves the page unmarked for opaque windows, older desktop builds, and browsers", () => {
    for (const bridge of [{ windowMaterial: "opaque" as const }, {}, undefined]) {
      const root = makeRoot({ windowMaterial: "vibrancy" });
      syncDocumentWindowMaterial(bridge, root);
      expect(root.dataset.windowMaterial).toBeUndefined();
    }
  });
});
