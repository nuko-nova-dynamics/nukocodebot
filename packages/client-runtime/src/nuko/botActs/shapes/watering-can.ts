import { hop, keys } from "../motion.ts";
import {
  type ActBody,
  type ActPart,
  type BotAct,
  type BotRig,
  type RigPart,
  bump,
  span,
  wobble,
} from "../types.ts";

/**
 * The watering can: it waters. While it works it tips onto its spout and drops fall from the rose,
 * leaving the spout where it was when they fell and dropping straight down, however the can moves
 * after. While it waits it holds up a flower for the owner. At rest it sloshes, waddles, and peeks up
 * at the sky.
 */

/** A drop hanging point up, its round end centred on (x, y). */
const drop = (x: number, y: number, r: number) =>
  `M${x} ${y - 2 * r}C${x + 0.5 * r} ${y - 1.2 * r} ${x + r} ${y - 0.6 * r} ${x + r} ${y}A${r} ${r} 0 0 1 ${x - r} ${y}C${x - r} ${y - 0.6 * r} ${x - 0.5 * r} ${y - 1.2 * r} ${x} ${y - 2 * r}Z`;

/** Where water leaves the rose, in the can's own box. */
const TIP: readonly [number, number] = [89, 50];
const WATER = "#3f9ff2";
const DROPS = ["drop1", "drop2", "drop3"] as const;
const dropParts: ReadonlyArray<RigPart> = DROPS.map((id) => ({
  id,
  layer: "front" as const,
  d: drop(TIP[0], TIP[1], 3.8),
  fill: WATER,
  origin: TIP,
  rest: { opacity: 0 },
}));

const circle = (x: number, y: number, r: number) =>
  `M${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}Z`;

/** A thick, round-ended upright stroke from (x, top) down to `bottom`. */
const stem = (x: number, top: number, bottom: number, width: number) => {
  const r = width / 2;
  return `M${x - r} ${top + r}A${r} ${r} 0 0 1 ${x + r} ${top + r}V${bottom - r}A${r} ${r} 0 0 1 ${x - r} ${bottom - r}Z`;
};

// A flower it holds up out of its top for the owner while it waits; it turns about where it leaves the can.
const BLOOM: readonly [number, number] = [47, 9];
const FLOWER_ROOT: readonly [number, number] = [47, 42];
const petals = Array.from({ length: 5 }, (_, i) => {
  const a = (i * 2 * Math.PI) / 5;
  return circle(BLOOM[0] + Math.sin(a) * 6.2, BLOOM[1] - Math.cos(a) * 6.2, 5);
}).join("");
const flowerParts: ReadonlyArray<RigPart> = (
  [
    { id: "stem", layer: "back", d: stem(47, 12, 44, 4.5), fill: "#3fae5a", origin: FLOWER_ROOT },
    {
      id: "petals",
      layer: "back",
      d: petals,
      fill: "#ff6fa8",
      stroke: "#d94683",
      strokeWidth: 1.2,
      origin: FLOWER_ROOT,
    },
    {
      id: "bud",
      layer: "back",
      d: circle(BLOOM[0], BLOOM[1], 4.2),
      fill: "#ffd23f",
      origin: FLOWER_ROOT,
    },
  ] satisfies ReadonlyArray<Omit<RigPart, "rest">>
).map((part): RigPart => ({ ...part, rest: { opacity: 0 } }));

const parts: ReadonlyArray<RigPart> = [...dropParts, ...flowerParts];

// The avatar moves about its bottom centre: offset, then turned, then squashed.
const ORIGIN = [50, 90] as const;
const rad = (body: ActBody) => ((body.rotate ?? 0) * Math.PI) / 180;

function toScreen(body: ActBody, [x, y]: readonly [number, number]) {
  const a = rad(body);
  const px = (x - ORIGIN[0]) * (body.sx ?? 1);
  const py = (y - ORIGIN[1]) * (body.sy ?? 1);
  return [
    ORIGIN[0] + (body.x ?? 0) + Math.cos(a) * px - Math.sin(a) * py,
    ORIGIN[1] + (body.y ?? 0) + Math.sin(a) * px + Math.cos(a) * py,
  ] as const;
}

function toCan(body: ActBody, [x, y]: readonly [number, number]) {
  const a = rad(body);
  const px = x - ORIGIN[0] - (body.x ?? 0);
  const py = y - ORIGIN[1] - (body.y ?? 0);
  return [
    ORIGIN[0] + (Math.cos(a) * px + Math.sin(a) * py) / (body.sx ?? 1),
    ORIGIN[1] + (-Math.sin(a) * px + Math.cos(a) * py) / (body.sy ?? 1),
  ] as const;
}

/** A drop `t` of the way through its fall (0 to 1) from where the tip was at `from`, seen while the can is at `now`. */
function falling(t: number, from: ActBody, now: ActBody, reach: number): ActPart {
  if (t <= 0 || t >= 1) return {};
  const [sx, sy] = toScreen(from, TIP);
  const [x, y] = toCan(now, [sx + 3 * t, sy + 3 * t + reach * t * t]);
  return {
    x: x - TIP[0],
    y: y - TIP[1],
    rotate: -(now.rotate ?? 0),
    scale: 0.6 + 0.4 * span(t, 0, 0.2),
    opacity: Math.min(1, t * 6) * (1 - span(t, 0.75, 1)),
  };
}

/**
 * Drops falling across [a, b] of the progress, one leaving every `every` and taking `life` to
 * fall, turn about the three drop parts. `pose` is the can's pose at any progress.
 */
function pour(
  p: number,
  a: number,
  b: number,
  every: number,
  life: number,
  pose: (p: number) => ActBody,
) {
  const out: Record<string, ActPart> = {};
  const now = pose(p);
  for (let k = 0; a + k * every + life <= b + 1e-9; k += 1) {
    const start = a + k * every;
    const t = (p - start) / life;
    if (t > 0 && t < 1) out[DROPS[k % 3]!] = falling(t, pose(start), now, 26);
  }
  return out;
}

/** Tipped by `deg`, shifted back and a touch smaller as it tips, so the spout stays in its box. */
const tipped = (deg: number): ActBody => {
  const k = Math.max(0, deg) / 14;
  return { rotate: deg, x: -4 * k, sx: 1 - 0.06 * k, sy: 1 - 0.06 * k };
};

const sloshPose = (p: number): ActBody => {
  const jump = hop(p, 0.02, 0.32, 4);
  return {
    y: jump.y,
    sx: jump.sx,
    sy: jump.sy,
    rotate: 7 * wobble(p, 0.28, 0.92, 2.5) * (1 - 0.6 * span(p, 0.3, 0.92)),
  };
};

const slosh: BotAct = {
  id: "slosh",
  seconds: 2.8,
  frame(p) {
    // A little hop sets the water inside sloshing; it rocks with it until it settles.
    const pose = sloshPose(p);
    return {
      look: { x: (pose.rotate ?? 0) / 8, y: 0.2 },
      happy: p > 0.7 && p < 0.96,
      body: pose,
    };
  },
};

const waddle: BotAct = {
  id: "waddle",
  seconds: 3.6,
  frame(p) {
    // Waddles off to its right on its flat bottom, rocking from side to side, turns, and waddles
    // home.
    const yaw = keys(p, [
      [0, 0],
      [0.08, 0.45],
      [0.44, 0.45],
      [0.54, -0.45],
      [0.88, -0.45],
      [0.98, 0],
    ]);
    const x = keys(p, [
      [0.08, 0],
      [0.44, 9],
      [0.54, 9],
      [0.88, 0],
    ]);
    const rock = 6 * (wobble(p, 0.08, 0.44, 3) + wobble(p, 0.54, 0.88, 3));
    return {
      yaw,
      look: { x: yaw * 1.6, y: 0.1 },
      body: { x, rotate: rock, y: (-1.2 * Math.abs(rock)) / 6 },
    };
  },
};

const peek: BotAct = {
  id: "peek-up",
  seconds: 3,
  frame(p) {
    // Leans back on its heel to peer up at the sky, wondering about rain, and rocks back down,
    // cheered.
    const lean = keys(p, [
      [0.04, 0],
      [0.1, 2],
      [0.3, -11],
      [0.62, -11],
      [0.78, 1.5],
      [0.88, 0],
    ]);
    return {
      look: { x: 0.2, y: -0.9 * bump(p, 0.18, 0.7) },
      happy: p > 0.7 && p < 0.94,
      body: { rotate: lean, x: (2.5 * lean) / 11, y: -1.5 * bump(p, 0.7, 0.86) },
    };
  },
};

const greet: BotAct = {
  id: "tip-hat",
  seconds: 1.8,
  frame(p) {
    // Hops and lifts its spout to the owner, like tipping a hat.
    const jump = hop(p, 0, 0.5, 6);
    return {
      happy: p > 0.12 && p < 0.9,
      look: { x: 0, y: 0 },
      body: {
        y: jump.y,
        sx: jump.sx,
        sy: jump.sy,
        rotate: keys(p, [
          [0.2, 0],
          [0.4, -9],
          [0.66, -9],
          [0.92, 0],
        ]),
      },
    };
  },
};

/** Held tipped over the plants, rocking a little with the pour. */
const workPose = (p: number): ActBody => tipped(12 + 2 * Math.sin(2 * Math.PI * p));

const working: BotAct = {
  id: "watering",
  seconds: 2.4,
  still: 0.3,
  frame(p) {
    // Working: held tipped over the plants, rocking with the pour while a steady stream of drops
    // falls from the spout.
    const now = workPose(p);
    const parts: Record<string, ActPart> = {};
    DROPS.forEach((id, i) => {
      // Each drop falls for half the loop, a third of that apart, and comes round seamlessly.
      const t = (p * 2 + i / 3) % 1;
      parts[id] = falling(t, workPose((p - t / 2 + 1) % 1), now, 26);
    });
    return { look: { x: 0.6, y: 0.7 }, body: now, parts };
  },
};

const waiting: BotAct = {
  id: "flower-up",
  seconds: 2.4,
  still: 0.375,
  frame(p) {
    // Needs the owner: holds a flower up out of its top for him and waggles it, its spout raised like a
    // hand.
    const wave = Math.sin(2 * Math.PI * 2 * p);
    const flower = { opacity: 1, rotate: 9 + 10 * wave };
    return {
      look: { x: 0, y: 0 },
      body: { rotate: -9 + 3 * wave },
      parts: { stem: flower, petals: flower, bud: flower },
    };
  },
};

const showerPose = (p: number): ActBody => {
  const jump = hop(p, 0, 0.34, 9);
  const tilt = tipped(
    keys(p, [
      [0.3, 0],
      [0.42, 16],
      [0.72, 16],
      [0.86, -4],
      [0.96, 0],
    ]),
  );
  return {
    ...tilt,
    y: jump.y,
    sx: jump.sx * (tilt.sx ?? 1),
    sy: jump.sy * (tilt.sy ?? 1),
  };
};

const done: BotAct = {
  id: "shower",
  seconds: 2.5,
  frame(p) {
    // A happy hop, then a generous shower from the spout, and a wiggle as it rights itself.
    return {
      happy: p > 0.06 && p < 0.96,
      body: showerPose(p),
      parts: pour(p, 0.42, 0.9, 0.05, 0.15, showerPose),
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [slosh, waddle, peek],
  greet,
  working,
  waiting,
  done,
};
