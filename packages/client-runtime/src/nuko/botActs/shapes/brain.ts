import { hop, keys } from "../motion.ts";
import { type BotAct, type BotRig, type RigPart, bump, span, wobble } from "../types.ts";

/**
 * The brain: it thinks. Thought bubbles rise from its top corner as it ponders, rays burst over it
 * when it has an idea, sparks crackle at its sides while it works, and when it needs the owner it holds
 * up a speech bubble with a question mark. Every prop rests hidden.
 */

const circle = (cx: number, cy: number, r: number) =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;

/** A round-ended ray pointing away from (cx, cy), `angle` degrees from straight up. */
const ray = (cx: number, cy: number, angle: number, from: number, to: number, width: number) => {
  const a = (angle * Math.PI) / 180;
  const dx = Math.sin(a);
  const dy = -Math.cos(a);
  const h = width / 2;
  const [nx, ny] = [-dy * h, dx * h];
  const [sx, sy] = [cx + dx * from, cy + dy * from];
  const [ex, ey] = [cx + dx * to, cy + dy * to];
  const f = (v: number) => v.toFixed(2);
  return `M${f(sx + nx)} ${f(sy + ny)}L${f(ex + nx)} ${f(ey + ny)}A${h} ${h} 0 0 0 ${f(ex - nx)} ${f(ey - ny)}L${f(sx - nx)} ${f(sy - ny)}A${h} ${h} 0 0 0 ${f(sx + nx)} ${f(sy + ny)}Z`;
};

// Sparks and idea rays are a warm yellow, which reads on light and dark pages.
const SPARK = "#f59e0b";
const RAY_CENTER: readonly [number, number] = [50, 36];

// The question the owner is asked: a speech bubble held up at its top corner, with a "?" in it.
const ASK_BUBBLE =
  "M80 -4H94A6 6 0 0 1 100 2V17A6 6 0 0 1 94 23H84L77 29L78.5 23A6 6 0 0 1 74 17V2A6 6 0 0 1 80 -4Z";
const ASK_MARK =
  "M79.3 5.5A6.2 6.2 0 1 1 88.6 10.87L87 8.1A3.0 3.0 0 1 0 82.5 5.5ZM86 9.5H89.2V15H86Z" +
  circle(87.6, 18.8, 2);

const parts: ReadonlyArray<RigPart> = [
  {
    id: "ask",
    layer: "front",
    d: ASK_BUBBLE,
    fill: "light",
    stroke: "shade",
    strokeWidth: 1.6,
    origin: [78, 27],
    rest: { opacity: 0 },
  },
  {
    id: "askMark",
    layer: "front",
    d: ASK_MARK,
    fill: "ink",
    origin: [78, 27],
    rest: { opacity: 0 },
  },
  {
    id: "bubble1",
    layer: "front",
    d: circle(82, 19, 3.2),
    fill: "shade",
    origin: [82, 19],
    rest: { opacity: 0 },
  },
  {
    id: "bubble2",
    layer: "front",
    d: circle(89.5, 9, 4.6),
    fill: "shade",
    origin: [89.5, 9],
    rest: { opacity: 0 },
  },
  {
    id: "bubble3",
    layer: "front",
    d: circle(100, -3.5, 6.6),
    fill: "shade",
    origin: [100, -3.5],
    rest: { opacity: 0 },
  },
  {
    id: "rays",
    layer: "back",
    d: [-50, -25, 0, 25, 50].map((angle) => ray(...RAY_CENTER, angle, 30, 38.5, 5.5)).join(""),
    fill: SPARK,
    origin: RAY_CENTER,
    rest: { opacity: 0 },
  },
  {
    id: "zapL",
    layer: "front",
    d: "M9 25L-1 43H6.5L1 59L16 38H8.5L14.5 25Z",
    fill: SPARK,
    origin: [7, 42],
    rest: { opacity: 0 },
  },
  {
    id: "zapR",
    layer: "front",
    d: "M91 25L101 43H93.5L99 59L84 38H91.5L85.5 25Z",
    fill: SPARK,
    origin: [93, 42],
    rest: { opacity: 0 },
  },
];

/** A bubble blown across [a, b] and held: it swells from small, rises a little and bobs. */
const bubble = (p: number, a: number, b: number, fade: number, bob: number) => {
  if (p <= a || p >= fade + 0.1) return {};
  const t = span(p, a, b);
  const gone = span(p, fade, fade + 0.1);
  return {
    opacity: Math.min(1, t * 2) * (1 - gone),
    scale: 0.3 + 0.7 * t + 0.25 * gone,
    y: 3 * (1 - t) - 3 * gone + bob,
  };
};

/** The idea rays bursting out across [a, b]: they grow outward, then fade as they go. */
const burst = (p: number, a: number, b: number, strength = 1) => {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return {};
  return { opacity: Math.min(1, t * 4) * (1 - span(t, 0.55, 1)), scale: 0.6 + 0.55 * t * strength };
};

/** A spark crackling over [a, b]: grows in, jitters, and fades. */
const zap = (p: number, a: number, b: number, strength = 1) => {
  const k = bump(p, a, b);
  if (k === 0) return {};
  return {
    opacity: 0.95 * Math.min(1, 1.6 * k) * strength,
    scale: 0.6 + 0.4 * k,
    rotate: 6 * wobble(p, a, b, 2),
  };
};

const ponder: BotAct = {
  id: "ponder",
  seconds: 3.8,
  frame(p) {
    // Looks up and away, tilts, and blows three thought bubbles one after another; they pop as it comes back.
    const tilt = keys(p, [
      [0.04, 0],
      [0.18, 1],
      [0.78, 1],
      [0.92, 0],
    ]);
    const bob = 0.8 * Math.sin(2 * Math.PI * 1.5 * p);
    return {
      look: { x: 0.8 * tilt, y: -0.8 * tilt },
      yaw: 0.15 * tilt,
      body: { rotate: 4 * tilt, y: -0.6 * tilt },
      parts: {
        bubble1: bubble(p, 0.16, 0.3, 0.76, bob * 0.6),
        bubble2: bubble(p, 0.28, 0.42, 0.78, -bob * 0.8),
        bubble3: bubble(p, 0.4, 0.56, 0.8, bob),
      },
    };
  },
};

const eureka: BotAct = {
  id: "eureka",
  big: true,
  seconds: 2.6,
  frame(p) {
    // Squeezes as it thinks, springs up with a burst of rays when the idea lands, and settles.
    const leap = hop(p, 0.06, 0.58, 9);
    return {
      happy: p > 0.28 && p < 0.86,
      look: { x: 0, y: -0.6 * bump(p, 0.1, 0.6) },
      body: { y: leap.y, sx: leap.sx, sy: leap.sy },
      parts: { rays: burst(p, 0.22, 0.72) },
    };
  },
};

const thinkHard: BotAct = {
  id: "think-hard",
  seconds: 3,
  frame(p) {
    // Strains with its eyes shut and a little tremble, then lets go.
    const strain = keys(p, [
      [0.04, 0],
      [0.18, 1],
      [0.72, 1],
      [0.86, 0],
    ]);
    return {
      ...(p > 0.2 && p < 0.72 ? { eyes: "closed" as const } : {}),
      body: {
        sx: 1 - 0.04 * strain + 0.03 * bump(p, 0.84, 0.98),
        sy: 1 + 0.03 * strain - 0.03 * bump(p, 0.84, 0.98),
        rotate: 1.2 * wobble(p, 0.2, 0.72, 7),
      },
    };
  },
};

const greet: BotAct = {
  id: "bright-hello",
  seconds: 1.8,
  frame(p) {
    // A happy bounce with a small flash of rays.
    const leap = hop(p, 0.02, 0.6, 7);
    return {
      happy: p > 0.12 && p < 0.88,
      body: { y: leap.y, sx: leap.sx, sy: leap.sy, rotate: 3 * wobble(p, 0.55, 0.95, 1) },
      parts: { rays: burst(p, 0.18, 0.7, 0.7) },
    };
  },
};

const working: BotAct = {
  id: "crackle",
  still: 0.24,
  seconds: 2.2,
  frame(p) {
    // Thinking hard: it squeezes and swells in a steady beat, and a spark crackles on one side,
    // then the other.
    const squeeze = bump(p, 0, 0.5) + bump(p, 0.5, 1);
    return {
      look: { x: -0.5, y: -0.6 },
      body: {
        sx: 1 + 0.06 * squeeze,
        sy: 1 - 0.04 * squeeze,
        rotate: 2.5 * Math.sin(2 * Math.PI * p),
      },
      parts: { zapL: zap(p, 0.04, 0.46), zapR: zap(p, 0.54, 0.96) },
    };
  },
};

const waiting: BotAct = {
  id: "question",
  still: 0.25,
  seconds: 2.8,
  frame(p) {
    // Needs the owner: leans toward him and holds up a speech bubble with a question for him, which
    // bobs gently.
    const bob = Math.sin(2 * Math.PI * p);
    const held = { opacity: 1, y: -1.5 * bob, rotate: 3 * bob };
    return {
      look: { x: 0, y: 0 },
      body: { rotate: -3, sx: 1.04, sy: 1.04, y: -0.6 * bob },
      parts: { ask: held, askMark: held },
    };
  },
};

const done: BotAct = {
  id: "big-idea",
  seconds: 2.5,
  frame(p) {
    // Two bounces with a big burst of rays and sparks at both sides.
    const first = hop(p, 0.03, 0.48, 12);
    const second = hop(p, 0.52, 0.86, 6);
    return {
      happy: true,
      body: { y: first.y + second.y, sx: first.sx * second.sx, sy: first.sy * second.sy },
      parts: {
        rays: burst(p, 0.14, 0.7, 1.2),
        zapL: zap(p, 0.2, 0.62),
        zapR: zap(p, 0.26, 0.68),
      },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [ponder, eureka, thinkHard],
  greet,
  working,
  waiting,
  done,
};
