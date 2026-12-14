import { hop, keys } from "../motion.ts";
import {
  type ActPart,
  type BotAct,
  type BotRig,
  type RigPart,
  bump,
  clamp01,
  span,
  wobble,
} from "../types.ts";

/**
 * The bunny: long ears of its own, big hind feet out at its sides and two small front paws under
 * it, so it can hop, sit up and listen, scratch, dig, and hold up a carrot when it needs the owner. The ears come off the gallery
 * silhouette and twitch, perk and flop as parts; the front paws are drawn over the body in its own
 * color with a thin outline, and the cotton tail shows only when it turns away.
 */

// The gallery bunny (packages/client-runtime/src/state/botAvatar.ts) without its ears.
const BODY = "M50 40C68 40 80 50 80 64C80 78 68 86 50 86C32 86 20 78 20 64C20 50 32 40 50 40Z";
const EAR_L = "M30 46C26 36 24 24 26 16C28 10 34 10 37 15C40 22 42 34 42 44Z";
const EAR_R = "M58 44C58 34 61 22 66 15C69 10 76 11 76 17C76 25 74 36 70 46Z";

const oval = (cx: number, cy: number, rx: number, ry: number) =>
  `M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0Z`;

// A paw is a capsule hanging from its hip; it swings about the hip.
const paw = (x: number, top: number, bottom: number, width: number) => {
  const r = width / 2;
  return `M${x - r} ${top + r}A${r} ${r} 0 0 1 ${x + r} ${top + r}V${bottom - r}A${r} ${r} 0 0 1 ${x - r} ${bottom - r}Z`;
};

// The tail sits on the body's left edge, for a bunny turned to its right; turned left, it moves over.
const TAIL_ACROSS = 38;
// Dirt kicked up while digging keeps a dark earthy brown in either theme.
const DIRT = "#7c4a1e";
const DIRT_EDGE = "#c08a52";
// The carrot it holds up to the owner while it waits: orange root, green top, drawn upright.
const CARROT = "M81 45Q86 42.5 91 45L86.9 67Q86 68.6 85.1 67Z";
const CARROT_TOP =
  "M84 45C80 39 80 35 82 32.5C84 36 85.5 40 86.2 45ZM86.2 45C86 39 87 34 89.2 31.5C90.4 35.5 89.6 40.5 87.8 45ZM88 45.5C90 41 93 38 95.5 37.8C94.6 41 91.6 44 89.2 46Z";

const parts: ReadonlyArray<RigPart> = [
  { id: "earL", layer: "back", d: EAR_L, fill: "body", origin: [36, 45] },
  { id: "earR", layer: "back", d: EAR_R, fill: "body", origin: [64, 45] },
  { id: "footL", layer: "back", d: oval(30, 85.5, 9, 4.5), fill: "shade", origin: [36, 85] },
  { id: "footR", layer: "back", d: oval(70, 85.5, 9, 4.5), fill: "shade", origin: [64, 85] },
  {
    id: "clodL",
    layer: "back",
    d: oval(34, 86, 8, 7),
    fill: DIRT,
    stroke: DIRT_EDGE,
    strokeWidth: 1.6,
    origin: [34, 86],
    rest: { opacity: 0 },
  },
  {
    id: "clodR",
    layer: "back",
    d: oval(66, 86, 8, 7),
    fill: DIRT,
    stroke: DIRT_EDGE,
    strokeWidth: 1.6,
    origin: [66, 86],
    rest: { opacity: 0 },
  },
  {
    id: "pawL",
    layer: "front",
    d: paw(43, 76, 90, 7.5),
    fill: "body",
    stroke: "shade",
    strokeWidth: 1.2,
    origin: [43, 77],
  },
  {
    id: "pawR",
    layer: "front",
    d: paw(57, 76, 90, 7.5),
    fill: "body",
    stroke: "shade",
    strokeWidth: 1.2,
    origin: [57, 77],
  },
  {
    id: "tail",
    layer: "front",
    d: oval(31, 72, 6, 6),
    fill: "light",
    origin: [31, 72],
    rest: { opacity: 0 },
  },
  {
    id: "carrot",
    layer: "front",
    d: CARROT,
    fill: "#f97316",
    stroke: "#9a3412",
    strokeWidth: 1,
    origin: [86, 67],
    rest: { opacity: 0 },
  },
  {
    id: "carrotTop",
    layer: "front",
    d: CARROT_TOP,
    fill: "#16a34a",
    origin: [86, 67],
    rest: { opacity: 0 },
  },
];

/** The tail, seen from behind as the bunny turns: on whichever side its back faces. */
const tailFor = (yaw: number): ActPart => ({
  x: yaw < 0 ? TAIL_ACROSS : 0,
  opacity: 0.95 * clamp01((Math.abs(yaw) - 0.1) / 0.3),
});

/** One quick ear twitch over [a, b]: out and back. */
const twitch = (p: number, a: number, b: number, degrees: number) => degrees * bump(p, a, b);

/** Paws tucked, feet trailing and ears swept back while airborne, `air` from 0 to 1. */
const tucked = (air: number) => ({
  pawL: { y: -3 * air, rotate: 12 * air },
  pawR: { y: -3 * air, rotate: -12 * air },
  footL: { y: 2 * air, rotate: -14 * air },
  footR: { y: 2 * air, rotate: 14 * air },
  earL: { rotate: -10 * air },
  earR: { rotate: 10 * air },
});

const hopAbout: BotAct = {
  id: "hop-about",
  big: true,
  seconds: 4,
  frame(p) {
    // Turns to its right, two hops over, turns round, two hops home, faces the owner again.
    const yaw = keys(p, [
      [0, 0],
      [0.1, 0.45],
      [0.48, 0.45],
      [0.56, -0.45],
      [0.9, -0.45],
      [0.98, 0],
    ]);
    const x = keys(p, [
      [0.12, 0],
      [0.29, 5.5],
      [0.46, 11],
      [0.58, 11],
      [0.74, 5.5],
      [0.9, 0],
    ]);
    const hops = [
      hop(p, 0.12, 0.29, 7),
      hop(p, 0.29, 0.46, 7),
      hop(p, 0.58, 0.74, 7),
      hop(p, 0.74, 0.9, 7),
    ];
    const air =
      bump(p, 0.155, 0.255) + bump(p, 0.325, 0.425) + bump(p, 0.615, 0.715) + bump(p, 0.785, 0.885);
    return {
      yaw,
      look: { x: yaw * 1.6, y: 0.1 },
      body: {
        x,
        y: hops.reduce((sum, h) => sum + h.y, 0),
        sx: hops.reduce((product, h) => product * h.sx, 1),
        sy: hops.reduce((product, h) => product * h.sy, 1),
      },
      parts: { ...tucked(air), tail: tailFor(yaw) },
    };
  },
};

const listen: BotAct = {
  id: "listen",
  seconds: 3.4,
  frame(p) {
    // Hears something: sits up tall, swivels one ear then the other toward it, looks, and drops back.
    const up = keys(p, [
      [0.04, 0],
      [0.18, 1],
      [0.78, 1],
      [0.92, 0],
    ]);
    const lookX = keys(p, [
      [0.2, 0],
      [0.28, -0.9],
      [0.46, -0.9],
      [0.54, 0.9],
      [0.7, 0.9],
      [0.78, 0],
    ]);
    return {
      look: { x: lookX, y: -0.3 },
      yaw: 0.2 * lookX,
      body: { sy: 1 + 0.1 * up, sx: 1 - 0.05 * up },
      parts: {
        pawL: { y: -8 * up, rotate: 28 * up },
        pawR: { y: -8 * up, rotate: -28 * up },
        earL: {
          rotate: -14 * span(p, 0.2, 0.3) * (1 - span(p, 0.46, 0.56)) + twitch(p, 0.34, 0.42, 8),
        },
        earR: {
          rotate: 14 * span(p, 0.5, 0.6) * (1 - span(p, 0.72, 0.82)) + twitch(p, 0.62, 0.7, -8),
        },
      },
    };
  },
};

const scratch: BotAct = {
  id: "scratch",
  seconds: 3.2,
  frame(p) {
    // Leans over, brings a hind foot up by its ear, scratches with its eyes shut, and shakes off.
    const up = keys(p, [
      [0.06, 0],
      [0.22, 1],
      [0.72, 1],
      [0.86, 0],
    ]);
    const rub = wobble(p, 0.24, 0.7, 5);
    const shake = wobble(p, 0.86, 0.98, 2);
    return {
      ...(p > 0.26 && p < 0.72 ? { eyes: "closed" as const } : {}),
      body: { rotate: 8 * up + 2.5 * shake, sx: 1 + 0.03 * up, sy: 1 - 0.04 * up },
      parts: {
        footR: { x: 17 * up, y: -27 * up + 2.2 * rub, rotate: -50 * up },
        earR: { rotate: 18 * up + 5 * rub },
        earL: { rotate: 8 * shake },
      },
    };
  },
};

const twitchy: BotAct = {
  id: "twitch",
  seconds: 2.6,
  frame(p) {
    // Sniffs the air with little bobs, one ear twitching, then flops an ear down and back up.
    const sniff = wobble(p, 0.08, 0.4, 4);
    const flop = keys(p, [
      [0.5, 0],
      [0.62, 1],
      [0.8, 1],
      [0.94, 0],
    ]);
    return {
      look: { x: 0.2, y: -0.2 },
      body: { sy: 1 + 0.015 * sniff, y: -0.4 * Math.abs(sniff) },
      parts: {
        earR: { rotate: twitch(p, 0.12, 0.2, 10) + twitch(p, 0.26, 0.34, 10) + 55 * flop },
        earL: { rotate: twitch(p, 0.36, 0.44, -8) },
      },
    };
  },
};

const greet: BotAct = {
  id: "binky",
  seconds: 1.8,
  frame(p) {
    // A binky: a joyful hop with a twist in the air and a kick of the hind feet.
    const leap = hop(p, 0.04, 0.7, 13);
    const air = bump(p, 0.18, 0.6);
    return {
      happy: p > 0.12 && p < 0.9,
      yaw: 0.35 * wobble(p, 0.2, 0.62, 1),
      body: { y: leap.y, sx: leap.sx, sy: leap.sy, rotate: 7 * wobble(p, 0.2, 0.62, 1) },
      parts: {
        ...tucked(air),
        footL: { x: -4 * air, y: 2 * air, rotate: 30 * air },
        footR: { x: 4 * air, y: 2 * air, rotate: -30 * air },
      },
    };
  },
};

/** A clod of dirt thrown back over [a, b]: it arcs out and up to one side and fades as it falls. */
const clod = (p: number, a: number, b: number, side: 1 | -1): ActPart => {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return {};
  return {
    x: side * 20 * t,
    y: -34 * t + 34 * t * t,
    rotate: side * 90 * t,
    opacity: Math.min(1, t * 6) * (1 - span(t, 0.65, 1)),
  };
};

const working: BotAct = {
  id: "dig",
  still: 0.32,
  seconds: 1.6,
  frame(p) {
    // Digging: leans in and rocks, front paws scraping in turn, a clod of dirt flying out each
    // side, ears bobbing with the work.
    const left = bump(p, 0, 0.5);
    const right = bump(p, 0.5, 1);
    const push = Math.sin(2 * Math.PI * 2 * p) ** 2;
    return {
      look: { x: 0, y: 0.8 },
      body: { y: 2 * push, sy: 1 - 0.05 * push, rotate: 4 * Math.sin(2 * Math.PI * p) },
      parts: {
        pawL: { rotate: 38 * left, y: -3 * left },
        pawR: { rotate: -38 * right, y: -3 * right },
        clodL: clod(p, 0.12, 0.62, -1),
        clodR: clod(p, 0.62, 1, 1),
        earL: { rotate: -8 * push },
        earR: { rotate: 8 * push },
      },
    };
  },
};

const waiting: BotAct = {
  id: "paw-wave",
  still: 0.375,
  seconds: 2.8,
  frame(p) {
    // Needs the owner: holds a carrot up and out at its side in one paw, waving it slowly, ears perked
    // his way, one twitching.
    const wave = Math.sin(2 * Math.PI * 2 * p);
    const carrot = { opacity: 1, rotate: 10 * wave };
    return {
      look: { x: 0, y: 0 },
      body: { rotate: -2.5 },
      parts: {
        pawR: { rotate: -120 + 6 * wave, x: 14, y: -8 },
        carrot,
        carrotTop: carrot,
        earL: { rotate: 6 },
        earR: { rotate: -6 + twitch(p, 0.5, 0.6, 12) },
      },
    };
  },
};

const done: BotAct = {
  id: "double-binky",
  seconds: 2.4,
  frame(p) {
    // Two binkies, the first big and twisting, the second small.
    const first = hop(p, 0.03, 0.5, 15);
    const second = hop(p, 0.54, 0.86, 7);
    const air = bump(p, 0.14, 0.44) + bump(p, 0.62, 0.8);
    const kick = bump(p, 0.18, 0.42);
    return {
      happy: true,
      yaw: 0.4 * wobble(p, 0.14, 0.46, 1),
      body: {
        y: first.y + second.y,
        sx: first.sx * second.sx,
        sy: first.sy * second.sy,
        rotate: 9 * wobble(p, 0.14, 0.46, 1),
      },
      parts: {
        ...tucked(air),
        footL: { x: -4 * kick, y: 2 * air, rotate: 34 * kick },
        footR: { x: 4 * kick, y: 2 * air, rotate: -34 * kick },
      },
    };
  },
};

export const rig: BotRig = {
  body: BODY,
  parts,
  idle: [hopAbout, listen, scratch, twitchy],
  greet,
  working,
  waiting,
  done,
};
