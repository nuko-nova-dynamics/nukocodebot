import { hop, keys } from "../motion.ts";
import { type BotAct, type BotRig, type RigPart, bump, span, wobble } from "../types.ts";

/**
 * The magnifier: it searches. It peers down through its lens and leans in close so its eyes loom
 * large; while it works it sweeps from side to side with the light glinting across its glass, and
 * sparkles mark what it finds. When it needs the owner it holds up a red map pin. Every prop rests hidden.
 */

const LENS: readonly [number, number] = [41, 41];

/** A round-ended upright bar centered on (cx, cy). */
const bar = (cx: number, cy: number, length: number, width: number) => {
  const r = width / 2;
  const top = cy - length / 2;
  const bottom = cy + length / 2;
  return `M${cx - r} ${top + r}A${r} ${r} 0 0 1 ${cx + r} ${top + r}V${bottom - r}A${r} ${r} 0 0 1 ${cx - r} ${bottom - r}Z`;
};

/** A four-pointed sparkle centered on (cx, cy). */
const sparkle = (cx: number, cy: number, r: number) => {
  const k = r * 0.2;
  return `M${cx} ${cy - r}Q${cx + k} ${cy - k} ${cx + r} ${cy}Q${cx + k} ${cy + k} ${cx} ${cy + r}Q${cx - k} ${cy + k} ${cx - r} ${cy}Q${cx - k} ${cy - k} ${cx} ${cy - r}Z`;
};

const SPARKLE = "#f59e0b";
// The map pin it holds up beside its lens while it waits: "over here".
const PIN = "M80 31C80 31 69.5 20 69.5 12.5A10.5 10.5 0 0 1 90.5 12.5C90.5 20 80 31 80 31Z";

// The shine is two bars across the glass, turned 45 degrees; it slides along the other diagonal.
const parts: ReadonlyArray<RigPart> = [
  {
    id: "pin",
    layer: "front",
    d: PIN,
    fill: "#ef4444",
    stroke: "#991b1b",
    strokeWidth: 1.2,
    origin: [80, 31],
    rest: { opacity: 0 },
  },
  {
    id: "pinHole",
    layer: "front",
    d: "M76 12.5a4 4 0 1 0 8 0a4 4 0 1 0 -8 0Z",
    fill: "light",
    origin: [80, 31],
    rest: { opacity: 0 },
  },
  {
    id: "shine",
    layer: "front",
    d: bar(LENS[0], LENS[1], 26, 6.5) + bar(LENS[0] + 8, LENS[1], 15, 3.5),
    fill: "light",
    origin: LENS,
    rest: { rotate: 45, opacity: 0 },
  },
  {
    id: "sparkA",
    layer: "front",
    d: sparkle(10, 10, 9),
    fill: SPARKLE,
    origin: [10, 10],
    rest: { opacity: 0 },
  },
  {
    id: "sparkB",
    layer: "front",
    d: sparkle(76, 10, 7),
    fill: SPARKLE,
    origin: [75, 11],
    rest: { opacity: 0 },
  },
];

/** The shine sliding across the glass over [a, b], from its upper left to its lower right. */
const shine = (p: number, a: number, b: number) => {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return {};
  const along = -15 + 30 * t;
  return { x: along * 0.71, y: along * 0.71, opacity: 0.85 * Math.sin(Math.PI * t) ** 0.6 };
};

/** A sparkle popping in over [a, b], with a twist as it grows and fades. */
const twinkle = (p: number, a: number, b: number) => {
  const k = bump(p, a, b);
  if (k === 0) return {};
  return { opacity: Math.min(1, 1.8 * k), scale: 0.3 + 0.8 * k, rotate: 45 * span(p, a, b) };
};

const scan: BotAct = {
  id: "scan",
  seconds: 3.8,
  frame(p) {
    // Glides left, then sweeps slowly right looking down through the glass, and comes back to the middle.
    const x = keys(p, [
      [0.04, 0],
      [0.2, -6],
      [0.3, -6],
      [0.72, 6],
      [0.8, 6],
      [0.95, 0],
    ]);
    const lean = keys(p, [
      [0.04, 0],
      [0.12, -4],
      [0.22, 0],
      [0.32, 3],
      [0.7, 3],
      [0.8, 0],
      [0.88, -3],
      [0.96, 0],
    ]);
    // A small dip each time it stops to look closer.
    const peer = bump(p, 0.36, 0.46) + bump(p, 0.52, 0.62);
    return {
      look: { x: x / 8, y: 0.75 * bump(p, 0.24, 0.8) ** 0.5 },
      yaw: x * 0.02,
      body: { x, y: 2 * peer, rotate: lean },
    };
  },
};

const inspect: BotAct = {
  id: "inspect",
  seconds: 3,
  frame(p) {
    // Tips down to look at something on its left, leans in close, then the same on its right, and
    // straightens up, pleased.
    const side = keys(p, [
      [0.04, 0],
      [0.18, -1],
      [0.4, -1],
      [0.54, 1],
      [0.76, 1],
      [0.9, 0],
    ]);
    const close = bump(p, 0.2, 0.4) + bump(p, 0.56, 0.76);
    return {
      happy: p > 0.78 && p < 0.94,
      look: { x: 0.8 * side, y: 0.8 * Math.abs(side) },
      body: { rotate: 6 * side, sx: 1 + 0.06 * close, sy: 1 + 0.06 * close, y: 1.5 * close },
    };
  },
};

const zoom: BotAct = {
  id: "zoom",
  seconds: 2.8,
  frame(p) {
    // Draws back, then leans right up to the owner so its eyes loom big behind the glass, and backs off.
    const near = keys(p, [
      [0.04, 0],
      [0.16, -0.35],
      [0.34, 1.06],
      [0.42, 1],
      [0.72, 1],
      [0.88, 0],
    ]);
    return {
      look: { x: 0, y: 0 },
      yaw: -0.12 * wobble(p, 0.4, 0.74, 1),
      body: { sx: 1 + 0.13 * near, sy: 1 + 0.13 * near, y: -2 * Math.max(0, near) },
    };
  },
};

const greet: BotAct = {
  id: "hello-shine",
  seconds: 1.8,
  frame(p) {
    // A small hop and a shine across the glass.
    const leap = hop(p, 0.02, 0.5, 7);
    return {
      happy: p > 0.2 && p < 0.86,
      body: { y: leap.y, sx: leap.sx, sy: leap.sy, rotate: -4 * bump(p, 0.3, 0.95) },
      parts: { shine: shine(p, 0.38, 0.82) },
    };
  },
};

const working: BotAct = {
  id: "sweep",
  still: 0.25,
  seconds: 2.6,
  frame(p) {
    // Searching: it sweeps from side to side over the work, leaning into each pass and dipping at
    // each end to peer down, the light glinting across its glass as it moves.
    const a = 2 * Math.PI * p;
    const x = 10 * Math.sin(a);
    const along = -11 * Math.sin(a);
    return {
      look: { x: x / 11, y: 0.75 },
      yaw: x * 0.02,
      body: { x, y: 2 * Math.sin(a) ** 2, rotate: -0.8 * x },
      parts: { shine: { x: along * 0.71, y: along * 0.71, opacity: 0.85 } },
    };
  },
};

const waiting: BotAct = {
  id: "pin-it",
  still: 0.125,
  seconds: 2.8,
  frame(p) {
    // Needs the owner: holds its glass close to him and a red map pin up beside it, "over here",
    // bobbing the pin and waving its handle slowly.
    const wave = Math.sin(2 * Math.PI * 2 * p);
    const pin = { opacity: 1, rotate: 8 * wave, y: -1.5 * Math.abs(wave) };
    return {
      look: { x: 0, y: 0 },
      body: { sx: 1.06, sy: 1.06, y: -1, rotate: 4 * wave },
      parts: { pin, pinHole: pin },
    };
  },
};

const done: BotAct = {
  id: "found-it",
  seconds: 2.4,
  frame(p) {
    // Found it: leans in close, sparkles pop around the glass with a shine, and it hops back, happy.
    const near = keys(p, [
      [0.02, 0],
      [0.1, -0.3],
      [0.24, 1.05],
      [0.3, 1],
      [0.52, 1],
      [0.64, 0],
    ]);
    const leap = hop(p, 0.6, 0.94, 6);
    return {
      happy: p > 0.22,
      look: { x: 0, y: 0 },
      body: {
        sx: (1 + 0.1 * near) * leap.sx,
        sy: (1 + 0.1 * near) * leap.sy,
        y: leap.y - 1.5 * Math.max(0, near),
      },
      parts: {
        shine: shine(p, 0.2, 0.52),
        sparkA: twinkle(p, 0.24, 0.7),
        sparkB: twinkle(p, 0.34, 0.8),
      },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [scan, inspect, zoom],
  greet,
  working,
  waiting,
  done,
};
