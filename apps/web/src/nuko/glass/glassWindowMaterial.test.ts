import type { DesktopWindowMaterial } from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";

import { createGlassWindowMaterialSync, subscribeNativeVibrancy } from "./glassWindowMaterial";

function makeRoot(dataset: Record<string, string> = {}) {
  return { dataset: dataset as DOMStringMap };
}

/** A bridge whose answer the test releases, like the IPC round trip. */
function makeBridge(platformMaterial: DesktopWindowMaterial) {
  const pending: Array<() => void> = [];
  const setGlassWindow = vi.fn(
    (glass: boolean) =>
      new Promise<DesktopWindowMaterial>((resolve) => {
        pending.push(() => resolve(glass ? platformMaterial : "opaque"));
      }),
  );
  return {
    bridge: { setGlassWindow },
    setGlassWindow,
    settle: async () => {
      for (const resolve of pending.splice(0)) resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe("Glass window material sync", () => {
  it("tells listeners when the window gains or loses vibrancy, and only then", async () => {
    const sync = createGlassWindowMaterialSync();
    const root = makeRoot();
    const { bridge, settle } = makeBridge("vibrancy");
    const listener = vi.fn();
    const unsubscribe = subscribeNativeVibrancy(listener);
    try {
      sync(bridge, root, true);
      await settle();
      expect(listener).toHaveBeenCalledTimes(1);
      sync(bridge, root, true);
      await settle();
      expect(listener).toHaveBeenCalledTimes(1);
      sync(bridge, root, false);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it("marks the page once the Mac window has vibrancy", async () => {
    const sync = createGlassWindowMaterialSync();
    const root = makeRoot();
    const { bridge, setGlassWindow, settle } = makeBridge("vibrancy");

    sync(bridge, root, true);
    expect(setGlassWindow).toHaveBeenCalledWith(true);
    expect(root.dataset.windowMaterial).toBeUndefined();
    await settle();
    expect(root.dataset.windowMaterial).toBe("vibrancy");
  });

  it("turns the page opaque before the window when Glass is left", async () => {
    const sync = createGlassWindowMaterialSync();
    const root = makeRoot();
    const { bridge, setGlassWindow, settle } = makeBridge("vibrancy");
    sync(bridge, root, true);
    await settle();

    sync(bridge, root, false);
    expect(root.dataset.windowMaterial).toBeUndefined();
    expect(setGlassWindow).toHaveBeenLastCalledWith(false);
    await settle();
    expect(root.dataset.windowMaterial).toBeUndefined();
  });

  it("asks the desktop app once per change, not on every theme re-apply", async () => {
    const sync = createGlassWindowMaterialSync();
    const root = makeRoot();
    const { bridge, setGlassWindow, settle } = makeBridge("vibrancy");
    sync(bridge, root, true);
    sync(bridge, root, true);
    await settle();
    sync(bridge, root, true);
    expect(setGlassWindow).toHaveBeenCalledTimes(1);
    expect(root.dataset.windowMaterial).toBe("vibrancy");
  });

  it("ignores a late answer to a request that a newer one replaced", async () => {
    const sync = createGlassWindowMaterialSync();
    const root = makeRoot();
    const { bridge, settle } = makeBridge("vibrancy");
    sync(bridge, root, true);
    sync(bridge, root, false);
    await settle();
    expect(root.dataset.windowMaterial).toBeUndefined();
  });

  it("leaves other platforms, older desktop builds and browsers opaque", async () => {
    const sync = createGlassWindowMaterialSync();
    const opaque = makeBridge("opaque");
    const root = makeRoot();
    sync(opaque.bridge, root, true);
    await opaque.settle();
    expect(root.dataset.windowMaterial).toBeUndefined();

    for (const bridge of [{}, undefined]) {
      const stale = makeRoot({ windowMaterial: "vibrancy" });
      createGlassWindowMaterialSync()(bridge, stale, true);
      expect(stale.dataset.windowMaterial).toBeUndefined();
    }
  });

  it("asks again after a failed request", async () => {
    const sync = createGlassWindowMaterialSync();
    const root = makeRoot();
    const setGlassWindow = vi
      .fn<(glass: boolean) => Promise<DesktopWindowMaterial>>()
      .mockRejectedValueOnce(new Error("ipc closed"))
      .mockResolvedValue("vibrancy");
    sync({ setGlassWindow }, root, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(root.dataset.windowMaterial).toBeUndefined();
    sync({ setGlassWindow }, root, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(setGlassWindow).toHaveBeenCalledTimes(2);
    expect(root.dataset.windowMaterial).toBe("vibrancy");
  });
});
