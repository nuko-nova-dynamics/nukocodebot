import { nukoNotifyComposerTyping } from "@t3tools/client-runtime/nuko/composer-typing";
import { nukoReportSendFailed } from "@t3tools/shared/nuko/sendFailures";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  reduceMotion: false,
  /** Each spring started: which move it ends, by its stiffness. */
  springs: [] as number[],
  /** Timings stopped and springs started, in order. */
  events: [] as string[],
}));

vi.mock("../../lib/appState", () => ({
  useReduceMotionEnabled: () => harness.reduceMotion,
  useAppActive: () => true,
}));

vi.mock("./useBotFidget", () => ({ useBotScreenActive: () => true }));

vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));

vi.mock("react-native", async () => {
  const { useState } = await import("react");
  class FakeValue {
    constructor(public value: number) {}
    setValue(next: number) {
      this.value = next;
    }
    interpolate() {
      return new FakeValue(0);
    }
  }
  type Anim = { start: (cb?: () => void) => void; stop: () => void };
  const inert = (): Anim => ({ start: () => {}, stop: () => harness.events.push("stop") });
  const all = (items: Anim[]): Anim => ({
    start: () => items.forEach((item) => item.start()),
    stop: () => items.forEach((item) => item.stop()),
  });
  return {
    View: (props: { children?: ReactNode; testID?: string }) => (
      <div data-testid={props.testID}>{props.children}</div>
    ),
    Easing: { bezier: () => (t: number) => t },
    // Stable for the mount, as React Native's is.
    useAnimatedValue: (initial: number) => useState(() => new FakeValue(initial))[0],
    Animated: {
      View: (props: { children?: ReactNode; testID?: string }) => (
        <div data-testid={props.testID}>{props.children}</div>
      ),
      multiply: () => new FakeValue(0),
      timing: inert,
      delay: inert,
      loop: (inner: Anim) => inner,
      sequence: all,
      parallel: all,
      spring: (_value: unknown, config: { stiffness: number }) => ({
        start: () => {
          harness.springs.push(config.stiffness);
          harness.events.push(`spring:${config.stiffness}`);
        },
        stop: () => {},
      }),
    },
  };
});

import { NUKO_SPRINGS } from "@t3tools/shared/nuko/motionTokens";
import { BOT_DOZE_AFTER_MS, BotAvatarFeedback } from "./BotAvatarFeedback";

const BOT = "bot-feedback";
const PERK = NUKO_SPRINGS.bouncy.spring.stiffness;
const SHAKE = NUKO_SPRINGS.wobbly.spring.stiffness;
const GENTLE = NUKO_SPRINGS.gentle.spring.stiffness;

let container: HTMLDivElement;
let root: Root;

function show(props: { readonly idle: boolean; readonly poked?: boolean }) {
  act(() => {
    root.render(
      <BotAvatarFeedback threadId={BOT} idle={props.idle} size={24} poked={props.poked}>
        <span>avatar</span>
      </BotAvatarFeedback>,
    );
  });
}
const dozing = () => container.querySelector('[data-testid="bot-doze-z"]') !== null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  harness.reduceMotion = false;
  harness.springs.length = 0;
  harness.events.length = 0;
});

it("perks up when the user starts typing to this Bot, not another, once per burst", () => {
  show({ idle: true });
  act(() => nukoNotifyComposerTyping("another-bot"));
  expect(harness.springs).toEqual([]);
  act(() => nukoNotifyComposerTyping(BOT));
  act(() => nukoNotifyComposerTyping(BOT));
  expect(harness.springs).toEqual([PERK]);
});

it("shakes when a send to this Bot fails, not another Bot's", () => {
  show({ idle: true });
  act(() => nukoReportSendFailed("another-bot"));
  expect(harness.springs).toEqual([]);
  act(() => nukoReportSendFailed(BOT));
  expect(harness.springs).toEqual([SHAKE]);
});

it("dozes once idle and left alone, and wakes when the user types or taps it", () => {
  vi.useFakeTimers();
  show({ idle: true });
  act(() => vi.advanceTimersByTime(BOT_DOZE_AFTER_MS - 1));
  expect(dozing()).toBe(false);
  act(() => vi.advanceTimersByTime(1));
  expect(dozing()).toBe(true);
  act(() => nukoNotifyComposerTyping(BOT));
  expect(dozing()).toBe(false);

  act(() => vi.advanceTimersByTime(BOT_DOZE_AFTER_MS));
  expect(dozing()).toBe(true);
  show({ idle: true, poked: true });
  expect(dozing()).toBe(false);
});

it("stops the doze's loops before springing out of the pose, and not after", () => {
  vi.useFakeTimers();
  show({ idle: true });
  act(() => vi.advanceTimersByTime(BOT_DOZE_AFTER_MS));
  harness.events.length = 0;
  act(() => nukoNotifyComposerTyping(BOT));
  const wakeAt = harness.events.indexOf(`spring:${GENTLE}`);
  expect(wakeAt).toBeGreaterThan(0);
  expect(harness.events.slice(0, wakeAt)).toContain("stop");
  expect(harness.events.slice(wakeAt)).not.toContain("stop");
});

it("does not doze while the Bot is busy, and wakes when it gets busy", () => {
  vi.useFakeTimers();
  show({ idle: false });
  act(() => vi.advanceTimersByTime(BOT_DOZE_AFTER_MS * 2));
  expect(dozing()).toBe(false);
  show({ idle: true });
  act(() => vi.advanceTimersByTime(BOT_DOZE_AFTER_MS));
  expect(dozing()).toBe(true);
  show({ idle: false });
  expect(dozing()).toBe(false);
});

it("keeps still under Reduce Motion: no perk, shake or doze", () => {
  vi.useFakeTimers();
  harness.reduceMotion = true;
  show({ idle: true });
  act(() => nukoNotifyComposerTyping(BOT));
  act(() => nukoReportSendFailed(BOT));
  act(() => vi.advanceTimersByTime(BOT_DOZE_AFTER_MS * 2));
  expect(harness.springs).toEqual([]);
  expect(dozing()).toBe(false);
});
