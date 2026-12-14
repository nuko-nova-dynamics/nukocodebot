import { beforeEach } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

// Chromium follows the host's Reduce Transparency setting, which macOS CI runners turn on.
// Tests see the default; a test of the reduced look emulates it itself.
beforeEach(async () => {
  await cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-transparency", value: "no-preference" }],
  });
});
