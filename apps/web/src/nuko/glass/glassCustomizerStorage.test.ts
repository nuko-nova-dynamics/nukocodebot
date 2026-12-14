import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_GLASS_PICKS, resolveGlassLook } from "@t3tools/shared/nukoGlass/glassPresets";
import {
  GLASS_CUSTOMIZATION_STORAGE_KEY,
  parseGlassPicks,
  readGlassRecord,
  readStoredGlassPicks,
  serializeGlassCustomization,
  writeStoredGlassPicks,
} from "./glassCustomizerStorage";

const CUSTOM = {
  preset: "sage",
  sky: ["#aabbcc", "#ddeeff"],
  accent: "#ff3366",
  clarity: 40,
  blur: 20,
} as const;

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
    values,
  };
}

describe("Glass customization storage", () => {
  it("round-trips picks", () => {
    const raw = serializeGlassCustomization(CUSTOM, resolveGlassLook(CUSTOM));
    expect(parseGlassPicks(raw)).toEqual(CUSTOM);
  });

  it("falls back to the default preset for missing, corrupt, old or unknown values", () => {
    for (const raw of [
      null,
      "",
      "{not json",
      "[]",
      JSON.stringify({ ...CUSTOM, version: 0 }),
      JSON.stringify({ ...CUSTOM, version: 2 }),
      JSON.stringify({ ...CUSTOM, version: 1, preset: "ocean" }),
      JSON.stringify({ ...CUSTOM, version: 1, preset: 7 }),
    ]) {
      expect(parseGlassPicks(raw)).toEqual(DEFAULT_GLASS_PICKS);
    }
  });

  it("rejects a whole record with any pick it cannot read", () => {
    const record = { ...CUSTOM, version: 1 };
    for (const broken of [
      { ...record, sky: ["#123456", "red", "#abcdef"] },
      { ...record, sky: ["#123456"] },
      { ...record, sky: ["#ABC", "#DDEEFF"] },
      { ...record, accent: "url(evil)" },
      { ...record, clarity: 500 },
      { ...record, clarity: 40.5 },
      { ...record, blur: "soft" },
      { ...record, blur: 4 },
    ]) {
      expect(parseGlassPicks(JSON.stringify(broken))).toEqual(DEFAULT_GLASS_PICKS);
    }
    expect(parseGlassPicks(JSON.stringify({ ...record, sky: ["#AABBCC", "#DDEEFF"] })).sky).toEqual(
      ["#aabbcc", "#ddeeff"],
    );
  });

  it("trusts the saved custom properties only when they are exactly Glass's, with sound values", () => {
    const look = resolveGlassLook(CUSTOM);
    const stored = JSON.parse(serializeGlassCustomization(CUSTOM, look));
    expect(readGlassRecord(stored)?.resolved?.css).toEqual(stored.css);

    const withCss = (css: Record<string, string>) => readGlassRecord({ ...stored, css });
    // A stock token the boot script must never set.
    expect(withCss({ ...stored.css, "--glass-saturation": "0" })?.resolved).toBeNull();
    const { "--glass-l-tint": _tint, ...missingOne } = stored.css;
    expect(withCss(missingOne)?.resolved).toBeNull();
    for (const [name, value] of [
      ["--glass-l-sky-1", "url(https://example.com/x.png)"],
      ["--glass-l-sky-1", "#ABCDEF"],
      ["--glass-l-tint", "300 0 0"],
      ["--glass-l-sidebar-alpha", "1.5"],
      ["--glass-frost-blur", "0px"],
      ["--glass-frost-blur", "28"],
    ] as const) {
      expect(withCss({ ...stored.css, [name]: value })?.resolved, `${name}: ${value}`).toBeNull();
    }
    // The picks still count; only the resolved half is set aside.
    expect(withCss(missingOne)?.picks).toEqual(CUSTOM);
  });

  it("trusts saved splash colors only when they fit their roles", () => {
    const stored = JSON.parse(serializeGlassCustomization(CUSTOM, resolveGlassLook(CUSTOM)));
    const withBoot = (mode: "light" | "dark", role: string, color: string) =>
      readGlassRecord({
        ...stored,
        boot: { ...stored.boot, [mode]: { ...stored.boot[mode], [role]: color } },
      })?.resolved;
    expect(withBoot("light", "background", "#000000")).toBeNull();
    expect(withBoot("light", "chrome", "#101010")).toBeNull();
    expect(withBoot("dark", "background", "#ffffff")).toBeNull();
    expect(withBoot("light", "foreground", "#f0f0f0")).toBeNull();
    expect(withBoot("light", "accent", "expression(alert(1))")).toBeNull();
    expect(withBoot("light", "accent", "#123456")).not.toBeNull();
  });

  it("reads and writes through storage, and survives storage that throws", () => {
    const storage = memoryStorage();
    expect(writeStoredGlassPicks(storage, CUSTOM, resolveGlassLook(CUSTOM))).toBe(true);
    expect(storage.values.has(GLASS_CUSTOMIZATION_STORAGE_KEY)).toBe(true);
    expect(readStoredGlassPicks(storage)).toEqual(CUSTOM);

    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {},
    };
    expect(readStoredGlassPicks(throwing)).toEqual(DEFAULT_GLASS_PICKS);
    expect(writeStoredGlassPicks(throwing, CUSTOM, resolveGlassLook(CUSTOM))).toBe(false);
    expect(readStoredGlassPicks(undefined)).toEqual(DEFAULT_GLASS_PICKS);
  });
});
