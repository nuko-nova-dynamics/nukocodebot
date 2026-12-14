import { BOT_AVATAR_GALLERY, botAvatarFor, botAvatarFrameSvg } from "../../state/botAvatar.ts";
import { describe, expect, it } from "vite-plus/test";

import { botActFor, botRestingPose, botRigDefinition, botRigFor, botRigs } from "./rigs.ts";
import {
  BOT_ACT_EXPRESSIONS,
  BOT_ACT_VIEWBOX_PAD,
  blendActFrame,
  botPartFillColor,
  botRiggedStillSvg,
  resolvePartPose,
} from "./stage.ts";
import type { ActFrame, BotAct, BotRig } from "./types.ts";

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
  it("covers every gallery shape in the explicit registry", () => {
    const shapes = new Set(BOT_AVATAR_GALLERY.map((avatar) => avatar.definition.id));
    expect(botRigs().size).toBe(shapes.size);
    for (const shape of botRigs().keys()) expect(shapes).toContain(shape);
    for (const shape of shapes) expect(botRigFor(shape)).toBeDefined();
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

describe("Bot act stage helpers", () => {
  it("resolves every symbolic fill to a concrete #rrggbb hex color", () => {
    expect(botPartFillColor("body", "#ff6a1a")).toBe("#ff6a1a");
    expect(botPartFillColor("ink", "#ff6a1a")).toBe("#151515");
    expect(botPartFillColor("light", "#ff6a1a")).toBe("#ffffff");
    expect(botPartFillColor("#123456", "#ff6a1a")).toBe("#123456");
    const shade = botPartFillColor("shade", "#f4f4f4");
    expect(shade).toMatch(/^#[0-9a-f]{6}$/);
    expect(shade).not.toBe("#f4f4f4");
  });

  it("composes rigged still SVGs with padded viewBox, back/front parts, and resting poses", () => {
    const cat = botAvatarFor("bot-cat", { shape: "cat", color: "#f8a01c" });
    const catRig = botRigFor("cat")!;
    const riggedCat = { definition: botRigDefinition(cat.definition, catRig), color: cat.color };
    const idleSvg = botRiggedStillSvg(riggedCat, catRig, "idle", "neutral", null, {
      centered: true,
    });
    const workingPose = botRestingPose(catRig, "working");
    const workingSvg = botRiggedStillSvg(riggedCat, catRig, "idle", "neutral", workingPose, {
      centered: true,
    });
    const waitingPose = botRestingPose(catRig, "waiting");
    const waitingSvg = botRiggedStillSvg(riggedCat, catRig, "waiting", "neutral", waitingPose, {
      centered: true,
    });
    const blockedSvg = botRiggedStillSvg(riggedCat, catRig, "blocked", "neutral", null, {
      centered: true,
      marked: true,
    });
    const span = 100 + 2 * BOT_ACT_VIEWBOX_PAD;
    expect(idleSvg).toContain(
      `viewBox="${-BOT_ACT_VIEWBOX_PAD} ${-BOT_ACT_VIEWBOX_PAD} ${span} ${span}"`,
    );
    expect(workingSvg).not.toBe(idleSvg);
    expect(waitingSvg).not.toBe(idleSvg);
    // Marked state hides rig parts (such as the cat's legs/tail).
    expect(blockedSvg).not.toContain(catRig.parts[0]!.d);
    expect(idleSvg).toContain(catRig.parts[0]!.d);

    const rocket = botAvatarFor("bot-rocket", { shape: "rocket", color: "#7a7a7a" });
    const rocketRig = botRigFor("rocket")!;
    const riggedRocket = {
      definition: botRigDefinition(rocket.definition, rocketRig),
      color: rocket.color,
    };
    const rocketIdle = botRiggedStillSvg(riggedRocket, rocketRig, "idle", "neutral", null, {
      centered: true,
    });
    const rocketWorking = botRiggedStillSvg(
      riggedRocket,
      rocketRig,
      "idle",
      "neutral",
      botRestingPose(rocketRig, "working"),
      { centered: true },
    );
    // Rocket flame is hidden at idle and visible when working.
    expect(rocketIdle).not.toContain("#ff7a1a");
    expect(rocketWorking).toContain("#ff7a1a");
  });

  it("blends frames smoothly and supports custom eye expressions and yaw in botAvatarFrameSvg", () => {
    const catRig = botRigFor("cat")!;
    const working = botRestingPose(catRig, "working")!;
    const mid = blendActFrame(catRig, null, working, 0.5);
    const fullPose = resolvePartPose(catRig.parts[5]!, working.parts?.frontL);
    const midPose = resolvePartPose(catRig.parts[5]!, mid.parts?.frontL);
    expect(midPose.rotate).toBeCloseTo(fullPose.rotate / 2, 4);

    const cat = botAvatarFor("bot-cat", { shape: "cat", color: "#f8a01c" });
    const plain = botAvatarFrameSvg(cat, { state: "idle", mood: "neutral", time: 1, stateAge: 1 });
    const closed = botAvatarFrameSvg(cat, {
      state: BOT_ACT_EXPRESSIONS.closed,
      mood: "neutral",
      time: 1,
      stateAge: 1,
    });
    const turned = botAvatarFrameSvg(cat, {
      state: "idle",
      mood: "neutral",
      time: 1,
      stateAge: 1,
      view: { yaw: 0.35, pitch: 0 },
    });
    expect(closed).not.toBe(plain);
    expect(turned).not.toBe(plain);
  });
});
