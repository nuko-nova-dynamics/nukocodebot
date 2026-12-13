import { describe, expect, it, vi } from "vite-plus/test";

import type { GlassPicks } from "@t3tools/shared/nukoGlass/glassPresets";

const NEWER: GlassPicks = { preset: "sage", sky: null, accent: null, clarity: 90, blur: 28 };

/** Loads a fresh copy of the theme modules, as a tab opened earlier would hold them. */
async function loadTab() {
  vi.resetModules();
  const themePalette = await import("../../themePalette");
  const glassTheme = await import("./glassTheme");
  const storage = await import("./glassCustomizerStorage");
  const presets = await import("@t3tools/shared/nukoGlass/glassPresets");
  return { ...themePalette, ...glassTheme, ...storage, ...presets };
}

function clearStoredPicks(key: string): Disposable {
  return {
    [Symbol.dispose]: () => {
      localStorage.removeItem(key);
      delete document.documentElement.dataset.nukoGlass;
    },
  };
}

describe("Glass picks saved by another tab", () => {
  it("are kept when an older tab first shows Glass", async () => {
    const tab = await loadTab();
    using _stored = clearStoredPicks(tab.GLASS_CUSTOMIZATION_STORAGE_KEY);
    tab.applyThemePalette("system");
    expect(tab.getGlassPicks().preset).toBe("dusk");

    // Another tab saves newer picks after this one loaded.
    tab.writeStoredGlassPicks(localStorage, NEWER, tab.resolveGlassLook(NEWER));

    tab.applyThemePalette(tab.GLASS_THEME_ID, "light");
    expect(tab.readStoredGlassPicks(localStorage)).toEqual(NEWER);
    expect(tab.getGlassPicks()).toEqual(NEWER);
    tab.applyThemePalette("system");
  });

  it("are only read, never written, when a tab shows Glass", async () => {
    const tab = await loadTab();
    using _stored = clearStoredPicks(tab.GLASS_CUSTOMIZATION_STORAGE_KEY);
    // A record whose resolved half differs from what this build would write.
    const record = JSON.parse(tab.serializeGlassCustomization(NEWER, tab.resolveGlassLook(NEWER)));
    record.boot.light.accent = "#123456";
    const raw = JSON.stringify(record);
    localStorage.setItem(tab.GLASS_CUSTOMIZATION_STORAGE_KEY, raw);

    tab.applyThemePalette(tab.GLASS_THEME_ID, "light");
    expect(localStorage.getItem(tab.GLASS_CUSTOMIZATION_STORAGE_KEY)).toBe(raw);
    expect(tab.getGlassPicks()).toEqual(NEWER);
    tab.applyThemePalette("system");
  });

  it("re-apply the theme's accent when another tab saves them while Glass shows", async () => {
    const tab = await loadTab();
    using _stored = clearStoredPicks(tab.GLASS_CUSTOMIZATION_STORAGE_KEY);
    localStorage.setItem("t3code:theme", tab.GLASS_THEME_ID);
    localStorage.setItem("t3code:theme-appearance-mode", "light");
    tab.applyThemePalette(tab.GLASS_THEME_ID, "light");
    const root = document.documentElement;
    const accented: GlassPicks = { ...NEWER, accent: "#aa3355" };
    const expected = tab.resolveGlassLook(accented).light.colors.accent;
    expect(root.style.getPropertyValue("--app-theme-accent")).not.toBe(expected);

    tab.writeStoredGlassPicks(localStorage, accented, tab.resolveGlassLook(accented));
    window.dispatchEvent(new StorageEvent("storage", { key: tab.GLASS_CUSTOMIZATION_STORAGE_KEY }));
    await vi.waitFor(() =>
      expect(root.style.getPropertyValue("--app-theme-accent")).toBe(expected),
    );
    localStorage.removeItem("t3code:theme");
    localStorage.removeItem("t3code:theme-appearance-mode");
    tab.applyThemePalette("system");
  });

  it("are taken up live when another tab saves them", async () => {
    const tab = await loadTab();
    using _stored = clearStoredPicks(tab.GLASS_CUSTOMIZATION_STORAGE_KEY);
    tab.writeStoredGlassPicks(localStorage, NEWER, tab.resolveGlassLook(NEWER));
    window.dispatchEvent(new StorageEvent("storage", { key: tab.GLASS_CUSTOMIZATION_STORAGE_KEY }));
    expect(tab.getGlassPicks()).toEqual(NEWER);
  });
});
