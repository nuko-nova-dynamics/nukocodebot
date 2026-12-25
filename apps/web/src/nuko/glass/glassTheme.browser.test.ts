import "./glass.css";

import type { DesktopBridge, DesktopWindowMaterial } from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";

import { refreshTheme } from "../../hooks/useTheme";
import {
  applyThemeColorPreview,
  applyThemePalette,
  getThemeDefinition,
  THEME_PREVIEW_ID,
} from "../../themePalette";
import { scheduleGlassPicks } from "./glassCustomizer";
import { GLASS_CUSTOMIZATION_STORAGE_KEY, readStoredGlassPicks } from "./glassCustomizerStorage";
import { GLASS_CSS_VARIABLE_NAMES, resolveGlassLook } from "@t3tools/shared/nukoGlass/glassPresets";
import { GLASS_THEME, GLASS_THEME_ID, getGlassPicks, setGlassPicks } from "./glassTheme";

const root = document.documentElement;

/** Applies Glass for one test and puts the stock theme back when the test ends. */
function useGlassTheme(): Disposable {
  applyThemePalette(GLASS_THEME_ID, "light");
  return { [Symbol.dispose]: () => applyThemePalette("system") };
}

describe("Glass theme marker", () => {
  it("is set only while the built-in Glass theme is applied", () => {
    using _glass = useGlassTheme();
    expect(root.dataset.nukoGlass).toBe("");

    applyThemePalette("system");
    expect(root.dataset.nukoGlass).toBeUndefined();
  });

  it("is cleared by a theme draft preview", () => {
    using _glass = useGlassTheme();
    applyThemeColorPreview(GLASS_THEME.colors, "light", GLASS_THEME.syntax);
    expect(root.dataset.nukoGlass).toBeUndefined();
  });

  it("leaves the Mac window's material and saved choice alone while a draft shows", () => {
    // Review case: quitting with the draft open saved Glass off, so the next window was opaque.
    const setGlassWindow = vi.fn(async (glass: boolean): Promise<DesktopWindowMaterial> =>
      glass ? "vibrancy" : "opaque",
    );
    window.desktopBridge = { setGlassWindow } as Partial<DesktopBridge> as DesktopBridge;
    using _bridge = { [Symbol.dispose]: () => void delete window.desktopBridge };
    using _glass = useGlassTheme();
    expect(setGlassWindow.mock.calls).toEqual([[true]]);

    applyThemeColorPreview(GLASS_THEME.colors, "light", GLASS_THEME.syntax);
    expect(root.dataset.nukoGlass).toBeUndefined();
    expect(root.style.getPropertyValue("--glass-l-sky-1")).toBe("");
    expect(setGlassWindow.mock.calls).toEqual([[true]]);
  });

  it("keeps a theme draft showing while a Glass pick changes, and applies the pick after", async () => {
    // Review case: moving a Glass slider with the editor minimized cleared the draft preview.
    localStorage.setItem("t3code:theme", GLASS_THEME_ID);
    const before = getGlassPicks();
    using _stored = {
      [Symbol.dispose]: () => {
        setGlassPicks(before);
        localStorage.removeItem(GLASS_CUSTOMIZATION_STORAGE_KEY);
        localStorage.removeItem("t3code:theme");
      },
    };
    using _glass = useGlassTheme();
    applyThemeColorPreview(GLASS_THEME.colors, "light", GLASS_THEME.syntax);

    const clarity = before.clarity === 40 ? 45 : 40;
    scheduleGlassPicks({ clarity }, refreshTheme);
    await vi.waitFor(() => expect(getGlassPicks().clarity).toBe(clarity));
    expect(root.dataset.themeId).toBe(THEME_PREVIEW_ID);
    expect(root.dataset.nukoGlass).toBeUndefined();

    // The draft closes (ThemeEditorPanel's restoreTheme): Glass returns with the new pick.
    refreshTheme();
    expect(root.dataset.nukoGlass).toBe("");
    expect(root.style.getPropertyValue("--glass-l-sidebar-alpha")).toBe(
      String(resolveGlassLook(getGlassPicks()).light.alphas.sidebar),
    );
  });

  it("removes every custom property it set when Glass leaves, and no stock token", () => {
    root.style.setProperty("--glass-blur", "3px");
    root.style.setProperty("--glass-saturation", "1.2");
    using _stock = {
      [Symbol.dispose]: () => {
        root.style.removeProperty("--glass-blur");
        root.style.removeProperty("--glass-saturation");
      },
    };
    {
      using _glass = useGlassTheme();
      for (const name of GLASS_CSS_VARIABLE_NAMES) {
        expect(root.style.getPropertyValue(name), name).not.toBe("");
      }
    }
    for (const name of GLASS_CSS_VARIABLE_NAMES) {
      expect(root.style.getPropertyValue(name), name).toBe("");
    }
    expect(root.style.getPropertyValue("--glass-blur")).toBe("3px");
    expect(root.style.getPropertyValue("--glass-saturation")).toBe("1.2");
  });

  it('leaves the old "glass" id free for a theme a user saved before Glass existed', () => {
    expect(getThemeDefinition("glass")).toBeNull();
  });
});

describe("Glass panes", () => {
  it("keeps the frost off the workspace so its overlays are not trapped under other layers", () => {
    using _glass = useGlassTheme();
    const main = document.createElement("main");
    main.dataset.slot = "sidebar-inset";
    main.style.position = "relative";
    document.body.append(main);
    using _main = { [Symbol.dispose]: () => main.remove() };

    const pane = getComputedStyle(main);
    expect(pane.backdropFilter).toBe("none");
    expect(pane.zIndex).toBe("auto");

    const frost = getComputedStyle(main, "::before");
    expect(frost.pointerEvents).toBe("none");
    expect(frost.zIndex).toBe("-1");
    expect(frost.backdropFilter).toBe("none");
  });

  it("paints a sheet's own piece of the sky, so nothing behind it shows through its text", () => {
    using _glass = useGlassTheme();
    const composer = document.createElement("div");
    composer.dataset.chatComposerMainSurface = "true";
    document.body.append(composer);
    using _composer = { [Symbol.dispose]: () => composer.remove() };

    const sheet = getComputedStyle(composer);
    expect(sheet.backdropFilter).toBe("none");
    expect(
      sheet.backgroundAttachment.split(", ").filter((value) => value === "fixed"),
    ).toHaveLength(
      getComputedStyle(root).backgroundImage.split(/, (?=(?:linear|radial)-gradient)/).length,
    );
  });

  it("frosts the phone sidebar sheet on a layer behind its rows, not on the sheet", () => {
    using _glass = useGlassTheme();
    const sheet = document.createElement("div");
    sheet.dataset.slot = "sidebar";
    sheet.dataset.mobile = "true";
    sheet.style.position = "fixed";
    document.body.append(sheet);
    using _sheet = { [Symbol.dispose]: () => sheet.remove() };

    expect(getComputedStyle(sheet).backdropFilter).toBe("none");
    const frost = getComputedStyle(sheet, "::after");
    expect(frost.pointerEvents).toBe("none");
    expect(frost.zIndex).toBe("-1");
    if (CSS.supports("backdrop-filter", "blur(1px)")) {
      expect(frost.backdropFilter).toContain("blur");
    }
  });

  it("runs the workspace flush to the window, with no gutter or corner of its own", () => {
    using _glass = useGlassTheme();
    const main = document.createElement("main");
    main.dataset.slot = "sidebar-inset";
    main.style.position = "relative";
    document.body.append(main);
    using _main = { [Symbol.dispose]: () => main.remove() };

    const pane = getComputedStyle(main);
    expect([pane.marginTop, pane.marginRight, pane.marginBottom, pane.marginLeft]).toEqual([
      "0px",
      "0px",
      "0px",
      "0px",
    ]);
    expect(pane.borderTopLeftRadius).toBe("0px");

    const frost = getComputedStyle(main, "::before");
    expect([frost.top, frost.right, frost.bottom, frost.left]).toEqual([
      "0px",
      "0px",
      "0px",
      "0px",
    ]);
    expect(frost.borderTopLeftRadius).toBe("0px");
  });
});

describe("Glass customizer", () => {
  it("applies a custom pick to the page and keeps it through a theme re-apply", () => {
    using _glass = useGlassTheme();
    const before = getGlassPicks();
    using _picks = {
      [Symbol.dispose]: () => {
        setGlassPicks(before);
        localStorage.removeItem(GLASS_CUSTOMIZATION_STORAGE_KEY);
        root.classList.remove("dark");
      },
    };
    const custom = { ...before, sky: ["#f5c2a0", "#c3d2b0"], accent: "#aa3355", blur: 40 };
    setGlassPicks(custom);
    const look = resolveGlassLook(custom);
    const main = document.createElement("main");
    main.dataset.slot = "sidebar-inset";
    main.style.position = "relative";
    document.body.append(main);
    using _main = { [Symbol.dispose]: () => main.remove() };

    const sky = () => getComputedStyle(root).getPropertyValue("--glass-sky-1").trim();
    expect(root.style.getPropertyValue("--glass-l-sky-1")).toBe("#f5c2a0");
    expect(sky()).toContain("#f5c2a0");
    expect(getComputedStyle(root).backgroundImage).toContain(
      `calc(${window.innerHeight * 0.08 + 40}px`.slice(5),
    );

    // A theme re-apply (appearance change, settings refresh) keeps the picks and the accent.
    applyThemePalette(GLASS_THEME_ID, "light");
    expect(sky()).toContain("#f5c2a0");
    expect(root.style.getPropertyValue("--app-theme-message-action")).toBe("#aa3355");
    expect(root.style.getPropertyValue("--app-theme-accent")).toBe(look.light.colors.accent);
    root.classList.add("dark");
    applyThemePalette(GLASS_THEME_ID, "dark");
    expect(sky()).toContain(look.dark.sky[0]);
    expect(root.style.getPropertyValue("--app-theme-accent")).toBe(look.dark.colors.accent);

    // Saved for the next load, and gone from the page when another theme takes over.
    expect(readStoredGlassPicks(localStorage)).toEqual(custom);
    applyThemePalette("system");
    expect(root.style.getPropertyValue("--glass-l-sky-1")).toBe("");
  });
});
