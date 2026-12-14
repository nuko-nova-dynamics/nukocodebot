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
 * The sprout: two leaves on a stem in a pot. The leaves come off the gallery silhouette and move as
 * parts, so they flutter in a breeze, spread in the sun, lift as it grows and wave hello. While it
 * works, drops of water rise up its stem with each gulp. Bud, flower and drops rest hidden.
 */

// The gallery sprout (open-bot-avatar's examples) without its leaves: stem, pot rim and pot.
const BODY =
  "M49.5 19H50.5A3 3 0 0 1 53.5 22V46H46.5V22A3 3 0 0 1 49.5 19Z" +
  "M24 44H76A4 4 0 0 1 80 48V54A4 4 0 0 1 76 58H24A4 4 0 0 1 20 54V48A4 4 0 0 1 24 44Z" +
  "M24 56H76L71 84C70.4 87.5 68 90 64.5 90H35.5C32 90 29.6 87.5 29 84Z";
const LEAF_L = "M49 38C36 41 22.5 36 17.6 23.4A1.4 1.4 0 0 1 18.4 21.6C29 17.5 41.5 21.5 49 34Z";
const LEAF_R = "M51 30C57 14.5 72 8.5 82.6 11.8A1.4 1.4 0 0 1 83.5 13.4C80.5 27.5 66 35.5 51 34Z";

const circle = (cx: number, cy: number, r: number) =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;

const FLOWER: readonly [number, number] = [50, 9];
const petals = [-90, -18, 54, 126, 198]
  .map((angle) => {
    const a = (angle * Math.PI) / 180;
    return circle(FLOWER[0] + 7 * Math.cos(a), FLOWER[1] + 7 * Math.sin(a), 6);
  })
  .join("");

// Petals, the flower's heart and water keep their own colors in either theme.
const WATER = "#0ea5e9";
// Water drawn up the stem while it works: drops rise from the pot rim to the leaves.
const SAP = [0, 1];
const SAP_FROM = 44;
const SAP_RISE = 22;

// Each leaf turns about where it joins the stem. A positive turn lifts the left leaf and lowers
// the right one.
const parts: ReadonlyArray<RigPart> = [
  { id: "leafL", layer: "back", d: LEAF_L, fill: "body", origin: [49, 36] },
  { id: "leafR", layer: "back", d: LEAF_R, fill: "body", origin: [51, 32] },
  {
    id: "bud",
    layer: "back",
    d: "M50 6C54.5 10 55.5 15 53.5 21H46.5C44.5 15 45.5 10 50 6Z",
    fill: "body",
    origin: [50, 21],
    rest: { opacity: 0 },
  },
  {
    id: "petals",
    layer: "front",
    d: petals,
    fill: "#f472b6",
    origin: FLOWER,
    rest: { opacity: 0 },
  },
  {
    id: "heart",
    layer: "front",
    d: circle(FLOWER[0], FLOWER[1], 4.6),
    fill: "#fde047",
    origin: FLOWER,
    rest: { opacity: 0 },
  },
  ...SAP.map((index): RigPart => ({
    id: `sap${index}`,
    layer: "front",
    d: circle(50, SAP_FROM, 4.4),
    fill: WATER,
    stroke: "#0369a1",
    strokeWidth: 1,
    origin: [50, SAP_FROM],
    rest: { opacity: 0 },
  })),
];

/** Both leaves lifted (positive) or drooped (negative) by `amount` degrees. */
const leaves = (amount: number, left = 0, right = 0) => ({
  leafL: { rotate: amount + left },
  leafR: { rotate: -amount + right },
});

/** The bud pushing out of the stem top across [a, b] and holding; `fade` hides it again. */
const budOut = (p: number, a: number, b: number, fade: number, end: number): ActPart => {
  const t = span(p, a, b);
  if (t <= 0 || p >= end) return {};
  return { scale: 0.2 + 0.8 * t, opacity: Math.min(1, t * 3) * (1 - span(p, fade, end)) };
};

const breeze: BotAct = {
  id: "breeze",
  seconds: 3.6,
  frame(p) {
    // A breeze leans it over, it rocks back past upright, and settles; the leaves flutter behind.
    const rotate = keys(p, [
      [0.04, 0],
      [0.3, 6],
      [0.52, -3.5],
      [0.7, 1.5],
      [0.86, 0],
    ]);
    const lag = keys(p, [
      [0.08, 0],
      [0.34, 6],
      [0.56, -3.5],
      [0.74, 1.5],
      [0.92, 0],
    ]);
    const flutter = 6 * wobble(p, 0.12, 0.7, 4);
    return {
      look: { x: -0.5 * (rotate / 6), y: -0.2 },
      yaw: 0.04 * rotate,
      body: { rotate, sx: 1 - 0.006 * Math.abs(rotate) },
      parts: { leafL: { rotate: 2 * lag + flutter }, leafR: { rotate: 2 * lag - flutter } },
    };
  },
};

const grow: BotAct = {
  id: "grow",
  seconds: 3.4,
  frame(p) {
    // Squats, stretches up tall with its leaves lifting, and a new bud pushes out of its stem top.
    const sy = keys(p, [
      [0.04, 1],
      [0.14, 0.94],
      [0.3, 1.1],
      [0.36, 1.08],
      [0.72, 1.08],
      [0.86, 1],
    ]);
    const lift = keys(p, [
      [0.1, 0],
      [0.32, 12],
      [0.72, 12],
      [0.88, 0],
    ]);
    return {
      happy: p > 0.4 && p < 0.82,
      look: { x: 0, y: -0.7 * bump(p, 0.1, 0.5) },
      body: { sy, sx: 1 / Math.sqrt(sy) },
      parts: { ...leaves(lift), bud: budOut(p, 0.26, 0.42, 0.74, 0.92) },
    };
  },
};

const sunbathe: BotAct = {
  id: "sunbathe",
  seconds: 3.4,
  frame(p) {
    // Turns its face up to the sun with its eyes shut, spreads both leaves wide, soaks it in, and
    // folds them back.
    const bask = keys(p, [
      [0.06, 0],
      [0.26, 1],
      [0.72, 1],
      [0.9, 0],
    ]);
    return {
      ...(p > 0.24 && p < 0.76 ? { eyes: "closed" as const } : {}),
      look: { x: 0, y: -0.9 * bask },
      body: { sy: 1 + 0.04 * bask, sx: 1 - 0.02 * bask, rotate: 1.5 * wobble(p, 0.26, 0.72, 1) },
      parts: leaves(-12 * bask),
    };
  },
};

const greet: BotAct = {
  id: "pop-up",
  seconds: 1.8,
  frame(p) {
    // Pops up with a happy little hop, leaves flapping, and a bud peeks out of the stem top.
    const leap = hop(p, 0.02, 0.5, 6);
    return {
      happy: p > 0.12 && p < 0.9,
      body: { y: leap.y, sx: leap.sx, sy: leap.sy, rotate: 3 * wobble(p, 0.45, 0.95, 1) },
      parts: { ...leaves(14 * wobble(p, 0.04, 0.6, 1.5)), bud: budOut(p, 0.2, 0.4, 0.72, 0.92) },
    };
  },
};

/** A drop of water rising up the stem: it fades in at the pot rim, climbs, and fades into the leaves. */
const sapAt = (phase: number): ActPart => ({
  y: -SAP_RISE * phase,
  scale: 1 - 0.3 * phase,
  opacity: Math.min(1, phase * 6) * (1 - span(phase, 0.75, 1)),
});

const working: BotAct = {
  id: "drink-up",
  still: 0.5,
  seconds: 1.6,
  frame(p) {
    // Growing hard: it draws water up in big, steady gulps, drops rising up its stem, stretching tall
    // with its leaves pumping up on each one and swaying back.
    const gulp = Math.sin(2 * Math.PI * p);
    const up = (1 - Math.cos(2 * Math.PI * p)) / 2;
    return {
      look: { x: 0, y: -0.6 },
      body: { sy: 1 + 0.06 * up, sx: 1 - 0.03 * up, rotate: 2 * gulp },
      parts: {
        ...leaves(18 * up - 4),
        ...Object.fromEntries(
          SAP.map((index) => [`sap${index}`, sapAt((p + index / SAP.length + 0.75) % 1)]),
        ),
      },
    };
  },
};

const waiting: BotAct = {
  id: "leaf-wave",
  still: 0.375,
  seconds: 2.8,
  frame(p) {
    // Needs the owner: leans toward him and holds its right leaf up like a hand, waving it slowly.
    return {
      look: { x: 0, y: 0 },
      body: { rotate: -2.5 },
      parts: { leafR: { rotate: -26 + 12 * Math.sin(2 * Math.PI * 2 * p) } },
    };
  },
};

const done: BotAct = {
  id: "bloom",
  seconds: 2.5,
  frame(p) {
    // Stretches up, leaves lifting, and blooms: a flower opens on its stem top with a twist, holds,
    // and fades away.
    const sy = keys(p, [
      [0.02, 1],
      [0.1, 0.94],
      [0.24, 1.1],
      [0.3, 1.07],
      [0.72, 1.07],
      [0.86, 1],
    ]);
    const lift = keys(p, [
      [0.06, 0],
      [0.26, 16],
      [0.72, 16],
      [0.9, 0],
    ]);
    const open = span(p, 0.2, 0.42);
    const shown = p > 0.2 && p < 0.96;
    const fade = 1 - span(p, 0.78, 0.96);
    // The flower opens a touch past full and settles.
    const size = keys(p, [
      [0.2, 0.2],
      [0.4, 1.06],
      [0.48, 1],
    ]);
    return {
      happy: p > 0.28,
      body: { sy, sx: 1 / Math.sqrt(sy), rotate: 2.5 * wobble(p, 0.4, 0.8, 1) },
      parts: {
        ...leaves(lift),
        petals: shown
          ? { scale: size, rotate: -40 * (1 - open), opacity: Math.min(1, open * 3) * fade }
          : {},
        heart: shown ? { scale: size, opacity: Math.min(1, span(p, 0.26, 0.36)) * fade } : {},
      },
    };
  },
};

export const rig: BotRig = {
  body: BODY,
  parts,
  idle: [breeze, grow, sunbathe],
  greet,
  working,
  waiting,
  done,
};
