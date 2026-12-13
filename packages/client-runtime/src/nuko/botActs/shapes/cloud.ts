import { hop, keys } from "../motion.ts";
import {
  type ActPart,
  type BotAct,
  type BotRig,
  type RigPart,
  bump,
  span,
  wobble,
} from "../types.ts";

/**
 * The cloud: it drifts, naps, rains and lets the sun out. Three raindrops wait behind its flat
 * bottom and fall from it while it works; a sun sits hidden behind its top right and rises when the
 * cloud is happy; a puffy arm hides behind its right side and comes up to wave at the owner.
 */

const WATER = "#3d8ef0";
const SUN = "#ffb52e";

// A teardrop 11 wide and 16 tall around (x, y), point up.
const drop = (x: number, y: number) =>
  `M${x} ${y - 8.5}C${x + 1.8} ${y - 4.3} ${x + 5.5} ${y - 0.6} ${x + 5.5} ${y + 2.4}A5.5 5.5 0 0 1 ${x - 5.5} ${y + 2.4}C${x - 5.5} ${y - 0.6} ${x - 1.8} ${y - 4.3} ${x} ${y - 8.5}Z`;
const circle = (x: number, y: number, r: number) =>
  `M${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}Z`;

// A puffy arm hanging from its shoulder, ending in a round puff, hidden behind the cloud.
const ARM = "M74 52A4.5 4.5 0 0 1 83 52V64A6.5 6.5 0 1 1 74 64Z";

const parts: ReadonlyArray<RigPart> = [
  {
    id: "arm",
    layer: "back",
    d: ARM,
    fill: "body",
    stroke: "shade",
    strokeWidth: 1.6,
    origin: [78.5, 52],
    rest: { opacity: 0 },
  },
  {
    id: "sun",
    layer: "back",
    d: circle(70, 36, 15),
    fill: SUN,
    origin: [70, 36],
    rest: { opacity: 0 },
  },
  {
    id: "dropL",
    layer: "back",
    d: drop(32, 68),
    fill: WATER,
    origin: [32, 68],
    rest: { opacity: 0 },
  },
  {
    id: "dropM",
    layer: "back",
    d: drop(50, 68),
    fill: WATER,
    origin: [50, 68],
    rest: { opacity: 0 },
  },
  {
    id: "dropR",
    layer: "back",
    d: drop(68, 68),
    fill: WATER,
    origin: [68, 68],
    rest: { opacity: 0 },
  },
];

/** One drop falling across [a, b] of the progress: out of the cloud's bottom, down, and gone. */
function fall(p: number, a: number, b: number): ActPart {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return { opacity: 0 };
  return {
    y: 26 * t * t + 4 * t,
    opacity: Math.min(1, t * 5) * Math.min(1, (1 - t) * 4),
    sy: 1 + 0.15 * t,
  };
}

/** The sun risen by `rise` (0 hidden behind the cloud, 1 up and out). */
function sun(rise: number): ActPart {
  if (rise <= 0.01) return { opacity: 0 };
  return {
    opacity: Math.min(1, rise * 4),
    y: 12 - 24 * rise,
    x: 6 * rise,
    scale: 0.8 + 0.2 * rise,
  };
}

const drift: BotAct = {
  id: "drift",
  seconds: 3.8,
  frame(p) {
    // Drifts off on the breeze, stretched long the way it goes, then drifts home.
    const x = keys(p, [
      [0.06, 0],
      [0.44, 9],
      [0.56, 9],
      [0.94, 0],
    ]);
    const go = bump(p, 0.06, 0.44) - bump(p, 0.56, 0.94);
    return {
      look: { x: go, y: 0 },
      body: {
        x,
        y: -2 * bump(p, 0.06, 0.94),
        rotate: 3 * go,
        sx: 1 + 0.05 * Math.abs(go),
        sy: 1 - 0.04 * Math.abs(go),
      },
    };
  },
};

const nap: BotAct = {
  id: "nap",
  seconds: 4,
  frame(p) {
    // Grows drowsy, sinks a little and dozes, breathing slow and wide, then wakes with a stretch.
    const doze = keys(p, [
      [0.06, 0],
      [0.2, 1],
      [0.74, 1],
      [0.84, 0],
    ]);
    const breath = Math.sin(Math.PI * 2 * 2 * span(p, 0.2, 0.74)) * doze;
    const wake = bump(p, 0.8, 0.96);
    const eyes = p > 0.08 && p < 0.16 ? "sleepy" : p >= 0.16 && p < 0.78 ? "closed" : null;
    return {
      ...(eyes === null ? {} : { eyes }),
      body: {
        y: 2.5 * doze,
        sx: 1 + 0.03 * breath + 0.05 * wake,
        sy: 1 - 0.02 * breath - 0.03 * wake,
        rotate: -2 * doze,
      },
    };
  },
};

const peek: BotAct = {
  id: "sun-peek",
  seconds: 3.4,
  frame(p) {
    // Slides aside to let the sun peek out from behind it, looks up at it, and covers it again.
    const out = keys(p, [
      [0.08, 0],
      [0.3, 1],
      [0.7, 1],
      [0.9, 0],
    ]);
    return {
      happy: p > 0.34 && p < 0.68,
      look: { x: 0.8 * out, y: -0.7 * out },
      body: { x: -6 * out, rotate: -3 * out + 2 * wobble(p, 0.3, 0.7, 1) },
      parts: { sun: sun(out) },
    };
  },
};

const greet: BotAct = {
  id: "puff",
  seconds: 1.8,
  frame(p) {
    // Puffs up round and bobs a happy hello.
    const puff = keys(p, [
      [0, 0],
      [0.25, 1],
      [0.7, 1],
      [0.92, 0],
    ]);
    return {
      happy: p > 0.18 && p < 0.82,
      body: {
        y: -4 * puff,
        sx: 1 + 0.06 * puff,
        sy: 1 + 0.06 * puff,
        rotate: 4 * wobble(p, 0.25, 0.75, 1.5),
      },
    };
  },
};

/** A drop that starts falling at `start` of a loop and lands `length` later, wrapping past the end. */
const loopFall = (p: number, start: number, length: number) => fall((p - start + 1) % 1, 0, length);

const working: BotAct = {
  id: "downpour",
  seconds: 1.5,
  // Two drops on their way down.
  still: 0.45,
  frame(p) {
    // Raining steadily while it works: squeezed down, it wrings out a drop every half second, each
    // one a squeeze, and the drops keep falling.
    const squeeze = Math.cos(6 * Math.PI * p);
    return {
      look: { x: 0, y: 0.7 },
      body: { sx: 1.05 + 0.02 * squeeze, sy: 0.94 - 0.02 * squeeze, y: 1.5 },
      parts: {
        dropL: loopFall(p, 0, 0.55),
        dropM: loopFall(p, 1 / 3, 0.55),
        dropR: loopFall(p, 2 / 3, 0.55),
      },
    };
  },
};

const waiting: BotAct = {
  id: "wave",
  seconds: 2.4,
  // The arm at the top of its wave.
  still: 0.125,
  frame(p) {
    // Needs the owner: puts up a puffy arm and waves it at him, leaning his way.
    return {
      look: { x: 0, y: 0.05 },
      body: { rotate: -4 },
      parts: { arm: { rotate: -125 - 18 * Math.sin(4 * Math.PI * p), opacity: 1, scale: 1.15 } },
    };
  },
};

const done: BotAct = {
  id: "sunshine",
  seconds: 2.5,
  frame(p) {
    // The sun comes out behind it, and the cloud hops for joy.
    const out = keys(p, [
      [0.02, 0],
      [0.24, 1],
      [0.78, 1],
      [0.97, 0],
    ]);
    const jump = hop(p, 0.2, 0.62, 10);
    return {
      happy: p > 0.14 && p < 0.9,
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: 3 * wobble(p, 0.3, 0.55, 1) },
      parts: { sun: sun(out) },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [drift, nap, peek],
  greet,
  working,
  waiting,
  done,
};
