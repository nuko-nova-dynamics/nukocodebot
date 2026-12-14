import {
  BOT_ACT_EASE_S,
  botRestingPose,
  botRigFor,
  botRigs,
  type BotAct,
  type BotRig,
} from "@t3tools/client-runtime/nuko/bot-acts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildLoopTrack,
  buildOneShotTrack,
  buildSettleTrack,
  framesDiffer,
  resetBotActSlots,
  takeBotActSlot,
  type MobileActTrack,
  type ScalarTrack,
} from "./botActTrack";

const DEG_RE = /^-?\d+(?:\.\d+)?deg$/;

function assertValidScalarNumber(
  track: ScalarTrack<number>,
  length: number,
  check?: (value: number) => void,
) {
  if (track.kind === "static") {
    expect(Number.isFinite(track.value)).toBe(true);
    check?.(track.value);
    return;
  }
  expect(track.outputRange.length).toBe(length);
  for (const value of track.outputRange) {
    expect(Number.isFinite(value)).toBe(true);
    check?.(value);
  }
}

function assertValidScalarDeg(track: ScalarTrack<string>, length: number) {
  const check = (value: string) => {
    expect(value).toMatch(DEG_RE);
    expect(value).not.toBe("-0deg");
  };
  if (track.kind === "static") {
    check(track.value);
    return;
  }
  expect(track.outputRange.length).toBe(length);
  for (const value of track.outputRange) check(value);
}

function assertValidTrack(track: MobileActTrack) {
  const len = track.inputRange.length;
  expect(len).toBeGreaterThanOrEqual(2);
  expect(track.inputRange[0]).toBe(0);
  expect(track.inputRange[len - 1]).toBe(1);
  for (let i = 1; i < len; i += 1) {
    expect(track.inputRange[i]!).toBeGreaterThan(track.inputRange[i - 1]!);
  }

  assertValidScalarNumber(track.body.x, len);
  assertValidScalarNumber(track.body.y, len);
  assertValidScalarDeg(track.body.rotate, len);
  assertValidScalarNumber(track.body.sx, len, (v) =>
    expect(Math.abs(v)).toBeGreaterThanOrEqual(0.001),
  );
  assertValidScalarNumber(track.body.sy, len, (v) =>
    expect(Math.abs(v)).toBeGreaterThanOrEqual(0.001),
  );

  for (const part of [...track.backParts, ...track.frontParts]) {
    if (part.kind !== "animated") continue;
    assertValidScalarNumber(part.x, len);
    assertValidScalarNumber(part.y, len);
    assertValidScalarDeg(part.rotate, len);
    assertValidScalarNumber(part.sx, len, (v) => expect(Math.abs(v)).toBeGreaterThanOrEqual(0.001));
    assertValidScalarNumber(part.sy, len, (v) => expect(Math.abs(v)).toBeGreaterThanOrEqual(0.001));
    assertValidScalarNumber(part.opacity, len, (v) => {
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    });
  }

  if (track.loop) {
    // Looping tracks pin their final keyframe to their first so Animated.loop wraps without a jump.
    const checkPinned = <T>(scalar: ScalarTrack<T>) => {
      if (scalar.kind === "animated") {
        expect(scalar.outputRange[scalar.outputRange.length - 1]).toBe(scalar.outputRange[0]);
      }
    };
    checkPinned(track.body.x);
    checkPinned(track.body.y);
    checkPinned(track.body.rotate);
    checkPinned(track.body.sx);
    checkPinned(track.body.sy);
    for (const part of [...track.backParts, ...track.frontParts]) {
      if (part.kind !== "animated") continue;
      checkPinned(part.x);
      checkPinned(part.y);
      checkPinned(part.rotate);
      checkPinned(part.sx);
      checkPinned(part.sy);
      checkPinned(part.opacity);
    }
  }
}

describe("botActTrack", () => {
  const rigs = [...botRigs()].map(([shape, rig]): { shape: string; rig: BotRig } => ({
    shape,
    rig,
  }));
  const allActs = rigs.flatMap(({ shape, rig }) => {
    const entries: Array<{ name: string; kind: string; rig: BotRig; act: BotAct }> = rig.idle.map(
      (act) => ({ name: `${shape} idle ${act.id}`, kind: "idle", rig, act }),
    );
    for (const kind of ["greet", "working", "waiting", "done"] as const) {
      const act = rig[kind];
      if (act !== undefined) entries.push({ name: `${shape} ${kind} ${act.id}`, kind, rig, act });
    }
    return entries;
  });

  it.each(allActs)("compiles valid native-driver keyframes for $name", ({ kind, rig, act }) => {
    const track =
      kind === "working" || kind === "waiting"
        ? buildLoopTrack({ rig, act, startPhase: act.still ?? 0.3, unit: 0.48 })
        : buildOneShotTrack({ rig, act, from: null, rest: null, unit: 0.48, runKey: 1 });
    assertValidTrack(track);
  });

  it("culls invisible parts during rocket waiting loop and keeps flame visible during working loop", () => {
    const rocket = botRigFor("rocket")!;
    const waitingTrack = buildLoopTrack({
      rig: rocket,
      act: rocket.waiting!,
      startPhase: rocket.waiting!.still ?? 0.375,
      unit: 0.8,
    });
    const waitById = new Map(
      [...waitingTrack.backParts, ...waitingTrack.frontParts].map((p) => [p.part.id, p]),
    );
    expect(waitById.get("fin")?.kind).toBe("animated");
    expect(waitById.get("flame")?.kind).toBe("hidden");
    expect(waitById.get("core")?.kind).toBe("hidden");
    expect(waitById.get("smokeL")?.kind).toBe("hidden");

    const workingTrack = buildLoopTrack({
      rig: rocket,
      act: rocket.working!,
      startPhase: rocket.working!.still ?? 0.25,
      unit: 0.8,
    });
    const workById = new Map(
      [...workingTrack.backParts, ...workingTrack.frontParts].map((p) => [p.part.id, p]),
    );
    expect(workById.get("flame")?.kind).toBe("animated");
    expect(workById.get("core")?.kind).toBe("animated");
    expect(workById.get("fin")?.kind).toBe("static");
  });

  it("appends a smooth settle tail when a one-shot returns to a resting pose", () => {
    const cat = botRigFor("cat")!;
    const workingRest = botRestingPose(cat, "working")!;
    const greet = cat.greet!;
    const track = buildOneShotTrack({
      rig: cat,
      act: greet,
      from: workingRest,
      rest: workingRest,
      unit: 0.8,
      runKey: 1,
    });
    expect(track.durationMs).toBe(Math.round((greet.seconds + BOT_ACT_EASE_S) * 1000));
    expect(framesDiffer(cat, track.sampleAt(0), workingRest)).toBe(false);
    expect(framesDiffer(cat, track.endFrame, workingRest)).toBe(false);
  });

  it("builds a smooth settle track between resting and interrupted frames", () => {
    const cat = botRigFor("cat")!;
    const workingRest = botRestingPose(cat, "working")!;
    const settle = buildSettleTrack({
      rig: cat,
      from: workingRest,
      to: null,
      unit: 0.8,
      key: 2,
    });
    assertValidTrack(settle);
    expect(framesDiffer(cat, settle.sampleAt(0), workingRest)).toBe(false);
    expect(framesDiffer(cat, settle.sampleAt(BOT_ACT_EASE_S), null)).toBe(false);
  });

  it("caps concurrent fidget act slots at two within the window", () => {
    resetBotActSlots();
    expect(takeBotActSlot(1_000)).toBe(true);
    expect(takeBotActSlot(1_500)).toBe(true);
    expect(takeBotActSlot(2_000)).toBe(false);
    // Once the first slot ages past 4500ms, another avatar may start.
    expect(takeBotActSlot(5_600)).toBe(true);
    resetBotActSlots();
  });
});
