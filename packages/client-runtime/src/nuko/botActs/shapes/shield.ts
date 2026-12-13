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
 * The shield: it stands guard and blocks. While it works, pebbles fly in from the side and bounce
 * off it; a white glint catches on its upper corner when it is proud; and when it needs the owner it
 * raises a gold pennant from behind its shoulder. All rest hidden.
 */

const circle = (x: number, y: number, r: number) =>
  `M${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}Z`;
const glint = (x: number, y: number, r: number) => {
  const w = r * 0.3;
  return `M${x} ${y - r}C${x + w * 0.6} ${y - w} ${x + w} ${y - w * 0.6} ${x + r} ${y}C${x + w} ${y + w * 0.6} ${x + w * 0.6} ${y + w} ${x} ${y + r}C${x - w * 0.6} ${y + w} ${x - w} ${y + w * 0.6} ${x - r} ${y}C${x - w} ${y - w * 0.6} ${x - w * 0.6} ${y - w} ${x} ${y - r}Z`;
};

const PEBBLE: readonly [number, number] = [100, 46];
const parts: ReadonlyArray<RigPart> = [
  {
    id: "pebble",
    layer: "front",
    d: circle(...PEBBLE, 7),
    fill: "#8c96a3",
    origin: PEBBLE,
    rest: { opacity: 0 },
  },
  {
    id: "pole",
    layer: "back",
    d: "M76 20A2.5 2.5 0 0 1 81 20V58H76Z",
    fill: "shade",
    origin: [78.5, 58],
    rest: { opacity: 0 },
  },
  {
    id: "pennant",
    layer: "back",
    d: "M80 17L98 23.5L80 30Z",
    fill: "#ffc23d",
    stroke: "shade",
    strokeWidth: 1.2,
    origin: [78.5, 58],
    rest: { opacity: 0 },
  },
  // A gold spark where a pebble strikes it while it works.
  {
    id: "spark",
    layer: "front",
    d: glint(89, 42, 10),
    fill: "#ffcf3a",
    stroke: "shade",
    strokeWidth: 1,
    origin: [89, 42],
    rest: { opacity: 0 },
  },
  {
    id: "glint",
    layer: "front",
    d: glint(30, 30, 12),
    fill: "light",
    origin: [30, 30],
    rest: { opacity: 0 },
  },
];

/** The glint growing in, turning and shrinking away across [a, b]. */
function shine(p: number, a: number, b: number): ActPart {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return { opacity: 0 };
  const k = Math.sin(Math.PI * t);
  return { opacity: Math.min(1, k * 2), scale: 0.2 + 0.8 * k, rotate: 60 * t };
}

/** A pebble flying in from the right across [a, hit], striking the shield, and bouncing off by `b`. */
function pebble(p: number, a: number, hit: number, b: number): ActPart {
  const incoming = span(p, a, hit);
  const away = span(p, hit, b);
  if (incoming > 0 && away <= 0) {
    return { x: 13 - 20 * incoming, y: -4 * (1 - incoming), opacity: Math.min(1, incoming * 5) };
  }
  if (away > 0 && away < 1) {
    return {
      x: -7 + 20 * away,
      y: -26 * away + 30 * away * away,
      rotate: 200 * away,
      opacity: Math.min(1, (1 - away) * 3),
    };
  }
  return { opacity: 0 };
}

/** The spark of a strike across [a, b]: it flashes out big and shrinks away. */
function spark(p: number, a: number, b: number): ActPart {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return { opacity: 0 };
  return {
    opacity: Math.min(1, (1 - t) * 3),
    scale: 0.5 + 0.7 * Math.sin(Math.PI * Math.min(1, t * 1.6)),
    rotate: 40 * t,
  };
}

const balance: BotAct = {
  id: "balance",
  seconds: 3,
  frame(p) {
    // Tips over onto its point, wobbles there to keep its balance, and rights itself.
    const tilt = keys(p, [
      [0.04, 0],
      [0.18, 9],
      [0.3, 5],
      [0.42, 10],
      [0.56, 4],
      [0.7, 7],
      [0.86, 0],
    ]);
    return {
      look: { x: tilt / 10, y: 0.3 },
      body: { rotate: tilt, x: -0.2 * tilt },
    };
  },
};

const scan: BotAct = {
  id: "on-guard",
  seconds: 3.8,
  frame(p) {
    // On guard: stands tall, turns to check one side, then the other, and faces front.
    const yaw = keys(p, [
      [0.08, 0],
      [0.22, -0.4],
      [0.42, -0.4],
      [0.58, 0.4],
      [0.78, 0.4],
      [0.92, 0],
    ]);
    const tall = keys(p, [
      [0, 0],
      [0.1, 1],
      [0.86, 1],
      [0.98, 0],
    ]);
    return {
      yaw,
      look: { x: yaw * 1.7, y: 0 },
      body: { sy: 1 + 0.03 * tall, sx: 1 - 0.015 * tall },
    };
  },
};

const proud: BotAct = {
  id: "gleam",
  seconds: 2.6,
  frame(p) {
    // Puffs up proud and gleams: a glint runs across its polished corner.
    const puff = keys(p, [
      [0.06, 0],
      [0.14, -0.4],
      [0.3, 1],
      [0.7, 1],
      [0.88, 0],
    ]);
    return {
      happy: p > 0.3 && p < 0.74,
      body: { sx: 1 + 0.05 * puff, sy: 1 + 0.04 * puff, y: -2 * Math.max(0, puff) },
      parts: { glint: shine(p, 0.3, 0.72) },
    };
  },
};

const greet: BotAct = {
  id: "salute",
  seconds: 1.8,
  frame(p) {
    // A knight's nod: dips forward, rises, and gleams.
    const nod = keys(p, [
      [0, 0],
      [0.2, 1],
      [0.42, 0],
    ]);
    return {
      happy: p > 0.3 && p < 0.9,
      body: { sy: 1 - 0.07 * nod, sx: 1 + 0.03 * nod, rotate: 4 * nod, y: -2 * bump(p, 0.38, 0.8) },
      parts: { glint: shine(p, 0.34, 0.86) },
    };
  },
};

const working: BotAct = {
  id: "guard",
  seconds: 2.4,
  // Turned to its right, just shoved back by a pebble.
  still: 0.32,
  frame(p) {
    // On guard while it works: it turns watchfully from side to side, and on each pass to the right
    // a pebble flies in, strikes it with a shove, and bounces off.
    const yaw = 0.6 * Math.sin(2 * Math.PI * p);
    const shove = keys(p, [
      [0.27, 0],
      [0.31, 1],
      [0.44, 0],
    ]);
    return {
      yaw,
      look: { x: yaw * 1.5, y: 0.1 },
      body: { x: -4 * shove, rotate: -8 * shove },
      parts: { pebble: pebble(p, 0.1, 0.28, 0.56), spark: spark(p, 0.27, 0.42) },
    };
  },
};

const waiting: BotAct = {
  id: "flag",
  seconds: 2,
  // The pennant up and flying out.
  still: 0.25,
  frame(p) {
    // Needs the owner: raises a gold pennant from behind its shoulder and waves it at him.
    const wave = Math.sin(2 * Math.PI * p);
    const up = { opacity: 1, y: -16, rotate: 8 + 8 * wave };
    return {
      look: { x: 0, y: 0.05 },
      body: { rotate: -3 },
      parts: { pole: up, pennant: { ...up, sx: 0.9 + 0.1 * wave } },
    };
  },
};

const done: BotAct = {
  id: "victory",
  seconds: 2.4,
  frame(p) {
    // A victory leap, a little spin of pride in the air, and a gleam as it lands.
    const jump = hop(p, 0.02, 0.6, 12);
    return {
      happy: p > 0.12 && p < 0.92,
      yaw: 0.6 * wobble(p, 0.14, 0.5, 1),
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: -4 * bump(p, 0.14, 0.5) },
      parts: { glint: shine(p, 0.5, 0.92) },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [balance, scan, proud],
  greet,
  working,
  waiting,
  done,
};
