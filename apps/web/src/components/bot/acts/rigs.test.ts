import { BOT_AVATAR_GALLERY } from "@t3tools/client-runtime/state/bot-avatar";
import { describe, expect, it } from "vite-plus/test";

import { botActFor, botRestingPose, botRigFor, botRigs } from "./rigs";
import type { ActFrame, BotAct, BotRig } from "./types";

const acts = (rig: BotRig): ReadonlyArray<[string, BotAct]> => [
  ...rig.idle.map((act): [string, BotAct] => ["idle", act]),
  ...(["greet", "working", "waiting", "done"] as const).flatMap((kind): Array<[string, BotAct]> => {
    const act = rig[kind];
    return act === undefined ? [] : [[kind, act]];
  }),
];

/** The change from one frame to another, as a frame, so offRest measures it. */
function between(a: ActFrame, b: ActFrame): ActFrame {
  const diff = (x: number | undefined, y: number | undefined, rest: number) =>
    (y ?? rest) - (x ?? rest);
  const ids = new Set([...Object.keys(a.parts ?? {}), ...Object.keys(b.parts ?? {})]);
  return {
    body: {
      x: diff(a.body?.x, b.body?.x, 0),
      y: diff(a.body?.y, b.body?.y, 0),
      rotate: diff(a.body?.rotate, b.body?.rotate, 0),
      sx: 1 + diff(a.body?.sx, b.body?.sx, 1),
      sy: 1 + diff(a.body?.sy, b.body?.sy, 1),
    },
    yaw: diff(a.yaw, b.yaw, 0),
    parts: Object.fromEntries(
      [...ids].map((id) => {
        const x = a.parts?.[id];
        const y = b.parts?.[id];
        return [
          id,
          {
            x: diff(x?.x, y?.x, 0),
            y: diff(x?.y, y?.y, 0),
            rotate: diff(x?.rotate, y?.rotate, 0),
            scale: 1 + diff(x?.scale, y?.scale, 1),
            sx: 1 + diff(x?.sx, y?.sx, 1),
            sy: 1 + diff(x?.sy, y?.sy, 1),
          },
        ];
      }),
    ),
  };
}

/** How far a frame is from rest: the largest offset, turn or squash anywhere in it. */
function offRest(frame: ActFrame): number {
  const body = frame.body ?? {};
  const parts = Object.values(frame.parts ?? {});
  return Math.max(
    Math.abs(body.x ?? 0),
    Math.abs(body.y ?? 0),
    Math.abs(body.rotate ?? 0),
    Math.abs((body.sx ?? 1) - 1) * 100,
    Math.abs((body.sy ?? 1) - 1) * 100,
    Math.abs(frame.yaw ?? 0) * 100,
    ...parts.map((part) =>
      Math.max(
        Math.abs(part.x ?? 0),
        Math.abs(part.y ?? 0),
        Math.abs(part.rotate ?? 0),
        Math.abs((part.scale ?? 1) - 1) * 100,
        Math.abs((part.sx ?? 1) - 1) * 100,
        Math.abs((part.sy ?? 1) - 1) * 100,
      ),
    ),
  );
}

describe("Bot rigs", () => {
  it("are named after gallery shapes", () => {
    const shapes = new Set(BOT_AVATAR_GALLERY.map((avatar) => avatar.definition.id));
    for (const shape of botRigs().keys()) expect(shapes).toContain(shape);
    expect(botRigFor("cat")).toBeDefined();
  });

  const rigs = [...botRigs()].map(([shape, rig]) => ({ shape, rig }));
  const cases = rigs.flatMap(({ shape, rig }) =>
    acts(rig).map(([kind, act]) => ({ name: `${shape} ${kind} ${act.id}`, kind, act, rig })),
  );

  it.each(rigs)("$shape has idle acts to pick from, in turn", ({ rig }) => {
    expect(rig.idle.length).toBeGreaterThan(0);
    expect(botActFor(rig, "idle", rig.idle.length)).toBe(rig.idle[0]);
    expect(botActFor(rig, "idle", -1)).toBe(rig.idle[rig.idle.length - 1]);
  });

  it.each(rigs)("$shape has small idle acts for a sidebar row, without its big ones", ({ rig }) => {
    const small = rig.idle.filter((act) => act.big !== true);
    expect(small.length).toBeGreaterThan(0);
    for (let pick = 0; pick < rig.idle.length * 2; pick += 1) {
      expect(botActFor(rig, "idle", pick, true)?.big).not.toBe(true);
    }
  });

  it.each(rigs)("$shape rests in a pose that shows it is working or waiting", ({ rig }) => {
    for (const state of ["working", "waiting"]) {
      const pose = botRestingPose(rig, state);
      if (pose !== null) expect(offRest(pose)).toBeGreaterThan(1);
    }
    expect(botRestingPose(rig, "idle")).toBeNull();
  });

  const once = cases.filter(({ kind }) => kind !== "working" && kind !== "waiting");
  const loops = cases.filter(({ kind }) => kind === "working" || kind === "waiting");

  it.each(once)("$name starts and ends at rest", ({ act }) => {
    expect(offRest(act.frame(0))).toBeLessThan(0.05);
    expect(offRest(act.frame(1))).toBeLessThan(0.05);
  });

  // A loop eases in from whatever is on screen, so it may hold a pose, but its end must meet its start.
  it.each(loops)("$name loops without a jump", ({ act }) => {
    expect(offRest(between(act.frame(0), act.frame(1)))).toBeLessThan(0.05);
  });

  it.each(cases)("$name moves only its rig's parts", ({ act, rig }) => {
    const ids = new Set(rig.parts.map((part) => part.id));
    const moved = Array.from({ length: 21 }, (_, step) =>
      Object.keys(act.frame(step / 20).parts ?? {}),
    ).flat();
    for (const id of moved) expect(ids).toContain(id);
  });

  it.each(cases)("$name stays short", ({ kind, act }) => {
    expect(act.seconds).toBeGreaterThan(0);
    expect(act.seconds).toBeLessThanOrEqual(kind === "done" ? 2.6 : 4.2);
  });
});
