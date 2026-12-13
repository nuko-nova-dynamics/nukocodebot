import { hop, keys } from "../motion.ts";
import { type BotAct, type BotRig, type RigPart, bump, span, wobble } from "../types.ts";

/**
 * The barbell: it gets lifted. It presses up and strains at the top, wobbles off balance like a
 * loaded bar, turns to show its round plates, and sweats.
 */

/** A drop of sweat or water hanging point up, its round end centred on (x, y). */
const drop = (x: number, y: number, r: number) =>
  `M${x} ${y - 2 * r}C${x + 0.5 * r} ${y - 1.2 * r} ${x + r} ${y - 0.6 * r} ${x + r} ${y}A${r} ${r} 0 0 1 ${x - r} ${y}C${x - r} ${y - 0.6 * r} ${x - 0.5 * r} ${y - 1.2 * r} ${x} ${y - 2 * r}Z`;

/** A short upright stroke from (x, top) down to `bottom`. */
const dash = (x: number, top: number, bottom: number, width: number) => {
  const r = width / 2;
  return `M${x - r} ${top + r}A${r} ${r} 0 0 1 ${x + r} ${top + r}V${bottom - r}A${r} ${r} 0 0 1 ${x - r} ${bottom - r}Z`;
};

const parts: ReadonlyArray<RigPart> = [
  {
    id: "lift",
    layer: "back",
    d: dash(38, 72, 84, 5) + dash(50, 72, 88, 5) + dash(62, 72, 84, 5),
    fill: "shade",
    origin: [50, 72],
    rest: { opacity: 0 },
  },
  {
    id: "sweat",
    layer: "front",
    d: drop(66, 30, 3.6),
    fill: "#4fb0f0",
    origin: [66, 30],
    rest: { opacity: 0 },
  },
  // A water bottle it stands up on its raised end while it waits: "break time?"
  {
    id: "bottle",
    layer: "back",
    d: "M72 -1H77Q80 -1 80 2V14Q80 17 77 17H71Q68 17 68 14V2Q68 -1 71 -1Z",
    fill: "#3d9be9",
    stroke: "#226fb3",
    strokeWidth: 1.3,
    origin: [74, 18],
    rest: { opacity: 0 },
  },
  {
    id: "cap",
    layer: "back",
    d: "M71.5 -7H76.5Q78 -7 78 -5.5V-0.5H70V-5.5Q70 -7 71.5 -7Z",
    fill: "#eef2f6",
    stroke: "#226fb3",
    strokeWidth: 1.3,
    origin: [74, 18],
    rest: { opacity: 0 },
  },
];

/** A press across [a, b]: a dip, a stretch up to `height`, a strained hold, and a squashed set-down. */
function press(p: number, a: number, b: number, height: number) {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return { y: 0, sx: 1, sy: 1, strain: 0 };
  const dip = bump(t, 0, 0.16);
  const y = keys(t, [
    [0.12, 0],
    [0.36, -height],
    [0.64, -height],
    [0.88, 0],
  ]);
  const up = bump(t, 0.14, 0.38);
  const land = bump(t, 0.86, 1);
  return {
    y: y + 1.2 * dip,
    sx: 1 + 0.05 * dip - 0.03 * up + 0.06 * land,
    sy: 1 - 0.07 * dip + 0.05 * up - 0.08 * land,
    strain: bump(t, 0.36, 0.66),
  };
}

const reps: BotAct = {
  id: "reps",
  seconds: 3.6,
  frame(p) {
    // Two presses: up, shaking with the strain at the top, and back down; the second one harder.
    const first = press(p, 0.02, 0.46, 6);
    const second = press(p, 0.5, 0.96, 5);
    const strain = first.strain + 1.4 * second.strain;
    const shake = Math.sin(p * 3.6 * 2 * Math.PI * 9);
    return {
      look: { x: 0, y: -0.7 * (bump(p, 0.04, 0.42) + bump(p, 0.52, 0.92)) },
      ...(strain > 0.4 ? { eyes: "closed" as const } : {}),
      happy: p > 0.92,
      body: {
        y: first.y + second.y,
        sx: first.sx * second.sx,
        sy: first.sy * second.sy,
        rotate: 1.2 * strain * shake,
      },
    };
  },
};

const balance: BotAct = {
  id: "balance",
  seconds: 3,
  frame(p) {
    // Off balance like an uneven bar: dips left, overcorrects right, and wobbles level.
    const tilt = keys(p, [
      [0.04, 0],
      [0.2, -9],
      [0.38, 7],
      [0.54, -3.5],
      [0.68, 1.2],
      [0.8, 0],
    ]);
    return {
      look: { x: tilt / 9, y: 0.3 },
      happy: p > 0.78 && p < 0.96,
      body: { rotate: tilt, y: (-0.6 * Math.abs(tilt)) / 11 },
    };
  },
};

const sweat: BotAct = {
  id: "sweat",
  seconds: 3,
  frame(p) {
    // Catching its breath after a set: heaves twice, a bead of sweat runs off it, and it shakes it
    // off with a pleased "phew".
    const heave = bump(p, 0.04, 0.24) + bump(p, 0.24, 0.44);
    const run = span(p, 0.2, 0.7);
    const shown = run > 0 && run < 1;
    const fall = keys(run, [
      [0, 0],
      [0.55, 10],
      [1, 62],
    ]);
    return {
      look: { x: 0.3, y: -0.3 * heave },
      happy: p > 0.72 && p < 0.96,
      body: {
        sx: 1 + 0.03 * heave,
        sy: 1 + 0.04 * heave,
        rotate: 3 * wobble(p, 0.7, 0.94, 2),
      },
      parts: {
        sweat: shown
          ? {
              y: fall,
              x: 4 * span(run, 0.5, 1),
              scale: 0.5 + 0.5 * span(run, 0, 0.15),
              opacity: Math.min(1, run * 8) * (1 - span(run, 0.8, 1)),
            }
          : {},
      },
    };
  },
};

const thud: BotAct = {
  id: "thud",
  seconds: 2.8,
  frame(p) {
    // Heavy: hauled up slowly, a breath at the top, then dropped. It lands with a thud, bounces
    // once, and rattles still.
    const y = keys(p, [
      [0.04, 0],
      [0.4, -8],
      [0.5, -8.4],
      [0.6, 0],
      [0.68, -1.6],
      [0.76, 0],
    ]);
    const thud = bump(p, 0.58, 0.68);
    const rattle = wobble(p, 0.66, 0.9, 3);
    return {
      look: {
        x: 0,
        y: keys(p, [
          [0.04, 0],
          [0.4, -0.6],
          [0.56, 0.6],
          [0.9, 0],
        ]),
      },
      happy: p > 0.6 && p < 0.86,
      body: {
        y,
        sx: 1 + 0.12 * thud - 0.02 * bump(p, 0.04, 0.4),
        sy: 1 - 0.14 * thud + 0.03 * bump(p, 0.04, 0.4),
        rotate: 2 * rattle,
      },
    };
  },
};

const greet: BotAct = {
  id: "hello-lift",
  seconds: 1.6,
  frame(p) {
    // Hops up toward the owner and rocks hello.
    const jump = hop(p, 0, 0.55, 7);
    return {
      happy: p > 0.12 && p < 0.9,
      look: { x: 0, y: 0 },
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: 6 * wobble(p, 0.45, 0.95, 1) },
    };
  },
};

const working: BotAct = {
  id: "steady-reps",
  seconds: 2.2,
  still: 0.5,
  frame(p) {
    // Working: full reps, higher than any idle lift: a dip, a press up with eyes squeezed and a
    // shake of effort at the top, and a squashed set-down.
    const rep = press(p, 0.02, 0.98, 10);
    const shake = Math.sin(2 * Math.PI * 18 * p);
    return {
      look: { x: 0, y: rep.y < -3 ? -0.6 : 0.4 },
      ...(rep.strain > 0.4 ? { eyes: "closed" as const } : {}),
      body: {
        y: rep.y,
        sx: rep.sx * (1 - 0.03 * rep.strain),
        sy: rep.sy * (1 + 0.04 * rep.strain),
        rotate: 1.4 * rep.strain * shake,
      },
      // Motion marks trail under it while it is up, so even a still frame reads as a lift.
      parts: {
        lift: {
          opacity: Math.min(1, Math.max(0, -rep.y / 5)),
          sy: 0.6 + 0.4 * Math.min(1, Math.max(0, -rep.y / 10)),
        },
      },
    };
  },
};

const waiting: BotAct = {
  id: "bottle-up",
  seconds: 2.4,
  still: 0.375,
  frame(p) {
    // Needs the owner: stands a water bottle up on one end, raises that end like a hand, and waggles
    // it at him, "break time?"
    const wave = Math.sin(2 * Math.PI * 2 * p);
    const bottle = { opacity: 1, rotate: 8 - 8 * wave };
    return {
      look: { x: 0, y: 0 },
      body: { rotate: -8 + 3 * wave },
      parts: { bottle, cap: bottle },
    };
  },
};

const done: BotAct = {
  id: "overhead",
  seconds: 2.5,
  frame(p) {
    // A full lift overhead, held with a proud shake, then set down with a solid thud.
    const lift = press(p, 0, 0.94, 10);
    return {
      happy: p > 0.28 && p < 0.96,
      body: {
        y: lift.y,
        sx: lift.sx,
        sy: lift.sy,
        rotate: 5 * wobble(p, 0.36, 0.6, 2),
      },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [reps, balance, sweat, thud],
  greet,
  working,
  waiting,
  done,
};
