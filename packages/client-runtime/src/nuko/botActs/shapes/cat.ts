import { hop, keys, stride, walkBob } from "../motion.ts";
import { type BotAct, type BotRig, type RigPart, bump, span, wobble } from "../types.ts";

/**
 * The cat: four legs, ears and a tail of its own, so it can walk, stretch, groom, nap, listen
 * and pounce. Ears and tail come off the gallery silhouette and move as parts; the front legs are drawn over the
 * body in its color with a thin outline, so a raised paw still reads against the face.
 */

// The gallery cat (packages/client-runtime/src/state/botAvatar.ts) without its ears and tail.
const BODY =
  "M50 23C68 23 82 30 82 45C82 58 68 65 50 65C32 65 18 58 18 45C18 30 32 23 50 23ZM38 56L62 56C70 56 74 66 74 76C74 83 70 86 63 86L37 86C30 86 26 83 26 76C26 66 30 56 38 56Z";
const EAR_L = "M24 42C21 32 20 22 22 15C23 11 26 10 29 12C34 16 39 21 44 28L36 42Z";
const EAR_R = "M64 42L56 28C61 21 66 16 71 12C74 10 77 11 78 15C80 22 79 32 76 42Z";
const TAIL = "M70 72C77 74 81 70 80 64C79 60 81 57 84 58C87 59 88.5 63 88 68C87 77 80 83 70 81Z";

// A leg is a capsule hanging from its hip; it swings about the hip.
const leg = (x: number, top: number, bottom: number, width: number) => {
  const r = width / 2;
  return `M${x - r} ${top + r}A${r} ${r} 0 0 1 ${x + r} ${top + r}V${bottom - r}A${r} ${r} 0 0 1 ${x - r} ${bottom - r}Z`;
};

const HIP_Y = 78;
// Hind legs stand a little apart, behind and a shade darker; only their feet show below the body.
const parts: ReadonlyArray<RigPart> = [
  { id: "tail", layer: "back", d: TAIL, fill: "body", origin: [72, 77] },
  // The ears' bases hide behind the head, so they can twitch and swivel.
  { id: "earL", layer: "back", d: EAR_L, fill: "body", origin: [33, 36] },
  { id: "earR", layer: "back", d: EAR_R, fill: "body", origin: [67, 36] },
  { id: "hindL", layer: "back", d: leg(34, 76, 92, 9), fill: "shade", origin: [34, HIP_Y] },
  { id: "hindR", layer: "back", d: leg(66, 76, 92, 9), fill: "shade", origin: [66, HIP_Y] },
  {
    id: "frontL",
    layer: "front",
    d: leg(43, 76, 95, 8.5),
    fill: "body",
    stroke: "shade",
    strokeWidth: 1.4,
    origin: [43, HIP_Y],
  },
  {
    id: "frontR",
    layer: "front",
    d: leg(57, 76, 95, 8.5),
    fill: "body",
    stroke: "shade",
    strokeWidth: 1.4,
    origin: [57, HIP_Y],
  },
];

/** Diagonal pairs swing together, as a cat walks; the forward foot lifts as it passes. */
const walkLegs = (angle: number) => {
  const lift = -Math.abs(angle) / 12;
  return {
    frontL: { rotate: angle, y: angle > 0 ? lift : 0 },
    hindR: { rotate: angle, y: angle > 0 ? lift : 0 },
    frontR: { rotate: -angle, y: angle < 0 ? lift : 0 },
    hindL: { rotate: -angle, y: angle < 0 ? lift : 0 },
  };
};

const walk: BotAct = {
  id: "walk",
  seconds: 4.2,
  frame(p) {
    // Turns to its right, trots over with its tail up and swaying, turns back, trots home.
    const yaw = keys(p, [
      [0, 0],
      [0.08, 0.32],
      [0.44, 0.32],
      [0.54, -0.32],
      [0.88, -0.32],
      [0.98, 0],
    ]);
    const x = keys(p, [
      [0.08, 0],
      [0.44, 12],
      [0.54, 12],
      [0.88, 0],
    ]);
    const out = stride(p, 0.08, 0.44, 4, 32) + stride(p, 0.54, 0.88, 4, 32);
    const lean = keys(p, [
      [0.06, 0],
      [0.12, 3],
      [0.42, 3],
      [0.5, 0],
      [0.56, -3],
      [0.86, -3],
      [0.92, 0],
    ]);
    const tailUp = keys(p, [
      [0.04, 0],
      [0.14, -22],
      [0.86, -22],
      [0.97, 0],
    ]);
    return {
      yaw,
      look: { x: yaw * 2.2, y: 0.1 },
      body: { x, y: walkBob(p, 0.08, 0.44, 4) + walkBob(p, 0.54, 0.88, 4), rotate: lean },
      parts: {
        ...walkLegs(out),
        tail: { rotate: tailUp + 8 * wobble(p, 0.1, 0.9, 5) },
      },
    };
  },
};

const stretch: BotAct = {
  id: "stretch",
  seconds: 3.2,
  frame(p) {
    // Long and low with its front paws reaching out and tail high, then up again with a shake.
    const sx = keys(p, [
      [0, 1],
      [0.12, 0.97],
      [0.4, 1.16],
      [0.66, 1.16],
      [0.8, 0.96],
      [0.9, 1],
    ]);
    const sy = keys(p, [
      [0, 1],
      [0.12, 1.04],
      [0.4, 0.84],
      [0.66, 0.84],
      [0.8, 1.05],
      [0.9, 1],
    ]);
    const reach = keys(p, [
      [0.12, 0],
      [0.4, 30],
      [0.66, 30],
      [0.8, 0],
    ]);
    return {
      happy: p > 0.3 && p < 0.72,
      body: { sx, sy, rotate: 2.5 * wobble(p, 0.8, 0.98, 3) },
      parts: {
        frontL: { rotate: reach },
        frontR: { rotate: -reach },
        hindL: { rotate: -reach * 0.4 },
        hindR: { rotate: reach * 0.4 },
        tail: { rotate: -reach + 10 * wobble(p, 0.8, 0.98, 3) },
      },
    };
  },
};

const groom: BotAct = {
  id: "groom",
  seconds: 3.4,
  frame(p) {
    // Lifts a front paw to its face, licks it three times with eyes shut, puts it down.
    const raise = keys(p, [
      [0.04, 0],
      [0.2, -158],
      [0.76, -158],
      [0.9, 0],
    ]);
    const lick = 9 * wobble(p, 0.24, 0.72, 3);
    return {
      ...(p > 0.22 && p < 0.78 ? { eyes: "closed" as const } : {}),
      look: { x: -0.2, y: 0.5 },
      body: {
        rotate: keys(p, [
          [0.04, 0],
          [0.2, -5],
          [0.76, -5],
          [0.9, 0],
        ]),
        y: -0.8 * Math.abs(wobble(p, 0.24, 0.72, 3)),
      },
      parts: {
        frontL: { rotate: raise + lick, y: -3 * span(p, 0.04, 0.2) * (1 - span(p, 0.76, 0.9)) },
        // The tail curls round, content.
        tail: { rotate: 14 * bump(p, 0.1, 0.9) },
      },
    };
  },
};

const nap: BotAct = {
  id: "nap",
  seconds: 4.2,
  frame(p) {
    // Settles down low with its tail curled in, eyes drooping shut, breathes slowly, then wakes
    // with a little stretch.
    const low = keys(p, [
      [0, 0],
      [0.14, 1],
      [0.78, 1],
      [0.9, 0],
    ]);
    const breath = 0.025 * Math.sin(Math.PI * 4 * span(p, 0.2, 0.78)) * low;
    const eyes =
      p > 0.08 && p < 0.2
        ? "sleepy"
        : p >= 0.2 && p < 0.76
          ? "closed"
          : p >= 0.76 && p < 0.84
            ? "sleepy"
            : undefined;
    return {
      ...(eyes === undefined ? {} : { eyes }),
      body: {
        sx:
          1 +
          0.06 * low +
          keys(p, [
            [0.84, 0],
            [0.9, -0.04],
            [0.97, 0],
          ]),
        sy:
          1 -
          0.1 * low +
          breath +
          keys(p, [
            [0.84, 0],
            [0.9, 0.06],
            [0.97, 0],
          ]),
      },
      parts: {
        frontL: { rotate: 12 * low, sy: 1 - 0.25 * low },
        frontR: { rotate: -12 * low, sy: 1 - 0.25 * low },
        hindL: { sy: 1 - 0.2 * low },
        hindR: { sy: 1 - 0.2 * low },
        tail: { rotate: 26 * low },
        // One ear flicks in its sleep.
        earR: { rotate: 12 * bump(p, 0.46, 0.52) },
        earL: { rotate: -6 * low },
      },
    };
  },
};

const listen: BotAct = {
  id: "listen",
  seconds: 3,
  frame(p) {
    // Hears something: one ear swivels, then the other, it looks that way, then settles.
    const left = keys(p, [
      [0.06, 0],
      [0.14, -16],
      [0.5, -16],
      [0.6, 0],
    ]);
    const right = keys(p, [
      [0.32, 0],
      [0.4, 16],
      [0.78, 16],
      [0.88, 0],
    ]);
    return {
      look: {
        x: keys(p, [
          [0.08, 0],
          [0.16, -0.8],
          [0.36, -0.8],
          [0.44, 0.8],
          [0.8, 0.8],
          [0.9, 0],
        ]),
        y: -0.1,
      },
      body: { rotate: (left + right) * 0.12 },
      parts: {
        earL: { rotate: left },
        earR: { rotate: right },
        tail: { rotate: 6 * wobble(p, 0.2, 0.9, 2) },
      },
    };
  },
};

const pounce = (side: 1 | -1): BotAct => ({
  id: side === 1 ? "pounce-right" : "pounce-left",
  big: true,
  seconds: 3.2,
  frame(p) {
    // Spots something and drops into a play-bow, front low and tail lashing; wiggles, leaps at
    // it, lands, and pads back.
    const bow = keys(p, [
      [0.08, 0],
      [0.2, 1],
      [0.46, 1],
      [0.52, 0],
    ]);
    const leap = hop(p, 0.46, 0.7, 15);
    const x =
      side *
      keys(p, [
        [0.48, 0],
        [0.64, 10],
        [0.78, 10],
        [0.96, 0],
      ]);
    const tuck = bump(p, 0.52, 0.66);
    const back = stride(p, 0.78, 0.96, 2, 22);
    return {
      yaw:
        side *
        keys(p, [
          [0, 0],
          [0.08, 0.28],
          [0.76, 0.28],
          [0.82, -0.24],
          [0.96, 0],
        ]),
      look: { x: side * 0.9, y: 0.35 },
      body: {
        x,
        y: leap.y,
        sx: leap.sx * (1 + 0.12 * bow),
        sy: leap.sy * (1 - 0.2 * bow),
        // The bow tips it forward toward its prey, with the wiggle before the leap.
        rotate: side * 7 * bow + 3 * wobble(p, 0.26, 0.46, 3),
      },
      parts: {
        frontL: { rotate: 34 * bow + side * 30 * tuck + back, sy: 1 - 0.3 * tuck },
        frontR: { rotate: -34 * bow + side * 30 * tuck - back, sy: 1 - 0.3 * tuck },
        hindL: { rotate: -side * 25 * tuck - back, sy: 1 - 0.3 * tuck },
        hindR: { rotate: -side * 25 * tuck + back, sy: 1 - 0.3 * tuck },
        tail: { rotate: -30 * bow + 16 * wobble(p, 0.1, 0.46, 3) - 20 * tuck },
        // Ears forward on the prey.
        earL: { rotate: 10 * bow },
        earR: { rotate: -10 * bow },
      },
    };
  },
});

const greet: BotAct = {
  id: "wave",
  seconds: 1.8,
  frame(p) {
    // Raises a paw and waves it, tail up, and winks as the paw comes down.
    const raise = keys(p, [
      [0, 0],
      [0.18, 140],
      [0.78, 140],
      [0.95, 0],
    ]);
    return {
      ...(p > 0.15 && p < 0.7 ? { happy: true } : {}),
      ...(p >= 0.72 && p < 0.9 ? { eyes: "wink" as const } : {}),
      body: { rotate: 3 * bump(p, 0, 0.9), y: -1.5 * bump(p, 0, 0.3) },
      parts: {
        frontR: { rotate: raise + 16 * wobble(p, 0.2, 0.78, 2.5), y: -3 * bump(p, 0.1, 0.9) },
        tail: { rotate: -18 * bump(p, 0.05, 0.95) },
        earL: { rotate: -8 * bump(p, 0.02, 0.4) },
        earR: { rotate: 8 * bump(p, 0.02, 0.4) },
      },
    };
  },
};

const working: BotAct = {
  id: "kneading",
  seconds: 1.2,
  still: 0.25,
  frame(p) {
    // Crouched low and wide over the work, kneading it: each front paw reaches out past its side
    // and presses down in turn, so the pose reads even at the smallest sizes. The tail sways in
    // time and the ears follow the paws.
    const left = bump(p, 0, 0.5);
    const right = bump(p, 0.5, 1);
    const press = Math.sin(Math.PI * 2 * p) ** 2;
    return {
      look: { x: 0.2 * Math.sin(Math.PI * 2 * p), y: 0.45 },
      body: {
        y: 1.2 * press,
        sy: 0.9 + 0.02 * (1 - press),
        sx: 1.07,
        rotate: 3 * Math.sin(Math.PI * 2 * p),
      },
      parts: {
        frontL: { rotate: 58 * left, y: -3 * left },
        frontR: { rotate: -58 * right, y: -3 * right },
        hindL: { rotate: -8 },
        hindR: { rotate: 8 },
        tail: { rotate: -12 + 14 * Math.sin(Math.PI * 2 * p) },
        earL: { rotate: -6 * left },
        earR: { rotate: 6 * right },
      },
    };
  },
};

const waiting: BotAct = {
  id: "paw-up",
  seconds: 2.8,
  still: 0.4,
  frame(p) {
    // Needs the owner: raises a paw toward him, like a hand up, and taps it twice before putting it
    // down. Its tail tip twitches.
    const up = keys(p, [
      [0.06, 0],
      [0.18, 120],
      [0.62, 120],
      [0.74, 0],
    ]);
    const tap = 10 * (bump(p, 0.26, 0.36) + bump(p, 0.42, 0.52));
    return {
      look: { x: 0.05, y: 0.1 },
      parts: {
        frontR: { rotate: up + tap, y: -3 * span(p, 0.06, 0.18) * (1 - span(p, 0.62, 0.74)) },
        tail: { rotate: -10 * bump(p, 0.1, 0.3) - 10 * bump(p, 0.5, 0.7) },
        earL: { rotate: -6 * bump(p, 0.04, 0.8) },
        earR: { rotate: 6 * bump(p, 0.04, 0.8) },
      },
      body: { rotate: -1.5 * bump(p, 0.04, 0.8) },
    };
  },
};

const done: BotAct = {
  id: "happy-hops",
  seconds: 2.2,
  frame(p) {
    // Two happy hops, legs tucked in the air and tail straight up.
    const first = hop(p, 0.04, 0.44, 12);
    const second = hop(p, 0.48, 0.84, 8);
    const air = bump(p, 0.1, 0.38) + bump(p, 0.54, 0.78);
    return {
      happy: true,
      body: { y: first.y + second.y, sx: first.sx * second.sx, sy: first.sy * second.sy },
      parts: {
        frontL: { rotate: 20 * air, sy: 1 - 0.25 * air },
        frontR: { rotate: -20 * air, sy: 1 - 0.25 * air },
        hindL: { rotate: 25 * air, sy: 1 - 0.25 * air },
        hindR: { rotate: -25 * air, sy: 1 - 0.25 * air },
        tail: { rotate: -30 * bump(p, 0.02, 0.98) + 8 * wobble(p, 0.2, 0.9, 3) },
      },
    };
  },
};

export const rig: BotRig = {
  body: BODY,
  parts,
  idle: [walk, listen, stretch, groom, nap, pounce(1), pounce(-1)],
  greet,
  working,
  waiting,
  done,
};
