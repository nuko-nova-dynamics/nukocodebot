import { describe, expect, it } from "vite-plus/test";

import indexHtml from "../../../index.html?raw";
import { toCanonicalThemeColor } from "../../themePalette";
import {
  GLASS_CUSTOMIZATION_STORAGE_KEY,
  readGlassRecord,
  serializeGlassCustomization,
} from "./glassCustomizerStorage";
import {
  DEFAULT_GLASS_PICKS,
  GLASS_CSS_VARIABLE_NAMES,
  resolveGlassLook,
  type GlassPicks,
} from "@t3tools/shared/nukoGlass/glassPresets";
import { GLASS_THEME_ID } from "./glassTheme";

const bootScript = (() => {
  const match = indexHtml.match(/<script>([\s\S]*?)<\/script>/);
  if (!match?.[1]) throw new Error("Could not find the inline boot script in index.html");
  return match[1];
})();

/** Runs index.html's boot script against fake storage, like themeBoot.test.ts. */
function runBootScript(options: {
  storage: Record<string, string>;
  prefersDark?: boolean;
  windowMaterial?: string;
}) {
  const variables: Record<string, string> = {};
  const documentElement = {
    dataset: {} as Record<string, string | undefined>,
    classList: { toggle: () => true, add: () => {}, remove: () => {} },
    style: {
      backgroundColor: "",
      setProperty: (name: string, value: string) => void (variables[name] = value),
    },
  };
  const fakeWindow = {
    localStorage: { getItem: (key: string) => options.storage[key] ?? null },
    matchMedia: () => ({ matches: options.prefersDark ?? false }),
    ...(options.windowMaterial
      ? { desktopBridge: { getWindowMaterial: () => options.windowMaterial } }
      : {}),
  };
  const fakeDocument = { documentElement, querySelectorAll: () => [] };
  const fakeCss = {
    supports: (property: string, value: string) =>
      property === "color" && toCanonicalThemeColor(value) !== null,
  };
  new Function("window", "document", "CSS", bootScript)(fakeWindow, fakeDocument, fakeCss);
  return {
    variables,
    dataset: documentElement.dataset,
    background: documentElement.style.backgroundColor,
  };
}

const CUSTOM: GlassPicks = {
  ...DEFAULT_GLASS_PICKS,
  preset: "orchard",
  sky: ["#f5c2a0", "#c3d2b0"],
  accent: "#aa3355",
};

describe("Glass boot script", () => {
  it("paints saved picks before the app mounts", () => {
    const look = resolveGlassLook(CUSTOM);
    const boot = runBootScript({
      storage: {
        "t3code:theme": GLASS_THEME_ID,
        "t3code:theme-appearance-mode": "light",
        [GLASS_CUSTOMIZATION_STORAGE_KEY]: serializeGlassCustomization(CUSTOM, look),
      },
    });
    expect(boot.dataset.nukoGlass).toBe("");
    expect(boot.variables["--glass-l-sky-1"]).toBe("#f5c2a0");
    expect(boot.variables["--glass-d-sky-1"]).toBe(look.dark.sky[0]);
    expect(boot.variables["--glass-frost-blur"]).toBe(`${look.blur}px`);
    expect(boot.variables["--boot-accent"]).toBe(look.light.colors.accent);
    expect(boot.variables["--boot-background"]).toBe(look.light.colors.canvas);
    expect(boot.background).toBe(look.light.colors.chrome);
  });

  it("uses the dark splash colors in dark appearance", () => {
    const look = resolveGlassLook(CUSTOM);
    const boot = runBootScript({
      storage: {
        "t3code:theme": GLASS_THEME_ID,
        "t3code:theme-appearance-mode": "dark",
        [GLASS_CUSTOMIZATION_STORAGE_KEY]: serializeGlassCustomization(CUSTOM, look),
      },
    });
    expect(boot.variables["--boot-accent"]).toBe(look.dark.colors.accent);
    expect(boot.background).toBe(look.dark.colors.chrome);
  });

  it("ignores saved picks under another theme, and records it cannot trust", () => {
    const tampered = JSON.stringify({
      version: 1,
      preset: "dusk",
      css: {
        "--glass-l-sky-1": "url(https://example.com/x.png)",
        "--glass-l-tint": "255 251 255",
        "--app-theme-text": "#000000",
      },
      boot: { light: { accent: "expression(alert(1))", background: "#123456" } },
    });
    const glass = runBootScript({
      storage: {
        "t3code:theme": GLASS_THEME_ID,
        "t3code:theme-appearance-mode": "light",
        [GLASS_CUSTOMIZATION_STORAGE_KEY]: tampered,
      },
    });
    expect(glass.dataset.nukoGlass).toBe("");
    expect(Object.keys(glass.variables).filter((name) => name.startsWith("--glass-"))).toEqual([]);
    expect(glass.variables["--app-theme-text"]).toBeUndefined();
    const stock = resolveGlassLook(DEFAULT_GLASS_PICKS).light.colors;
    expect(glass.variables["--boot-accent"]).toBe(stock.accent);
    expect(glass.variables["--boot-background"]).toBe(stock.canvas);

    const valid = serializeGlassCustomization(CUSTOM, resolveGlassLook(CUSTOM));
    const other = runBootScript({
      storage: { "t3code:theme": "grove", [GLASS_CUSTOMIZATION_STORAGE_KEY]: valid },
    });
    expect(other.dataset.nukoGlass).toBeUndefined();
    expect(other.variables["--glass-l-tint"]).toBeUndefined();
  });

  it("keeps the stock splash and stock tokens for a record with an unknown preset", () => {
    // Review case: an unknown preset, a black splash and a stock token set to zero.
    const stored = JSON.parse(serializeGlassCustomization(CUSTOM, resolveGlassLook(CUSTOM)));
    const broken = JSON.stringify({
      ...stored,
      preset: "midnight",
      css: { ...stored.css, "--glass-saturation": "0" },
      boot: {
        ...stored.boot,
        light: { ...stored.boot.light, background: "#000000", chrome: "#000000" },
      },
    });
    const boot = runBootScript({
      storage: {
        "t3code:theme": GLASS_THEME_ID,
        "t3code:theme-appearance-mode": "light",
        [GLASS_CUSTOMIZATION_STORAGE_KEY]: broken,
      },
    });
    const stock = resolveGlassLook(DEFAULT_GLASS_PICKS).light.colors;
    expect(boot.variables["--glass-saturation"]).toBeUndefined();
    expect(boot.variables["--glass-l-sky-1"]).toBeUndefined();
    expect(boot.background).toBe(stock.chrome);
    expect(boot.variables["--boot-background"]).toBe(stock.canvas);
  });

  it("applies a saved record exactly when the runtime trusts its resolved half", () => {
    const look = resolveGlassLook(CUSTOM);
    const stored = JSON.parse(serializeGlassCustomization(CUSTOM, look));
    const records: unknown[] = [
      stored,
      { ...stored, version: 2 },
      { ...stored, preset: "ocean" },
      { ...stored, sky: ["#f5c2a0"] },
      { ...stored, accent: "red" },
      { ...stored, clarity: 101 },
      { ...stored, blur: 57 },
      { ...stored, css: { ...stored.css, "--glass-blur": "2px" } },
      { ...stored, boot: { ...stored.boot, dark: { ...stored.boot.dark, background: "#f0f0f0" } } },
      { ...stored, boot: null },
      null,
      [],
    ];
    // Each custom property, dropped or given a value it could never hold.
    for (const name of GLASS_CSS_VARIABLE_NAMES) {
      const { [name]: _dropped, ...rest } = stored.css;
      records.push({ ...stored, css: rest });
      records.push({ ...stored, css: { ...stored.css, [name]: "1e9" } });
    }
    for (const record of records) {
      const boot = runBootScript({
        storage: {
          "t3code:theme": GLASS_THEME_ID,
          "t3code:theme-appearance-mode": "light",
          [GLASS_CUSTOMIZATION_STORAGE_KEY]: JSON.stringify(record),
        },
      });
      const trusted = readGlassRecord(record)?.resolved ?? null;
      const applied = Object.keys(boot.variables).filter((name) => name.startsWith("--glass-"));
      expect(applied.toSorted(), JSON.stringify(record).slice(0, 120)).toEqual(
        trusted ? Object.keys(trusted.css).toSorted() : [],
      );
    }
  });

  it("marks the page when the Mac window already has vibrancy", () => {
    expect(runBootScript({ storage: {}, windowMaterial: "vibrancy" }).dataset.windowMaterial).toBe(
      "vibrancy",
    );
    expect(runBootScript({ storage: {}, windowMaterial: "opaque" }).dataset.windowMaterial).toBe(
      undefined,
    );
    expect(runBootScript({ storage: {} }).dataset.windowMaterial).toBeUndefined();
  });
});
