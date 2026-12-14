import { hop, keys } from "../motion.ts";
import {
  type ActPart,
  type BotAct,
  type BotRig,
  type RigPart,
  bump,
  easeOut,
  span,
  wobble,
} from "../types.ts";

/**
 * The bull: a big head with horns, ears of its own (cut from the gallery silhouette) and a darker
 * muzzle. It snorts steam, flicks its ears, charges, throws dirt as it paws the ground while it
 * works, and rings a bell under its chin when it needs the owner.
 */

// The gallery bull (packages/client-runtime/src/state/botAvatar.ts) without its ears.
const BODY =
  "M40 28L60 28C70 28 76 36 76 48L76 62C76 74 66 84 50 84C34 84 24 74 24 62L24 48C24 36 30 28 40 28ZM32 40C22 38 15 32 15 24C15 18 18 13 22 10C25 8 28 10 27 13C25 18 24 22 28 26C31 29 36 30 42 30ZM58 30C64 30 69 29 72 26C76 22 75 18 73 13C72 10 75 8 78 10C82 13 85 18 85 24C85 32 78 38 68 40Z";
const EAR_L = "M29 55C23 56 17 55 12 52C9 50 8 47 10 45C14 41 22 40 28 42Z";
const EAR_R = "M72 42C78 40 86 41 90 45C92 47 91 50 88 52C83 55 77 56 71 55Z";

const oval = (cx: number, cy: number, rx: number, ry: number) =>
  `M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0Z`;

// A puff of steam: three round lumps, drawn about its own center.
const puff = (cx: number, cy: number) =>
  oval(cx - 4, cy + 1.5, 6, 6) + oval(cx + 4, cy + 2, 5.5, 5.5) + oval(cx, cy - 3, 5.8, 5.8);

// Steam is a fixed mid gray, so it shows on light and dark pages alike; dirt an earthy brown.
const STEAM = "#94a3b8";
const DIRT = "#7c4a1e";
const DIRT_EDGE = "#c08a52";
// The bell it rings for the owner, hung under its chin only while it waits.
const BELL = "M50 81C55 81 57 85 57 89L59.5 95H40.5L43 89C43 85 45 81 50 81Z";

const parts: ReadonlyArray<RigPart> = [
  { id: "earL", layer: "back", d: EAR_L, fill: "body", origin: [27, 48] },
  { id: "earR", layer: "back", d: EAR_R, fill: "body", origin: [73, 48] },
  { id: "muzzle", layer: "front", d: oval(50, 73, 16, 9.5), fill: "shade", origin: [50, 73] },
  {
    id: "nostrils",
    layer: "front",
    d: oval(43.5, 74, 2.6, 3.2) + oval(56.5, 74, 2.6, 3.2),
    fill: "ink",
    origin: [50, 74],
  },
  {
    id: "dirtL",
    layer: "back",
    d: oval(36, 84, 8, 7),
    fill: DIRT,
    stroke: DIRT_EDGE,
    strokeWidth: 1.6,
    origin: [36, 84],
    rest: { opacity: 0 },
  },
  {
    id: "dirtR",
    layer: "back",
    d: oval(64, 84, 8, 7),
    fill: DIRT,
    stroke: DIRT_EDGE,
    strokeWidth: 1.6,
    origin: [64, 84],
    rest: { opacity: 0 },
  },
  {
    id: "puffL",
    layer: "front",
    d: puff(36, 76),
    fill: STEAM,
    origin: [36, 76],
    rest: { opacity: 0 },
  },
  {
    id: "puffR",
    layer: "front",
    d: puff(64, 76),
    fill: STEAM,
    origin: [64, 76],
    rest: { opacity: 0 },
  },
  {
    id: "bell",
    layer: "front",
    d: BELL,
    fill: "#fbbf24",
    stroke: "#92400e",
    strokeWidth: 1.2,
    origin: [50, 79],
    rest: { opacity: 0 },
  },
  {
    id: "clapper",
    layer: "front",
    d: oval(50, 96.5, 2.4, 2.4),
    fill: "ink",
    origin: [50, 79],
    rest: { opacity: 0 },
  },
];

/**
 * Both puffs blown out across [a, b]: they grow, drift down and away from the nostrils, and fade.
 * `strength` scales how far and how solid.
 */
const snort = (p: number, a: number, b: number, strength = 1) => {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return { puffL: {}, puffR: {} };
  const out = easeOut(t);
  const opacity = Math.min(1, 0.95 * strength) * Math.min(1, t * 6) * (1 - t) ** 1.2;
  const scale = 0.55 + 0.75 * out * Math.min(1, strength);
  return {
    puffL: { x: -15 * out * strength, y: 4 * out * strength, scale, opacity },
    puffR: { x: 15 * out * strength, y: 4 * out * strength, scale, opacity },
  };
};

/** Both ears flicked over [a, b]: the tips jerk up and settle. */
const flick = (p: number, a: number, b: number, degrees = 20) => {
  const k = bump(p, a, b);
  return { earL: { rotate: degrees * k }, earR: { rotate: -degrees * k } };
};

/** Nostrils widening, 0 to 1. */
const flare = (amount: number) => ({ nostrils: { sx: 1 + 0.18 * amount, sy: 1 + 0.12 * amount } });

const snortAct: BotAct = {
  id: "snort",
  seconds: 2.6,
  frame(p) {
    // Draws a deep breath, nostrils wide, then blows two puffs of steam with a toss of the head.
    const breath = keys(p, [
      [0.04, 0],
      [0.3, 1],
      [0.36, -1],
      [0.5, -0.3],
      [0.7, 0],
    ]);
    return {
      look: { x: 0, y: 0.2 },
      body: {
        y: -1.5 * Math.max(0, breath),
        sx: 1 - 0.03 * breath,
        sy: 1 + 0.05 * breath,
        rotate: 3 * wobble(p, 0.36, 0.7, 2),
      },
      parts: { ...flare(bump(p, 0.1, 0.5)), ...snort(p, 0.33, 0.85), ...flick(p, 0.3, 0.46, -16) },
    };
  },
};

const headShake: BotAct = {
  id: "head-shake",
  seconds: 2.4,
  frame(p) {
    // Shakes off a fly: the head swings side to side, quick at first, then settles.
    const decay = 1 - span(p, 0.15, 0.8);
    const swing = wobble(p, 0.1, 0.8, 3) * decay;
    return {
      yaw: 0.42 * swing,
      look: { x: 0.6 * swing, y: 0 },
      body: { rotate: -4 * swing, y: -1.2 * bump(p, 0.1, 0.8) },
      // The ears flap a beat behind the head.
      parts: {
        earL: { rotate: 14 * (wobble(p, 0.14, 0.84, 3) * (1 - span(p, 0.2, 0.84))) },
        earR: { rotate: 14 * (wobble(p, 0.14, 0.84, 3) * (1 - span(p, 0.2, 0.84))) },
      },
    };
  },
};

const charge: BotAct = {
  id: "charge",
  big: true,
  seconds: 4,
  frame(p) {
    // Turns, lowers its head, scrapes the ground twice with a snort, charges a few steps, and walks back.
    const yaw = keys(p, [
      [0, 0],
      [0.08, 0.42],
      [0.62, 0.42],
      [0.7, -0.38],
      [0.9, -0.38],
      [0.98, 0],
    ]);
    const lower = keys(p, [
      [0.08, 0],
      [0.16, 1],
      [0.56, 1],
      [0.64, 0],
    ]);
    // The scrape: the head heaves back twice before the run.
    const scrape = bump(p, 0.18, 0.26) + bump(p, 0.27, 0.35);
    const x = keys(p, [
      [0.38, 0],
      [0.5, 12],
      [0.54, 11],
      [0.7, 11],
      [0.9, 0],
    ]);
    const run = bump(p, 0.38, 0.52);
    const walk = hop(p, 0.7, 0.8, 2.5).y + hop(p, 0.8, 0.9, 2.5).y;
    return {
      yaw,
      look: { x: yaw * 1.6, y: 0.3 * lower },
      body: {
        x: x - 1.8 * scrape,
        y: 2 * lower + walk,
        rotate: 7 * lower + 5 * run,
        sx: 1 + 0.04 * lower - 0.04 * run,
        sy: 1 - 0.06 * lower + 0.04 * run,
      },
      parts: {
        ...flare(bump(p, 0.18, 0.4)),
        ...snort(p, 0.3, 0.6, 0.8),
        earL: { rotate: -18 * lower },
        earR: { rotate: 18 * lower },
      },
    };
  },
};

const greet: BotAct = {
  id: "nod",
  seconds: 1.8,
  frame(p) {
    // Two friendly nods and a small, pleased puff.
    const nod = bump(p, 0.06, 0.36) + bump(p, 0.36, 0.66);
    return {
      happy: p > 0.1 && p < 0.85,
      body: { y: 2.5 * nod, sy: 1 - 0.04 * nod, rotate: 2 * nod },
      parts: { ...flare(bump(p, 0.5, 0.8)), ...snort(p, 0.62, 1, 0.55) },
    };
  },
};

/** A clod of dirt kicked back over [a, b]: it arcs out and up to one side and fades as it falls. */
const kicked = (p: number, a: number, b: number, side: 1 | -1): ActPart => {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return {};
  return {
    x: side * 22 * t,
    y: -30 * t + 32 * t * t,
    rotate: side * 90 * t,
    opacity: Math.min(1, t * 6) * (1 - span(t, 0.65, 1)),
  };
};

const working: BotAct = {
  id: "paw-the-ground",
  still: 0.27,
  seconds: 1.8,
  frame(p) {
    // Hard at it: head low, it paws the ground twice a beat, its head jerking back with each stroke
    // and a clod of dirt flying out behind, ears flat back.
    const scrape = bump(p, 0, 0.5) + bump(p, 0.5, 1);
    return {
      look: { x: 0, y: 0.7 },
      body: {
        x: -3 * scrape,
        y: 2.5 + 1.5 * scrape,
        rotate: 5 + 4 * scrape,
        sx: 1 + 0.03 * scrape,
        sy: 1 - 0.05 * scrape,
      },
      parts: {
        dirtL: kicked(p, 0.08, 0.56, -1),
        dirtR: kicked(p, 0.58, 1, 1),
        earL: { rotate: -16 },
        earR: { rotate: 16 },
      },
    };
  },
};

const waiting: BotAct = {
  id: "ears-up",
  still: 0.125,
  seconds: 2.8,
  frame(p) {
    // Needs the owner: leans in toward him with both ears pricked up, and swings the bell under its
    // chin to ring for him.
    const wiggle = Math.sin(2 * Math.PI * 2 * p);
    const swing = Math.sin(2 * Math.PI * 2 * p);
    // The clapper lags the bell a little, so it strikes each side.
    const clap = Math.sin(2 * Math.PI * 2 * p - 0.6);
    return {
      look: { x: 0, y: 0 },
      body: { sx: 1.05, sy: 1.05, rotate: 3 },
      parts: {
        bell: { opacity: 1, rotate: 22 * swing },
        clapper: { opacity: 1, rotate: 28 * clap },
        earL: { rotate: 34 + 8 * wiggle },
        earR: { rotate: -34 + 8 * wiggle },
      },
    };
  },
};

const done: BotAct = {
  id: "proud-toss",
  seconds: 2.4,
  frame(p) {
    // Crouches, rears up proud, blows a big double snort, and tosses its horns as it lands.
    const leap = hop(p, 0.04, 0.56, 10);
    const rear = bump(p, 0.12, 0.52);
    return {
      happy: p > 0.1,
      body: {
        y: leap.y,
        sx: leap.sx,
        sy: leap.sy,
        rotate: -6 * rear + 5 * wobble(p, 0.54, 0.94, 2),
      },
      parts: {
        ...flare(bump(p, 0.1, 0.45)),
        ...snort(p, 0.22, 0.75, 1.1),
        ...flick(p, 0.1, 0.6, 26),
      },
    };
  },
};

export const rig: BotRig = {
  body: BODY,
  parts,
  idle: [snortAct, headShake, charge],
  greet,
  working,
  waiting,
  done,
};
