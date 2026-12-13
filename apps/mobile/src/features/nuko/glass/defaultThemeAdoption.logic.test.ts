import { describe, expect, it } from "vite-plus/test";

import { defaultThemeToAdopt } from "./defaultThemeAdoption.logic";

const hermes = (defaultTheme: string, defaultThemeSetAt: string) => ({
  environmentId: "hermes",
  defaultTheme,
  defaultThemeSetAt,
});

describe("defaultThemeToAdopt", () => {
  it("applies Glass set by name on a machine, once", () => {
    const machines = [hermes("nuko_glass", "2026-12-13T05:00:00.000Z")];
    const first = defaultThemeToAdopt(machines, undefined);
    expect(first).toEqual({
      themeId: "nuko_glass",
      applied: { hermes: "nuko_glass@2026-12-13T05:00:00.000Z" },
    });
    expect(defaultThemeToAdopt(machines, first!.applied)).toBeNull();
  });

  it("does not reset the phone's theme to stock for a machine it has never recorded", () => {
    const adoption = defaultThemeToAdopt([hermes("", "2026-11-01T00:00:00.000Z")], undefined);
    expect(adoption).toEqual({ themeId: null, applied: { hermes: "@2026-11-01T00:00:00.000Z" } });
  });

  it("applies a later return to stock", () => {
    const adoption = defaultThemeToAdopt([hermes("", "2026-12-14T00:00:00.000Z")], {
      hermes: "nuko_glass@2026-12-13T05:00:00.000Z",
    });
    expect(adoption?.themeId).toBe("t3-code");
  });

  it("takes the newest set across machines and skips themes the phone does not have", () => {
    const adoption = defaultThemeToAdopt(
      [
        hermes("grove", "2026-12-10T00:00:00.000Z"),
        {
          environmentId: "mac",
          defaultTheme: "nuko_glass",
          defaultThemeSetAt: "2026-12-12T00:00:00.000Z",
        },
        {
          environmentId: "vps",
          defaultTheme: "my-theme",
          defaultThemeSetAt: "2026-12-13T00:00:00.000Z",
        },
      ],
      undefined,
    );
    expect(adoption?.themeId).toBe("nuko_glass");
    expect(Object.keys(adoption!.applied).sort()).toEqual(["hermes", "mac"]);
  });

  it("keeps a newer set when a machine with an older one connects later", () => {
    const glass = defaultThemeToAdopt(
      [
        {
          environmentId: "mac",
          defaultTheme: "nuko_glass",
          defaultThemeSetAt: "2026-12-12T00:00:00.000Z",
        },
      ],
      undefined,
    );
    const later = defaultThemeToAdopt(
      [
        {
          environmentId: "mac",
          defaultTheme: "nuko_glass",
          defaultThemeSetAt: "2026-12-12T00:00:00.000Z",
        },
        hermes("grove", "2026-12-11T00:00:00.000Z"),
      ],
      glass!.applied,
    );
    expect(later).toEqual({
      themeId: null,
      applied: { ...glass!.applied, hermes: "grove@2026-12-11T00:00:00.000Z" },
    });
  });

  it("lets a newer stock set win over an older Glass set in either order", () => {
    const glass = {
      environmentId: "mac",
      defaultTheme: "nuko_glass",
      defaultThemeSetAt: "2026-12-12T00:00:00.000Z",
    };
    const stock = hermes("", "2026-12-13T00:00:00.000Z");
    expect(defaultThemeToAdopt([glass, stock], undefined)?.themeId).toBeNull();
    const stockFirst = defaultThemeToAdopt([stock], undefined);
    expect(defaultThemeToAdopt([stock, glass], stockFirst!.applied)?.themeId).toBeNull();
  });

  it("does nothing while no machine has set a theme", () => {
    expect(defaultThemeToAdopt([hermes("", "")], undefined)).toBeNull();
  });
});
