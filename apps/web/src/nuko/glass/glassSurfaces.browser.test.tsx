import "../../index.css";

import type { DesktopWindowMaterial } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { refreshTheme } from "../../hooks/useTheme";
import { applyThemePalette } from "../../themePalette";
import { NukoGlassCustomizerSection } from "./glassCustomizer";
import { GLASS_CUSTOMIZATION_STORAGE_KEY } from "./glassCustomizerStorage";
import { resolveGlassLook } from "@t3tools/shared/nukoGlass/glassPresets";
import { GLASS_THEME_ID, getGlassPicks, setGlassPicks } from "./glassTheme";
import { createGlassWindowMaterialSync } from "./glassWindowMaterial";

/*
 * Glass on real app markup classes, with the full stylesheet (Tailwind's utilities and
 * glass.css): the pop-out window, accent text, banners and the customizer's Blur row.
 */

const root = document.documentElement;
const TRANSPARENT = "rgba(0, 0, 0, 0)";

function useGlassTheme(): Disposable {
  applyThemePalette(GLASS_THEME_ID, "light");
  return { [Symbol.dispose]: () => applyThemePalette("system") };
}

function mount(html: string): HTMLElement & Disposable {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.append(host);
  return Object.assign(host, { [Symbol.dispose]: () => host.remove() });
}

/** The computed color of `value`, as the browser serializes it. */
function computedColor(value: string): string {
  using probe = mount("<span></span>");
  probe.style.color = value;
  return getComputedStyle(probe).color;
}

describe("Glass thread pop-out", () => {
  it("frosts the pop-out window and clears the chat's own backgrounds inside it", () => {
    using _glass = useGlassTheme();
    // ThreadPopoutHost's wrapper around ChatView's workspace layout and chat column.
    using host = mount(`
      <div data-side-chat-pane data-nuko-thread-popout class="flex h-dvh flex-col bg-background">
        <div class="relative flex flex-1 bg-background" data-testid="layout">
          <div data-chat-column>
            <div data-workspace-area="conversation" class="relative flex flex-col bg-background"></div>
          </div>
        </div>
      </div>`);
    const popout = host.querySelector<HTMLElement>("[data-nuko-thread-popout]")!;
    const pane = getComputedStyle(popout);
    expect(pane.backgroundColor).toBe(TRANSPARENT);
    expect(pane.position).toBe("relative");
    // The pane itself stays clear of anything that would trap its overlays.
    expect(pane.backdropFilter).toBe("none");
    expect(pane.zIndex).toBe("auto");

    const frost = getComputedStyle(popout, "::before");
    expect(frost.zIndex).toBe("-1");
    expect(frost.pointerEvents).toBe("none");
    expect(frost.backgroundColor).not.toBe(TRANSPARENT);
    expect(frost.backdropFilter).toBe("none");

    for (const selector of ['[data-testid="layout"]', "[data-workspace-area]"]) {
      expect(getComputedStyle(host.querySelector(selector)!).backgroundColor, selector).toBe(
        TRANSPARENT,
      );
    }
  });
});

describe("Glass accent text", () => {
  it("paints accent text in its readable shade, and the badge wash in the picked color", () => {
    const before = getGlassPicks();
    using _picks = {
      [Symbol.dispose]: () => {
        setGlassPicks(before);
        localStorage.removeItem(GLASS_CUSTOMIZATION_STORAGE_KEY);
      },
    };
    // Review case: a white accent made text-primary labels such as "Default" vanish.
    setGlassPicks({ ...before, accent: "#ffffff" });
    using _glass = useGlassTheme();
    const look = resolveGlassLook(getGlassPicks());
    using host = mount(`
      <span class="bg-primary/10 text-primary" data-testid="badge">Default</span>
      <span class="bg-primary/10" data-testid="wash"></span>
      <span class="hover:text-primary" data-testid="variant"></span>`);
    const badge = getComputedStyle(host.querySelector('[data-testid="badge"]')!);
    expect(badge.color).toBe(computedColor(look.light.colors.accent));
    expect(badge.backgroundColor).toBe(
      getComputedStyle(host.querySelector('[data-testid="wash"]')!).backgroundColor,
    );
    // A variant reads --primary when it applies, so it gets the same shade.
    const variant = host.querySelector<HTMLElement>('[data-testid="variant"]')!;
    expect(computedColor(getComputedStyle(variant).getPropertyValue("--primary").trim())).toBe(
      computedColor(look.light.colors.accent),
    );
  });
});

describe("Glass sidebar rows", () => {
  const alphaOf = (color: string) => Number(/[/,]\s*([\d.]+)\)$/.exec(color)?.[1] ?? 1);

  it("lets the pane show through the open thread's row", () => {
    using _glass = useGlassTheme();
    using host = mount(
      `<div data-sidebar="sidebar"><div data-sidebar-row="a" class="bg-sidebar-row-active"></div></div>`,
    );
    const row = getComputedStyle(host.querySelector("[data-sidebar-row]")!).backgroundColor;
    expect(alphaOf(row), row).toBeLessThan(0.2);
  });

  it("keeps a read thread's title stronger than stock, under an unread one", () => {
    using _glass = useGlassTheme();
    using host = mount(`
      <div data-sidebar="sidebar"><div data-sidebar-row="a">
        <span data-testid="read" class="text-sidebar-foreground/75"></span>
        <span data-testid="unread" class="text-sidebar-foreground"></span>
      </div></div>`);
    const alpha = (id: string) =>
      alphaOf(getComputedStyle(host.querySelector(`[data-testid="${id}"]`)!).color);
    expect(alpha("read")).toBeCloseTo(0.9, 2);
    expect(alpha("unread")).toBe(1);
  });
});

describe("Glass under Reduce Transparency", () => {
  it("makes a thread error banner solid", async () => {
    using _glass = useGlassTheme();
    await cdp().send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
    });
    await using _media = {
      [Symbol.asyncDispose]: async () => {
        await cdp().send("Emulation.setEmulatedMedia", { features: [] });
      },
    };
    expect(matchMedia("(prefers-reduced-transparency: reduce)").matches).toBe(true);
    // ThreadErrorBanner: Alert variant="error" surface="glass".
    using host = mount(
      `<div class="alert-glass border-error/32 bg-error-surface" data-variant="error">Failed</div>`,
    );
    const banner = getComputedStyle(host.firstElementChild!);
    expect(banner.backdropFilter).toBe("none");
    expect(banner.backgroundColor).toBe(
      computedColor(getComputedStyle(root).getPropertyValue("--background").trim()),
    );
  });
});

describe("Glass customizer on the Mac app", () => {
  it("disables Blur under native vibrancy, where macOS draws the blur", async () => {
    localStorage.setItem("t3code:theme", GLASS_THEME_ID);
    using _theme = {
      [Symbol.dispose]: () => {
        localStorage.removeItem("t3code:theme");
        refreshTheme();
      },
    };
    refreshTheme();
    const pending: Array<() => void> = [];
    const bridge = {
      setGlassWindow: (glass: boolean) =>
        new Promise<DesktopWindowMaterial>((resolve) => {
          pending.push(() => resolve(glass ? "vibrancy" : "opaque"));
        }),
    };
    const settle = async () => {
      for (const resolve of pending.splice(0)) resolve();
      await Promise.resolve();
      await Promise.resolve();
    };
    const sync = createGlassWindowMaterialSync();
    using _material = { [Symbol.dispose]: () => void delete root.dataset.windowMaterial };

    await using screen = await render(<NukoGlassCustomizerSection />);
    const blur = screen.getByRole("slider", { name: "Blur" });
    await expect.element(blur).toBeEnabled();

    sync(bridge, root, true);
    await settle();
    await expect.element(blur).toBeDisabled();
    await expect.element(screen.getByText("macOS sets the blur on the Mac app.")).toBeVisible();

    sync(bridge, root, false);
    await expect.element(blur).toBeEnabled();
  });
});

describe("Glass composer run-context strip", () => {
  it("has no box of its own under the composer, in Glass only", () => {
    // ComposerSurface.ContextStrip: checkout, ref and access under the new-thread composer.
    using host = mount(
      `<div data-slot="composer-context-strip" class="surface-glass relative flex w-full"></div>`,
    );
    const strip = host.querySelector<HTMLElement>("[data-slot='composer-context-strip']")!;
    expect(getComputedStyle(strip).backgroundColor).not.toBe(TRANSPARENT);

    using _glass = useGlassTheme();
    expect(getComputedStyle(strip).backgroundColor).toBe(TRANSPARENT);
    expect(getComputedStyle(strip).backdropFilter).toBe("none");
  });
});
