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
 * The mug: it holds something hot. Two wisps of steam curl up from its rim, it gets lifted and
 * sipped, and a spoon stirs it. Its handle is on the right, so it tips left to pour into a mouth.
 */

/** A wavy ribbon of steam rising from (x, bottom) to `top`, thick at the base and thin at the tip. */
const wisp = (x: number, bottom: number, top: number, sway: number) => {
  const n = 10;
  const left: string[] = [];
  const right: string[] = [];
  for (let i = 0; i <= n; i += 1) {
    const t = i / n;
    const y = bottom + (top - bottom) * t;
    const cx = x + sway * Math.sin(2 * Math.PI * t * 1.1);
    const half = 4.4 - 1.8 * t;
    left.push(`${(cx - half).toFixed(2)} ${y.toFixed(2)}`);
    right.unshift(`${(cx + half).toFixed(2)} ${y.toFixed(2)}`);
  }
  return `M${left.join("L")}A2.6 2.6 0 0 1 ${right[0]}L${right.join("L")}A4.4 4.4 0 0 1 ${left[0]}Z`;
};

/** A thick, round-ended stroke from (x1, y1) to (x2, y2). */
const capsule = (x1: number, y1: number, x2: number, y2: number, width: number) => {
  const length = Math.hypot(x2 - x1, y2 - y1);
  const r = width / 2;
  const nx = (-(y2 - y1) / length) * r;
  const ny = ((x2 - x1) / length) * r;
  const f = (v: number) => v.toFixed(2);
  return `M${f(x1 + nx)} ${f(y1 + ny)}L${f(x2 + nx)} ${f(y2 + ny)}A${r} ${r} 0 0 0 ${f(x2 - nx)} ${f(y2 - ny)}L${f(x1 - nx)} ${f(y1 - ny)}A${r} ${r} 0 0 0 ${f(x1 + nx)} ${f(y1 + ny)}Z`;
};

const STEAM = "#a9b2be";
const parts: ReadonlyArray<RigPart> = [
  {
    id: "steamL",
    layer: "back",
    d: wisp(30, 18, -1, 3.4),
    fill: STEAM,
    origin: [31, 18],
    rest: { opacity: 0 },
  },
  {
    id: "steamR",
    layer: "back",
    d: wisp(52, 18, 1, -3.4),
    fill: STEAM,
    origin: [51, 18],
    rest: { opacity: 0 },
  },
  {
    id: "spoon",
    layer: "back",
    d: capsule(50, 30, 58, 0, 7.5),
    fill: "#7d8794",
    origin: [50, 30],
    rest: { opacity: 0 },
  },
  // A tea bag's string and tag, held up over the rim for the owner while it waits.
  {
    id: "teaString",
    layer: "back",
    d: capsule(27, 34, 20, 8, 3.5),
    fill: "#9aa3ad",
    origin: [26, 22],
    rest: { opacity: 0 },
  },
  {
    id: "teaTag",
    layer: "back",
    d: "M13.5 -5H26.5Q29 -5 29 -2.5V8.5Q29 11 26.5 11H13.5Q11 11 11 8.5V-2.5Q11 -5 13.5 -5Z",
    fill: "#ff7a59",
    stroke: "#c9472b",
    strokeWidth: 1.4,
    origin: [26, 22],
    rest: { opacity: 0 },
  },
];

/** One wisp's life across [a, b] of the progress: it rises, curls and thins away. */
function steam(p: number, a: number, b: number, rise = 10, side = 1): ActPart {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return {};
  return {
    y: -rise * t,
    x: side * 2 * Math.sin(2 * Math.PI * t),
    sx: 1 - 0.12 * t,
    sy: 0.7 + 0.5 * t,
    opacity: 0.95 * Math.sin(Math.PI * t) ** 0.7,
  };
}

const warm: BotAct = {
  id: "steam",
  seconds: 3.6,
  frame(p) {
    // Fresh and hot: steam curls up off it in two wisps and it settles in, content.
    const settle = bump(p, 0.04, 0.3);
    return {
      happy: p > 0.18 && p < 0.86,
      look: { x: 0, y: -0.5 * bump(p, 0.1, 0.9) },
      body: { sx: 1 + 0.03 * settle, sy: 1 - 0.04 * settle, rotate: 1.5 * wobble(p, 0.3, 0.95, 1) },
      parts: {
        steamL: steam(p, 0.06, 0.62, 11, 1),
        steamR: steam(p, 0.3, 0.92, 10, -1),
      },
    };
  },
};

const sip: BotAct = {
  id: "sip",
  seconds: 3.8,
  frame(p) {
    // Lifted to a mouth by its handle, tipped for a sip, two gulps, set down with a little clink,
    // and an "ahh" of steam.
    const lift = keys(p, [
      [0.06, 0],
      [0.22, -7],
      [0.58, -7],
      [0.72, 0],
    ]);
    const tip = keys(p, [
      [0.12, 0],
      [0.26, -13],
      [0.52, -13],
      [0.64, 0],
    ]);
    const gulp = bump(p, 0.3, 0.38) + bump(p, 0.41, 0.49);
    const clink = bump(p, 0.7, 0.8);
    return {
      ...(p > 0.28 && p < 0.56 ? { eyes: "closed" as const } : {}),
      happy: p > 0.7 && p < 0.92,
      look: { x: -0.4 * bump(p, 0.12, 0.64), y: 0 },
      body: {
        y: lift,
        rotate: tip,
        sx: 1 + 0.03 * gulp + 0.05 * clink - 0.02 * bump(p, 0.04, 0.12),
        sy: 1 - 0.04 * gulp - 0.06 * clink + 0.03 * bump(p, 0.04, 0.12),
      },
      parts: { steamL: steam(p, 0.76, 1, 8, 1) },
    };
  },
};

const greet: BotAct = {
  id: "cheers",
  seconds: 1.8,
  frame(p) {
    // A hop and a tip toward the owner, with a puff of steam.
    const jump = hop(p, 0, 0.5, 6);
    return {
      happy: p > 0.1 && p < 0.88,
      look: { x: 0, y: 0 },
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: 7 * bump(p, 0.36, 0.92) },
      parts: { steamR: steam(p, 0.2, 0.9, 9, -1) },
    };
  },
};

const working: BotAct = {
  id: "stirring",
  seconds: 2,
  still: 0.125,
  frame(p) {
    // Working: a spoon stirs it round and round, the mug rocking with each turn, steam rising off
    // the far side.
    const round = Math.sin(2 * Math.PI * 2 * p);
    return {
      look: { x: 0.7 * round, y: -0.2 },
      body: { rotate: -3 * round, sx: 1 + 0.02 * Math.abs(round) },
      parts: {
        spoon: { opacity: 1, x: 8 * round, rotate: 12 * round },
        steamL: steam(p, 0, 0.5, 9, 1),
      },
    };
  },
};

const waiting: BotAct = {
  id: "offer",
  seconds: 2.4,
  still: 0.125,
  frame(p) {
    // A cup ready for the owner: it holds its tea bag's tag up over the rim and waggles it, turns its
    // handle his way, leans in, and nudges toward him twice.
    const nudge = Math.max(0, Math.sin(2 * Math.PI * 2 * p));
    const tag = { opacity: 1, rotate: -8 * Math.sin(2 * Math.PI * 2 * p) };
    return {
      look: { x: 0, y: 0 },
      yaw: -0.4,
      body: { rotate: 5 + 3 * nudge, sx: 1 + 0.05 * nudge, sy: 1 + 0.05 * nudge },
      parts: { teaString: tag, teaTag: tag },
    };
  },
};

const done: BotAct = {
  id: "toast",
  seconds: 2.4,
  frame(p) {
    // A toast: leans back, swings forward to clink, hops, and puffs steam twice.
    const swing = keys(p, [
      [0, 0],
      [0.14, -9],
      [0.24, 12],
      [0.3, 11],
      [0.42, 0],
    ]);
    const jump = hop(p, 0.38, 0.8, 10);
    return {
      happy: p > 0.18 && p < 0.94,
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: swing },
      parts: {
        steamL: steam(p, 0.26, 0.86, 12, 1),
        steamR: steam(p, 0.4, 1, 11, -1),
      },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [warm, sip],
  greet,
  working,
  waiting,
  done,
};
