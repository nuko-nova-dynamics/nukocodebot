import { botRigFor } from "@t3tools/client-runtime/nuko/bot-acts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => {
  type FinishCallback = (result: { finished: boolean }) => void;
  const animations: Array<{
    readonly loop: boolean;
    readonly duration: number;
    readonly useNativeDriver: boolean;
    readonly finish: (finished?: boolean) => void;
    stopped: boolean;
  }> = [];
  return {
    reduceMotion: false,
    appActive: true,
    animations,
    reset() {
      this.reduceMotion = false;
      this.appActive = true;
      this.animations.length = 0;
    },
    makeTiming(config: { duration?: number; useNativeDriver?: boolean }) {
      let cb: FinishCallback | undefined;
      const entry = {
        loop: false,
        duration: config.duration ?? 0,
        useNativeDriver: config.useNativeDriver === true,
        stopped: false,
        finish(finished = true) {
          cb?.({ finished });
        },
      };
      return {
        _entry: entry,
        start(callback?: FinishCallback) {
          cb = callback;
          animations.push(entry);
        },
        stop() {
          entry.stopped = true;
        },
      };
    },
  };
});

vi.mock("../../lib/appState", () => ({
  useReduceMotionEnabled: () => harness.reduceMotion,
  useAppActive: () => harness.appActive,
  isAppActive: () => harness.appActive,
  readReduceMotionEnabled: () => harness.reduceMotion,
}));

vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));

vi.mock("react-native", () => {
  class FakeValue {
    value: number;
    constructor(initial: number) {
      this.value = initial;
    }
    setValue(next: number) {
      this.value = next;
    }
    interpolate() {
      return new FakeValue(0);
    }
  }
  const View = (props: { children?: ReactNode }) => <div data-rn="view">{props.children}</div>;
  const AnimatedView = (props: { children?: ReactNode }) => (
    <div data-rn="animated-view">{props.children}</div>
  );
  return {
    View,
    Platform: { OS: "ios", select: (options: { ios?: unknown }) => options.ios },
    useAnimatedValue: (initial: number) => new FakeValue(initial),
    Easing: {
      linear: (t: number) => t,
      out: (f: (t: number) => number) => f,
      in: (f: (t: number) => number) => f,
      quad: (t: number) => t * t,
    },
    Animated: {
      Value: FakeValue,
      View: AnimatedView,
      timing: (_value: unknown, config: { duration?: number; useNativeDriver?: boolean }) =>
        harness.makeTiming(config),
      loop: (inner: {
        _entry: { loop: boolean };
        start: (cb?: (r: { finished: boolean }) => void) => void;
        stop: () => void;
      }) => {
        inner._entry.loop = true;
        return inner;
      },
      sequence: (
        items: Array<{
          start: (cb?: (r: { finished: boolean }) => void) => void;
          stop: () => void;
        }>,
      ) => ({
        start: (cb?: (r: { finished: boolean }) => void) => items[0]?.start(cb),
        stop: () => items.forEach((item) => item.stop()),
      }),
      stagger: (
        _ms: number,
        items: Array<{
          start: (cb?: (r: { finished: boolean }) => void) => void;
          stop: () => void;
        }>,
      ) => ({
        start: (cb?: (r: { finished: boolean }) => void) => items[0]?.start(cb),
        stop: () => items.forEach((item) => item.stop()),
      }),
      delay: () => ({ start: () => {}, stop: () => {} }),
    },
  };
});

vi.mock("react-native-svg", () => ({
  default: (props: { children?: ReactNode; viewBox?: string }) => (
    <div data-svg="layer" data-viewbox={props.viewBox}>
      {props.children}
    </div>
  ),
  G: (props: { children?: ReactNode }) => <div data-svg="g">{props.children}</div>,
  Path: (props: { d: string; fill: string }) => (
    <div data-svg="path" data-d={props.d} data-fill={props.fill} />
  ),
  SvgXml: (props: { xml: string }) => <div data-svg="xml" data-xml={props.xml} />,
}));

import { BotAvatar } from "./BotAvatar";

afterEach(() => {
  harness.reset();
});

describe("mobile BotAvatar", () => {
  it("renders single-SVG stills with rigs and working/waiting resting poses, and freezes under Reduce Motion", () => {
    const container = document.createElement("div");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(container);
    const readXml = () =>
      container.querySelector('[data-svg="xml"]')?.getAttribute("data-xml") ?? "";
    try {
      harness.reduceMotion = true;
      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-cat"
            choice={{ shape: "cat", color: "#f8a01c" }}
            state="idle"
            size={48}
            live
            act="greet"
          />,
        );
      });
      // Reduce Motion starts zero native animations and draws a single rigged still SVG.
      expect(harness.animations).toHaveLength(0);
      expect(container.querySelectorAll('[data-svg="xml"]')).toHaveLength(1);
      const catIdleXml = readXml();
      expect(catIdleXml).toContain(botRigFor("cat")!.parts[0]!.d);

      // Working still holds the cat's kneading resting pose; waiting holds its raised paw pose.
      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-cat"
            choice={{ shape: "cat", color: "#f8a01c" }}
            state="working"
            size={48}
            live
          />,
        );
      });
      expect(harness.animations).toHaveLength(0);
      const catWorkingXml = readXml();
      expect(catWorkingXml).not.toBe(catIdleXml);

      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-cat"
            choice={{ shape: "cat", color: "#f8a01c" }}
            state="waiting"
            size={48}
            live
          />,
        );
      });
      const catWaitingXml = readXml();
      expect(catWaitingXml).not.toBe(catIdleXml);
      expect(catWaitingXml).not.toBe(catWorkingXml);

      // Rocket working still shows its flame; idle still hides it.
      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-rocket"
            choice={{ shape: "rocket", color: "#7a7a7a" }}
            state="idle"
            size={48}
          />,
        );
      });
      expect(readXml()).not.toContain("#ff7a1a");

      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-rocket"
            choice={{ shape: "rocket", color: "#7a7a7a" }}
            state="working"
            size={48}
          />,
        );
      });
      expect(readXml()).toContain("#ff7a1a");
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("plays greet, working loops, and done celebrations on the native driver and returns cleanly to still", () => {
    const container = document.createElement("div");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(container);
    try {
      // Resting idle avatar renders as a single still SVG with zero animations.
      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-cat"
            choice={{ shape: "cat", color: "#f8a01c" }}
            state="idle"
            size={80}
          />,
        );
      });
      expect(harness.animations).toHaveLength(0);
      expect(container.querySelectorAll('[data-rn="animated-view"]')).toHaveLength(0);

      // Greeting on press starts a one-shot native-driver animation and mounts rig layers.
      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-cat"
            choice={{ shape: "cat", color: "#f8a01c" }}
            state="idle"
            size={80}
            act="greet"
          />,
        );
      });
      expect(harness.animations).toHaveLength(1);
      expect(harness.animations[0]!.useNativeDriver).toBe(true);
      expect(harness.animations[0]!.loop).toBe(false);
      expect(container.querySelectorAll('[data-rn="animated-view"]').length).toBeGreaterThan(1);
      // Still and moving parts keep the rig's draw order, back layer then front.
      const catParts = botRigFor("cat")!.parts;
      const rigOrder = [
        ...catParts.filter((part) => part.layer === "back"),
        ...catParts.filter((part) => part.layer === "front"),
      ].map((part) => part.d);
      const drawn = [...container.querySelectorAll('[data-svg="path"]')]
        .map((path) => path.getAttribute("data-d") ?? "")
        .filter((d) => rigOrder.includes(d));
      expect(drawn.length).toBeGreaterThan(1);
      expect(drawn).toEqual(rigOrder.filter((d) => drawn.includes(d)));

      // Finishing the greet returns cleanly to the single-SVG still mode.
      act(() => {
        harness.animations[0]!.finish(true);
      });
      expect(container.querySelectorAll('[data-rn="animated-view"]')).toHaveLength(0);

      // Live working rocket runs its burning loop on the native driver over a still body, so
      // the JS thread draws no frames for as long as it works.
      const frames = vi.spyOn(globalThis, "requestAnimationFrame");
      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-rocket"
            choice={{ shape: "rocket", color: "#7a7a7a" }}
            state="working"
            size={80}
            live
          />,
        );
      });
      const workingAnim = harness.animations[harness.animations.length - 1]!;
      expect(workingAnim.useNativeDriver).toBe(true);
      expect(workingAnim.loop).toBe(true);
      expect(frames).not.toHaveBeenCalled();
      frames.mockRestore();

      // Transitioning to `done` plays the rocket's own launch celebration once.
      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-rocket"
            choice={{ shape: "rocket", color: "#7a7a7a" }}
            state="done"
            size={80}
            live
          />,
        );
      });
      const doneAnim = harness.animations[harness.animations.length - 1]!;
      expect(doneAnim.useNativeDriver).toBe(true);
      expect(doneAnim.loop).toBe(false);
      expect(doneAnim.duration).toBeGreaterThanOrEqual(2000);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("plays only small idle acts below 48 px, pauses when backgrounded, and hides rig parts on marked states", () => {
    const container = document.createElement("div");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const root = createRoot(container);
    const readXml = () =>
      container.querySelector('[data-svg="xml"]')?.getAttribute("data-xml") ?? "";
    const rocketRig = botRigFor("rocket")!;
    const smallDurations = new Set(
      rocketRig.idle.filter((a) => a.big !== true).map((a) => Math.round(a.seconds * 1000)),
    );
    try {
      // Below 48 px, rocket idle fidget picks only its small acts (sputter / engine-test, never big liftoff/fly).
      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-rocket-small"
            choice={{ shape: "rocket", color: "#7a7a7a" }}
            state="idle"
            size={34}
            act="idle"
          />,
        );
      });
      expect(harness.animations).toHaveLength(1);
      expect(smallDurations.has(harness.animations[0]!.duration)).toBe(true);

      // Backgrounding the app stops native playback and returns to a single still SVG.
      harness.appActive = false;
      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-rocket-small"
            choice={{ shape: "rocket", color: "#7a7a7a" }}
            state="idle"
            size={34}
            act="idle"
          />,
        );
      });
      expect(harness.animations[0]!.stopped).toBe(true);
      expect(container.querySelectorAll('[data-rn="animated-view"]')).toHaveLength(0);

      // Marked states (blocked, or thinking at >= 64px) hide rig parts so "!" and dots read cleanly.
      harness.appActive = true;
      act(() => {
        root.render(
          <BotAvatar
            threadId="bot-cat-blocked"
            choice={{ shape: "cat", color: "#f8a01c" }}
            state="blocked"
            size={80}
          />,
        );
      });
      expect(readXml()).not.toContain(botRigFor("cat")!.parts[0]!.d);
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
