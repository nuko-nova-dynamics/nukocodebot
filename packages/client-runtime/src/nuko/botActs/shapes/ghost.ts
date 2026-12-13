import { keys } from "../motion.ts";
import { type BotAct, type BotRig, type RigPart, bump, wobble } from "../types.ts";

/**
 * The ghost: it floats. Two stubby arms, a shade darker, hang hidden behind its sheet and swing
 * out from the shoulders to wave, spook and cheer; a round mouth opens for "boo".
 */

// An arm hanging straight down from its shoulder, hidden behind the sheet until it swings out; a
// shaded outline keeps a white arm readable on a white page.
const arm = (x: number) => `M${x - 5} 52A5 5 0 0 1 ${x + 5} 52V71A5 5 0 0 1 ${x - 5} 71Z`;

const parts: ReadonlyArray<RigPart> = [
  {
    id: "armL",
    layer: "back",
    d: arm(34),
    fill: "body",
    stroke: "shade",
    strokeWidth: 1.6,
    origin: [34, 52],
    rest: { opacity: 0 },
  },
  {
    id: "armR",
    layer: "back",
    d: arm(66),
    fill: "body",
    stroke: "shade",
    strokeWidth: 1.6,
    origin: [66, 52],
    rest: { opacity: 0 },
  },
  {
    id: "mouth",
    layer: "front",
    d: "M50 52C53.5 52 55.5 55 55.5 58.5C55.5 62 53.5 64.5 50 64.5C46.5 64.5 44.5 62 44.5 58.5C44.5 55 46.5 52 50 52Z",
    fill: "ink",
    origin: [50, 58],
    rest: { opacity: 0 },
  },
];

/** An arm swung out by `angle` degrees; it shows only once it is out from behind the sheet. */
const swing = (angle: number) => ({ rotate: angle, opacity: Math.min(1, Math.abs(angle) / 12) });

/** Both arms out by `left` and `right` degrees: 90 holds an arm straight out, 150 up over the head. */
const arms = (left: number, right: number) => ({ armL: swing(left), armR: swing(-right) });

/** The mouth open by `open` (0 to 1). */
const mouth = (open: number) =>
  open <= 0.01 ? { opacity: 0 } : { opacity: Math.min(1, open * 3), scale: 0.3 + 0.7 * open };

const float: BotAct = {
  id: "float",
  seconds: 3.8,
  frame(p) {
    // Lifts off the ground, drifts over and back with its sheet trailing, and settles down.
    const rise = keys(p, [
      [0, 0],
      [0.16, -6],
      [0.82, -6],
      [0.96, 0],
    ]);
    const x = keys(p, [
      [0.12, 0],
      [0.38, 7],
      [0.62, -5],
      [0.86, 0],
    ]);
    // It leans into each drift and its sheet trails behind.
    const lean = keys(p, [
      [0.12, 0],
      [0.24, 7],
      [0.38, -2],
      [0.5, -7],
      [0.64, 2],
      [0.76, 3],
      [0.88, 0],
    ]);
    const bob = 1.5 * wobble(p, 0.16, 0.82, 3);
    const land = bump(p, 0.92, 1);
    return {
      look: { x: lean / 7, y: 0.3 },
      body: { x, y: rise + bob, rotate: lean, sx: 1 + 0.05 * land, sy: 1 - 0.06 * land },
      parts: arms(30 * bump(p, 0.14, 0.86) - lean * 2, 30 * bump(p, 0.14, 0.86) + lean * 2),
    };
  },
};

const boo: BotAct = {
  id: "boo",
  big: true,
  seconds: 2.8,
  frame(p) {
    // Ducks low, springs up big with its arms high and its mouth open, then giggles.
    const duck = keys(p, [
      [0.04, 0],
      [0.22, 1],
      [0.3, 0],
    ]);
    const loom = keys(p, [
      [0.26, 0],
      [0.36, 1],
      [0.6, 1],
      [0.74, 0],
    ]);
    const raise = 150 * loom;
    return {
      happy: p > 0.74 && p < 0.95,
      look: { x: 0, y: -0.1 },
      body: {
        y: -6 * loom,
        sx: 1 + 0.08 * duck + 0.1 * loom,
        sy: 1 - 0.12 * duck + 0.12 * loom,
        rotate: 3 * wobble(p, 0.36, 0.6, 2) + 4 * wobble(p, 0.74, 0.96, 2),
      },
      parts: {
        ...arms(raise + 10 * wobble(p, 0.36, 0.6, 2), raise - 10 * wobble(p, 0.36, 0.6, 2)),
        mouth: mouth(loom),
      },
    };
  },
};

const spook: BotAct = {
  id: "spook",
  seconds: 3.6,
  frame(p) {
    // Holds both arms out and sways side to side: the slow "oooOOooo" of a proper ghost.
    const out = keys(p, [
      [0.06, 0],
      [0.2, 1],
      [0.8, 1],
      [0.94, 0],
    ]);
    const sway = wobble(p, 0.12, 0.88, 2);
    return {
      look: { x: sway * 0.8, y: 0 },
      body: { x: 5 * sway, y: -4 * out, rotate: 6 * sway },
      parts: { ...arms(100 * out - 25 * sway, 100 * out + 25 * sway), mouth: mouth(0.6 * out) },
    };
  },
};

const greet: BotAct = {
  id: "open-arms",
  seconds: 1.8,
  frame(p) {
    // Floats up a little and throws both arms open: "hi!"
    const open = keys(p, [
      [0, 0],
      [0.2, 85],
      [0.72, 85],
      [0.92, 0],
    ]);
    return {
      happy: p > 0.15 && p < 0.85,
      body: { y: -4 * bump(p, 0, 1), sx: 1 + 0.04 * bump(p, 0.1, 0.5) },
      parts: arms(open + 8 * wobble(p, 0.2, 0.72, 1.5), open + 8 * wobble(p, 0.2, 0.72, 1.5)),
    };
  },
};

const working: BotAct = {
  id: "paddle",
  seconds: 1.6,
  // Up at the top of a stroke, both arms swept out.
  still: 0.5,
  frame(p) {
    // Hovering over the work, kept up by a steady paddle: both arms sweep out and down in each
    // stroke and the ghost lifts with it, sheet swaying.
    const stroke = Math.sin(Math.PI * p) ** 2;
    return {
      look: { x: 0, y: 0.5 },
      body: { y: -4 - 3 * stroke, rotate: 3 * Math.sin(2 * Math.PI * p) },
      parts: arms(55 + 40 * stroke, 55 + 40 * stroke),
    };
  },
};

const waiting: BotAct = {
  id: "over-here",
  seconds: 2.4,
  // Its arm at the top of a wave.
  still: 0.125,
  frame(p) {
    // Needs the owner: holds an arm up and waves it at him, leaning his way.
    return {
      look: { x: 0, y: 0.05 },
      body: { rotate: -4 },
      parts: { armR: { ...swing(-(115 + 20 * Math.sin(4 * Math.PI * p))), x: 4, y: -3 } },
    };
  },
};

const done: BotAct = {
  id: "whoosh",
  seconds: 2.4,
  frame(p) {
    // Whooshes up with both arms high, twirls side to side, and floats back down.
    const rise = keys(p, [
      [0.04, 0],
      [0.12, 2],
      [0.32, -12],
      [0.7, -12],
      [0.94, 0],
    ]);
    const cheer = keys(p, [
      [0.1, 0],
      [0.28, 1],
      [0.74, 1],
      [0.92, 0],
    ]);
    const crouch = bump(p, 0.02, 0.16);
    const land = bump(p, 0.9, 1);
    const twirl = wobble(p, 0.3, 0.74, 2);
    return {
      happy: p > 0.14 && p < 0.92,
      body: {
        y: rise,
        rotate: 9 * twirl,
        sx: 1 + 0.08 * crouch + 0.05 * land,
        sy: 1 - 0.1 * crouch - 0.06 * land + 0.05 * cheer,
      },
      parts: arms(145 * cheer - 20 * twirl, 145 * cheer + 20 * twirl),
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [float, boo, spook],
  greet,
  working,
  waiting,
  done,
};
