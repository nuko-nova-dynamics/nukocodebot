import { hop, keys } from "../motion.ts";
import { type BotAct, type BotRig, type RigPart, bump, wobble } from "../types.ts";

/**
 * The egg: a round-bottomed shell that rocks like a weeble, gets kicked from inside, and cracks
 * open at the top. The lid is the shell's top above a zigzag crack; under it sits the shell's
 * inside, a shade darker, so lifting the lid shows the egg open. A yellow chick wing hides behind
 * its right side and pokes out to wave at the owner when the egg needs him. All rest hidden.
 */

// The lid's zigzag edge, well above the eyes, then the shell's own outline over the top (the
// gallery egg's first curve, split at its middle).
const LID =
  "M28 25L34 22L39 28L44.5 22L50 28L55.5 22L61 28L66 22L72 25" +
  "C66 16 58 10 50 10C42 10 34 16 28 25Z";
// The crack: that zigzag as a band about 4 thick.
const CRACK =
  "M28.5 22.8L34 19.8L39 25.8L44.5 19.8L50 25.8L55.5 19.8L61 25.8L66 19.8L71.5 22.8" +
  "V27.2L66 24.2L61 30.2L55.5 24.2L50 30.2L44.5 24.2L39 30.2L34 24.2L28.5 27.2Z";

// The lid is white on white for the default egg, so it carries a shaded outline.
const parts: ReadonlyArray<RigPart> = [
  { id: "inside", layer: "front", d: LID, fill: "shade", origin: [50, 25], rest: { opacity: 0 } },
  {
    id: "lid",
    layer: "front",
    d: LID,
    fill: "body",
    stroke: "shade",
    strokeWidth: 1.6,
    origin: [50, 25],
    rest: { opacity: 0 },
  },
  { id: "crack", layer: "front", d: CRACK, fill: "ink", origin: [50, 25], rest: { opacity: 0 } },
  {
    id: "wing",
    layer: "back",
    d: "M72 62C76 52 88 46 97 47C96 55 88 63 74 66Z",
    fill: "#ffcf3a",
    stroke: "shade",
    strokeWidth: 1.4,
    origin: [74, 63],
    rest: { opacity: 0 },
  },
];

/** The shell with its crack showing by `crack` (0 to 1) and its lid lifted `lift` units, tipped `tip` degrees. */
function shell(crack: number, lift: number, tip = 0) {
  const open = lift > 0.05 || Math.abs(tip) > 0.05;
  return {
    crack: { opacity: crack },
    inside: { opacity: open ? 1 : 0 },
    lid: open ? { opacity: 1, y: -lift, rotate: tip } : { opacity: 0 },
  };
}

/** A tip of `angle` degrees on its round bottom: it rolls the way it tips. */
const roll = (angle: number) => ({ rotate: angle, x: angle * 0.45 });

const rock: BotAct = {
  id: "rock",
  seconds: 2.8,
  frame(p) {
    // Leans back, tips over onto its side and rocks to a stop, each swing smaller, like a weeble.
    const tilt = keys(p, [
      [0, 0],
      [0.12, -3],
      [0.3, 7],
      [0.48, -5],
      [0.64, 3],
      [0.78, -1.5],
      [0.9, 0],
    ]);
    return { look: { x: tilt / 7, y: 0.2 }, body: roll(tilt) };
  },
};

const kick: BotAct = {
  id: "kick",
  seconds: 2.6,
  frame(p) {
    // Something kicks inside: two jolts, the egg looks down at itself, then rocks still.
    const jolt = bump(p, 0.1, 0.2) + 0.7 * bump(p, 0.3, 0.4);
    const tilt = 5 * bump(p, 0.1, 0.22) - 4 * bump(p, 0.3, 0.42) + 2.5 * wobble(p, 0.62, 0.92, 1.5);
    return {
      look: { x: 0.1, y: 0.9 * bump(p, 0.36, 0.7) - 0.4 * bump(p, 0.08, 0.36) },
      body: { ...roll(tilt), y: -3 * jolt, sy: 1 + 0.05 * jolt, sx: 1 - 0.03 * jolt },
    };
  },
};

const peek: BotAct = {
  id: "peek",
  seconds: 3.6,
  frame(p) {
    // Shivers, cracks along its top, lifts the lid to peek left and right, and shuts it again.
    const crack = keys(p, [
      [0.1, 0],
      [0.18, 1],
      [0.86, 1],
      [0.98, 0],
    ]);
    const lift = keys(p, [
      [0.26, 0],
      [0.38, 11],
      [0.7, 11],
      [0.78, 0],
    ]);
    const tip = keys(p, [
      [0.26, 0],
      [0.38, -8],
      [0.48, -8],
      [0.56, 8],
      [0.66, 8],
      [0.76, 0],
    ]);
    const glance = keys(p, [
      [0.38, 0],
      [0.44, -0.8],
      [0.5, -0.8],
      [0.58, 0.8],
      [0.66, 0.8],
      [0.72, 0],
    ]);
    const land = bump(p, 0.77, 0.87);
    return {
      look: {
        x: glance,
        y:
          -0.5 *
          keys(p, [
            [0.26, 0],
            [0.36, 1],
            [0.7, 1],
            [0.76, 0],
          ]),
      },
      body: {
        rotate: 2.5 * wobble(p, 0.02, 0.2, 4),
        y:
          -1.5 *
          keys(p, [
            [0.26, 0],
            [0.38, 1],
            [0.7, 1],
            [0.78, 0],
          ]),
        sx: 1 + 0.04 * land,
        sy: 1 - 0.05 * land,
      },
      parts: shell(crack, lift, tip),
    };
  },
};

const greet: BotAct = {
  id: "tip-lid",
  seconds: 1.9,
  frame(p) {
    // Tips its lid like a hat, with a small bow.
    const crack = keys(p, [
      [0, 0],
      [0.08, 1],
      [0.86, 1],
      [0.97, 0],
    ]);
    const lift = keys(p, [
      [0.1, 0],
      [0.28, 8],
      [0.66, 8],
      [0.8, 0],
    ]);
    const tip = keys(p, [
      [0.1, 0],
      [0.28, -16],
      [0.66, -16],
      [0.8, 0],
    ]);
    return {
      happy: p > 0.22 && p < 0.78,
      body: {
        ...roll(
          4 *
            keys(p, [
              [0.12, 0],
              [0.3, 1],
              [0.64, 1],
              [0.8, 0],
            ]),
        ),
      },
      parts: shell(crack, lift, tip),
    };
  },
};

const working: BotAct = {
  id: "incubate",
  seconds: 2,
  // Tipped to its right with the lid knocked open.
  still: 0.32,
  frame(p) {
    // Hatching while it works: cracked across the top, it rocks hard side to side, and at each end
    // of a swing something inside knocks twice, tapping the lid open and jolting the shell.
    const swing = Math.sin(2 * Math.PI * p);
    const knock =
      bump(p, 0.2, 0.27) + bump(p, 0.29, 0.36) + bump(p, 0.7, 0.77) + bump(p, 0.79, 0.86);
    return {
      look: { x: 0.3 * swing, y: 0.45 },
      body: { ...roll(9 * swing), y: -2.5 * knock, sx: 1 - 0.03 * knock, sy: 1 + 0.05 * knock },
      parts: shell(1, 2.5 + 5 * knock, -8 * knock * Math.sign(swing)),
    };
  },
};

const waiting: BotAct = {
  id: "wing-wave",
  seconds: 2.2,
  // The wing raised at the top of its wave.
  still: 0.25,
  frame(p) {
    // Needs the owner: the chick inside pokes a wing out of its side and waves it at him, the egg
    // leaning his way.
    return {
      look: { x: 0.1, y: 0.05 },
      body: roll(-4),
      parts: { wing: { opacity: 1, x: 7, rotate: -4 - 14 * Math.sin(2 * Math.PI * p) } },
    };
  },
};

const done: BotAct = {
  id: "hatch",
  seconds: 2.4,
  frame(p) {
    // Cracks, pops its lid high, hops for joy under it, and catches the lid back on.
    const crack = keys(p, [
      [0.02, 0],
      [0.12, 1],
      [0.86, 1],
      [0.97, 0],
    ]);
    const lift = keys(p, [
      [0.2, 0],
      [0.36, 20],
      [0.56, 20],
      [0.72, 0],
    ]);
    const tip = keys(p, [
      [0.2, 0],
      [0.36, -24],
      [0.5, 14],
      [0.66, -4],
      [0.72, 0],
    ]);
    const jump = hop(p, 0.22, 0.6, 9);
    const land = bump(p, 0.71, 0.8);
    return {
      happy: p > 0.18 && p < 0.9,
      body: {
        y: jump.y,
        rotate: 2 * wobble(p, 0, 0.16, 3),
        sx: jump.sx * (1 + 0.04 * land),
        sy: jump.sy * (1 - 0.05 * land),
      },
      parts: shell(crack, lift, tip),
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [rock, kick, peek],
  greet,
  working,
  waiting,
  done,
};
