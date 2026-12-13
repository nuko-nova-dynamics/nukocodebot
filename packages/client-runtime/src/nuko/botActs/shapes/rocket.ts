import { hop, keys } from "../motion.ts";
import {
  type ActBody,
  type BotAct,
  type BotRig,
  type RigPart,
  bump,
  span,
  wobble,
} from "../types.ts";

/**
 * The rocket: an engine under its nozzle and smoke on the pad, so it can fire up, lift off, fly a
 * little and land. The flame hangs behind the nozzle and grows downward; the smoke stays on the
 * ground while the rocket rises.
 */

const puff = (x: number, y: number, r: number) =>
  `M${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}Z`;

// The gallery rocket (packages/client-runtime/src/state/botAvatar.ts) without its right fin, which
// comes off as a part so it can be raised like a hand.
const BODY =
  "M46 10C48 8.5 52 8.5 54 10C64 17 71 29 71 44V69C71 74 68 77 63 77H37C32 77 29 74 29 69V44C29 29 36 17 46 10ZM35 76L19.5 86.5C16 88 13 85.5 13 81C13 68 21 57 29.5 52L35 50ZM41 74H59C60 82 56 88 50 91C44 88 40 82 41 74Z";
const FIN = "M65 50L70.5 52C79 57 87 68 87 81C87 85.5 84 88 80.5 86.5L65 76Z";

const NOZZLE: readonly [number, number] = [50, 86];
const SMOKE = "#979ea8";
const parts: ReadonlyArray<RigPart> = [
  { id: "fin", layer: "back", d: FIN, fill: "body", origin: [66, 64] },
  {
    id: "smokeL",
    layer: "back",
    d: puff(38, 93, 9),
    fill: SMOKE,
    origin: [38, 93],
    rest: { opacity: 0 },
  },
  {
    id: "smokeR",
    layer: "back",
    d: puff(62, 93, 9),
    fill: SMOKE,
    origin: [62, 93],
    rest: { opacity: 0 },
  },
  {
    id: "puff",
    layer: "back",
    d: puff(50, 96, 6),
    fill: SMOKE,
    origin: [50, 96],
    rest: { opacity: 0 },
  },
  {
    id: "flame",
    layer: "back",
    d: "M40.5 82C39.5 95 45 104 50 114C55 104 60.5 95 59.5 82Z",
    fill: "#ff7a1a",
    origin: NOZZLE,
    rest: { opacity: 0 },
  },
  {
    id: "core",
    layer: "back",
    d: "M44.5 83C44.5 92 47.5 99 50 105C52.5 99 55.5 92 55.5 83Z",
    fill: "#ffd23f",
    origin: NOZZLE,
    rest: { opacity: 0 },
  },
];

/** The offset that keeps a part's point `at` on the ground spot `spot` while the whole avatar moves. */
function pinned(body: ActBody, at: readonly [number, number], spot: readonly [number, number]) {
  const angle = ((body.rotate ?? 0) * Math.PI) / 180;
  const px = spot[0] - 50 - (body.x ?? 0);
  const py = spot[1] - 90 - (body.y ?? 0);
  const rx = Math.cos(angle) * px + Math.sin(angle) * py;
  const ry = -Math.sin(angle) * px + Math.cos(angle) * py;
  return {
    x: rx / (body.sx ?? 1) + 50 - at[0],
    y: ry / (body.sy ?? 1) + 90 - at[1],
    rotate: -(body.rotate ?? 0),
  };
}

/**
 * The engine at `power` (0 off, 1 full): a flame that flickers as it burns. A looping act's flicker
 * comes round in whole cycles, so its last frame meets its first.
 */
function engine(p: number, power: number, seconds: number, loop = false) {
  if (power <= 0) return { flame: { opacity: 0 }, core: { opacity: 0 } };
  const whole = (rate: number) =>
    loop ? 2 * Math.PI * Math.round((rate * seconds) / (2 * Math.PI)) : rate * seconds;
  const flicker = 0.1 * Math.sin(whole(31) * p) + 0.06 * Math.sin(whole(53) * p + 1);
  const length = (0.35 + 0.65 * power) * (1 + flicker);
  return {
    flame: { opacity: Math.min(1, power * 2), sy: length, sx: 0.8 + 0.2 * power },
    core: { opacity: Math.min(1, power * 2), sy: length * (1 - flicker), sx: 0.8 + 0.2 * power },
  };
}

/** Smoke billowing out both sides of the pad across [a, b], pinned to the ground. */
function smoke(p: number, a: number, b: number, body: ActBody) {
  const t = span(p, a, b);
  const grow = 0.4 + 0.9 * Math.sqrt(t);
  const opacity = t <= 0 || t >= 1 ? 0 : 0.95 * Math.min(1, t * 5) * (1 - t);
  const drift = 12 * t;
  const left = pinned(body, [38, 93], [38 - drift, 93 - 2 * t]);
  const right = pinned(body, [62, 93], [62 + drift, 93 - 2 * t]);
  return {
    smokeL: t <= 0 || t >= 1 ? {} : { ...left, scale: grow, opacity },
    smokeR: t <= 0 || t >= 1 ? {} : { ...right, scale: grow, opacity },
  };
}

/** One small puff out of the nozzle across [a, b], drifting down and away. */
function nozzlePuff(p: number, a: number, b: number, side: number) {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return {};
  return {
    x: side * 7 * t,
    y: 5 * t,
    scale: 0.5 + 0.8 * t,
    opacity: 0.8 * Math.min(1, t * 6) * (1 - t),
  };
}

const liftoff: BotAct = {
  id: "liftoff",
  big: true,
  seconds: 4,
  frame(p) {
    // Crouches as the engine lights, rumbles on the pad in a cloud of smoke, lifts off, hovers and
    // sets back down.
    const crouch = bump(p, 0.02, 0.2);
    const rumble = 0.7 * Math.sin(p * 4 * 70) * bump(p, 0.1, 0.32);
    const y = keys(p, [
      [0.28, 0],
      [0.5, -11.4],
      [0.58, -12],
      [0.68, -11],
      [0.86, 0],
    ]);
    const climb = bump(p, 0.3, 0.5);
    const land = bump(p, 0.85, 0.96);
    const body = {
      x: rumble,
      y,
      sx: 1 + 0.05 * crouch - 0.03 * climb + 0.06 * land,
      sy: 1 - 0.08 * crouch + 0.06 * climb - 0.08 * land,
    };
    const power = keys(p, [
      [0.06, 0],
      [0.14, 0.5],
      [0.3, 1],
      [0.5, 1],
      [0.56, 0.6],
      [0.8, 0.7],
      [0.9, 0],
    ]);
    return {
      look: { x: 0, y: -0.7 * span(p, 0.2, 0.3) * (1 - span(p, 0.6, 0.7)) },
      happy: p > 0.5 && p < 0.72,
      body,
      parts: { ...engine(p, power, 4), ...smoke(p, 0.14, 0.78, body) },
    };
  },
};

const sputter: BotAct = {
  id: "sputter",
  seconds: 3.2,
  frame(p) {
    // The engine coughs twice, each cough a jolt and a puff of smoke; it peers down at its nozzle,
    // puzzled, and settles.
    const coughs = [0.12, 0.34] as const;
    const jolt = coughs.reduce((sum, at) => sum + bump(p, at, at + 0.08), 0);
    const flare = coughs.reduce((sum, at) => sum + bump(p, at - 0.01, at + 0.07), 0);
    return {
      look: {
        x: 0.15 * span(p, 0.45, 0.55),
        y: keys(p, [
          [0.4, 0],
          [0.52, 0.9],
          [0.78, 0.9],
          [0.9, 0],
        ]),
      },
      body: {
        y: -2.5 * jolt,
        sx: 1 - 0.03 * jolt,
        sy: 1 + 0.05 * jolt,
        rotate:
          5 *
            keys(p, [
              [0.48, 0],
              [0.58, 1],
              [0.78, 1],
              [0.9, 0],
            ]) +
          1.5 * wobble(p, 0.12, 0.44, 2),
      },
      parts: {
        ...engine(p, 0.55 * flare, 3.2),
        puff: nozzlePuff(p, 0.15, 0.5, -1),
      },
    };
  },
};

const fly: BotAct = {
  id: "fly",
  big: true,
  seconds: 3.6,
  frame(p) {
    // Hops up on its engine, banks left and right through a short flight, and lands where it began.
    const y = keys(p, [
      [0.1, 0],
      [0.24, -7],
      [0.78, -7],
      [0.92, 0],
    ]);
    const x = keys(p, [
      [0.24, 0],
      [0.4, -8],
      [0.62, 8],
      [0.78, 0],
    ]);
    const bank = keys(p, [
      [0.22, 0],
      [0.32, -10],
      [0.44, 0],
      [0.54, 10],
      [0.68, 10],
      [0.78, 0],
    ]);
    const crouch = bump(p, 0.02, 0.12);
    const land = bump(p, 0.9, 0.99);
    const power = keys(p, [
      [0.04, 0],
      [0.14, 1],
      [0.26, 0.75],
      [0.82, 0.8],
      [0.92, 0],
    ]);
    return {
      look: { x: bank / 12, y: 0.1 },
      body: {
        x,
        y,
        rotate: bank,
        sx: 1 + 0.05 * crouch + 0.06 * land,
        sy: 1 - 0.08 * crouch - 0.08 * land,
      },
      parts: engine(p, power, 3.6),
    };
  },
};

const test: BotAct = {
  id: "engine-test",
  seconds: 2.8,
  frame(p) {
    // Tests its engine on the pad: a crouch, a short burn that shakes it and lifts it onto its
    // toes, a little smoke, and it settles, pleased.
    const crouch = bump(p, 0.04, 0.18);
    const burn = keys(p, [
      [0.12, 0],
      [0.22, 0.75],
      [0.5, 0.75],
      [0.64, 0],
    ]);
    const shake = 0.6 * Math.sin(p * 2.8 * 2 * Math.PI * 13) * bump(p, 0.18, 0.6);
    const lift = bump(p, 0.2, 0.66);
    const body = {
      x: shake,
      y: -2.5 * lift,
      sx: 1 + 0.05 * crouch - 0.02 * lift,
      sy: 1 - 0.07 * crouch + 0.03 * lift,
    };
    return {
      look: { x: 0, y: 0.6 * bump(p, 0.1, 0.6) },
      happy: p > 0.66 && p < 0.92,
      body,
      parts: { ...engine(p, burn, 2.8), puff: nozzlePuff(p, 0.5, 0.92, -1) },
    };
  },
};

const greet: BotAct = {
  id: "hello-hop",
  seconds: 1.8,
  frame(p) {
    // A quick puff of the engine lifts it toward the owner, rocking hello.
    const lift = hop(p, 0.02, 0.8, 6);
    const power = 0.8 * bump(p, 0.08, 0.5);
    return {
      happy: p > 0.15 && p < 0.88,
      look: { x: 0, y: 0 },
      body: { y: lift.y, sx: lift.sx, sy: lift.sy, rotate: 6 * wobble(p, 0.2, 0.86, 1.5) },
      parts: engine(p, power, 1.8),
    };
  },
};

const working: BotAct = {
  id: "cruise",
  seconds: 1.6,
  still: 0.25,
  frame(p) {
    // Working: up off the pad on a full, flickering burn, riding the thrust in a steady beat and
    // rocking with it.
    const beat = Math.sin(2 * Math.PI * 2 * p);
    return {
      look: { x: 0, y: -0.4 },
      body: {
        y: -6 + 1.6 * beat,
        sx: 1 - 0.02 * beat,
        sy: 1 + 0.03 * beat,
        rotate: 2.5 * Math.sin(2 * Math.PI * p),
      },
      parts: engine(p, 0.85 + 0.15 * beat, 1.6, true),
    };
  },
};

const waiting: BotAct = {
  id: "fin-up",
  seconds: 2.4,
  still: 0.375,
  frame(p) {
    // Needs the owner: engine off, it raises a fin like a hand and waves it at him, leaning his way.
    const wave = Math.sin(2 * Math.PI * 2 * p);
    return {
      look: { x: 0, y: 0 },
      body: { rotate: -4 },
      parts: { fin: { rotate: -62 + 14 * wave } },
    };
  },
};

const done: BotAct = {
  id: "launch",
  seconds: 2.5,
  frame(p) {
    // Blasts off in a cloud of smoke, wiggles for joy at the top, and lands back on the pad.
    const crouch = bump(p, 0, 0.12);
    const y = keys(p, [
      [0.1, 0],
      [0.36, -12],
      [0.42, -12.6],
      [0.66, -11.6],
      [0.88, 0],
    ]);
    const climb = bump(p, 0.1, 0.38);
    const land = bump(p, 0.87, 0.98);
    const body = {
      y,
      rotate: 7 * wobble(p, 0.38, 0.68, 2),
      sx: 1 + 0.06 * crouch - 0.04 * climb + 0.07 * land,
      sy: 1 - 0.1 * crouch + 0.08 * climb - 0.09 * land,
    };
    const power = keys(p, [
      [0.02, 0],
      [0.1, 1],
      [0.36, 1],
      [0.44, 0.55],
      [0.8, 0.65],
      [0.9, 0],
    ]);
    return {
      happy: p > 0.3 && p < 0.92,
      body,
      parts: { ...engine(p, power, 2.5), ...smoke(p, 0.06, 0.7, body) },
    };
  },
};

export const rig: BotRig = {
  body: BODY,
  parts,
  idle: [liftoff, sputter, test, fly],
  greet,
  working,
  waiting,
  done,
};
