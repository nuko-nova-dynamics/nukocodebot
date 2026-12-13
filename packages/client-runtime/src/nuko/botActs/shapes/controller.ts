import { hop, keys } from "../motion.ts";
import { type ActPart, type BotAct, type BotRig, type RigPart, bump, wobble } from "../types.ts";

/**
 * The game controller: a D-pad on its left grip and two buttons on its right, a shade darker, so
 * it can be played. It mashes combos, rumbles, and tilts into turns like a player steering a race.
 */

const circle = (x: number, y: number, r: number) =>
  `M${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}Z`;

/** A plus sign centred on (x, y): arms `reach` out from the centre, `width` thick, round corners. */
const cross = (x: number, y: number, reach: number, width: number) => {
  const h = width / 2;
  const r = 1.2;
  return (
    `M${x - h} ${y - reach + r}A${r} ${r} 0 0 1 ${x - h + r} ${y - reach}H${x + h - r}A${r} ${r} 0 0 1 ${x + h} ${y - reach + r}` +
    `V${y - h}H${x + reach - r}A${r} ${r} 0 0 1 ${x + reach} ${y - h + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + reach - r} ${y + h}` +
    `H${x + h}V${y + reach - r}A${r} ${r} 0 0 1 ${x + h - r} ${y + reach}H${x - h + r}A${r} ${r} 0 0 1 ${x - h} ${y + reach - r}` +
    `V${y + h}H${x - reach + r}A${r} ${r} 0 0 1 ${x - reach} ${y + h - r}V${y - h + r}A${r} ${r} 0 0 1 ${x - reach + r} ${y - h}H${x - h}Z`
  );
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

const LIT = "#ffeb5c";
const PAD: readonly [number, number] = [24, 45];
const A: readonly [number, number] = [74, 49];
const B: readonly [number, number] = [82, 40];
const parts: ReadonlyArray<RigPart> = [
  { id: "pad", layer: "front", d: cross(PAD[0], PAD[1], 8.5, 6.5), fill: "shade", origin: PAD },
  { id: "a", layer: "front", d: circle(A[0], A[1], 4.6), fill: "shade", origin: A },
  { id: "b", layer: "front", d: circle(B[0], B[1], 4.6), fill: "shade", origin: B },
  // Lit over the pad and buttons while it plays.
  ...[
    { id: "padLit", d: cross(PAD[0], PAD[1], 10.5, 8.5), origin: PAD },
    { id: "aLit", d: circle(A[0], A[1], 6.8), origin: A },
    { id: "bLit", d: circle(B[0], B[1], 6.8), origin: B },
  ].map((part): RigPart => ({ ...part, layer: "front", fill: LIT, rest: { opacity: 0 } })),
  // Its cable, held up out of its top with the plug at the end while it waits for player two.
  {
    id: "cable",
    layer: "back",
    d: capsule(50, 28, 45, 14, 5.5) + capsule(45, 14, 51, 3, 5.5) + capsule(51, 3, 52.5, -5, 10),
    fill: "#4a5563",
    stroke: "#d3d9e0",
    strokeWidth: 1.3,
    origin: [50, 28],
    rest: { opacity: 0 },
  },
];

/** A button pushed in by `amount` (0 up, 1 fully down). */
const press = (amount: number): ActPart =>
  amount > 0.001 ? { scale: 1 - 0.35 * amount, y: 1 * amount } : {};

/** The D-pad rocked toward `dir` (-1 left, 1 right) by `amount`. */
const rock = (dir: number, amount: number): ActPart =>
  amount > 0.001
    ? { x: 1.6 * dir * amount, scale: 1 - 0.1 * amount, rotate: 8 * dir * amount }
    : {};

const combo: BotAct = {
  id: "combo",
  seconds: 3,
  frame(p) {
    // Mashes a combo, left, right, B, A, A, B, leaning into it, and grins at the finish.
    const left = bump(p, 0.08, 0.16);
    const right = bump(p, 0.17, 0.25);
    const b = bump(p, 0.28, 0.35) + bump(p, 0.5, 0.57);
    const a = bump(p, 0.36, 0.42) + bump(p, 0.43, 0.49);
    const hit = left + right + a + b;
    const jump = hop(p, 0.6, 0.9, 5);
    return {
      look: { x: -0.4 * (left + right) + 0.5 * (a + b), y: 0.5 * bump(p, 0.04, 0.6) },
      happy: p > 0.62 && p < 0.94,
      body: {
        y: 0.7 * hit + jump.y,
        sx: jump.sx,
        sy: jump.sy,
        rotate: -4 * left + 4 * right + 2 * wobble(p, 0.28, 0.58, 2),
      },
      parts: { pad: rock(right - left, left + right), a: press(a), b: press(b) },
    };
  },
};

const rumble: BotAct = {
  id: "rumble",
  seconds: 2.6,
  frame(p) {
    // Rumbles twice in its hands, glances about, then giggles it off.
    const burst = bump(p, 0.08, 0.3) + 0.7 * bump(p, 0.38, 0.56);
    const t = p * 2.6;
    const buzz = Math.sin(t * 2 * Math.PI * 14);
    return {
      look: { x: 0.7 * wobble(p, 0.1, 0.6, 1), y: -0.2 },
      happy: p > 0.62 && p < 0.92,
      body: {
        x: 0.9 * burst * buzz,
        rotate: 1.4 * burst * Math.sin(t * 2 * Math.PI * 11) + 2 * wobble(p, 0.62, 0.92, 2),
        y: -0.8 * bump(p, 0.62, 0.92),
      },
    };
  },
};

const steer: BotAct = {
  id: "steer",
  seconds: 3.4,
  frame(p) {
    // Steers a race: leans hard into a left turn, swings into a right, and straightens out.
    const turn = keys(p, [
      [0.06, 0],
      [0.2, -1],
      [0.4, -1],
      [0.58, 1],
      [0.78, 1],
      [0.92, 0],
    ]);
    return {
      look: { x: 0.9 * turn, y: 0.1 },
      body: { rotate: 9 * turn, x: 2 * turn, y: -1 * Math.abs(turn) },
      parts: { pad: rock(turn, Math.abs(turn)), a: press(bump(p, 0.44, 0.52)) },
    };
  },
};

const greet: BotAct = {
  id: "press-hello",
  seconds: 1.6,
  frame(p) {
    // Taps A twice, hello, with a hop toward the owner.
    const jump = hop(p, 0, 0.46, 5);
    return {
      happy: p > 0.12 && p < 0.88,
      look: { x: 0, y: 0 },
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: 5 * wobble(p, 0.4, 0.95, 1) },
      parts: { a: press(bump(p, 0.48, 0.62) + bump(p, 0.66, 0.8)) },
    };
  },
};

/** A control pressed by `amount` and lit with it. */
const lit = (part: ActPart, amount: number): ActPart => ({
  ...part,
  opacity: Math.min(1, 1.6 * amount),
});

const working: BotAct = {
  id: "playing",
  seconds: 2,
  still: 0.12,
  frame(p) {
    // Playing: pad, A, B, A in an even beat, each lighting up as it is pressed, the whole pad
    // dipping and leaning into each press.
    const pad = bump(p, 0.02, 0.22);
    const a = bump(p, 0.27, 0.45) + bump(p, 0.77, 0.95);
    const b = bump(p, 0.52, 0.7);
    const padPress = rock(-1, pad);
    const aPress = press(a);
    const bPress = press(b);
    return {
      look: { x: -0.5 * pad + 0.5 * (a + b), y: 0.5 },
      body: {
        rotate: -7 * pad + 6 * (a + b),
        y: 2.4 * (pad + a + b),
        sx: 1 + 0.05 * (pad + a + b),
        sy: 1 - 0.07 * (pad + a + b),
      },
      parts: {
        pad: padPress,
        a: aPress,
        b: bPress,
        padLit: lit(padPress, pad),
        aLit: lit(aPress, a),
        bLit: lit(bPress, b),
      },
    };
  },
};

const waiting: BotAct = {
  id: "cable-up",
  seconds: 2.4,
  still: 0.125,
  frame(p) {
    // Player two, over here: it holds its cable up out of its top, plug and all, waving it at
    // The owner, its right grip lifted like a hand and its A button offered.
    const wave = Math.sin(2 * Math.PI * 2 * p);
    return {
      look: { x: 0, y: 0 },
      body: { rotate: -8 - 3 * wave },
      parts: { a: { scale: 1.18 }, cable: { opacity: 1, rotate: 14 + 12 * wave } },
    };
  },
};

const done: BotAct = {
  id: "victory",
  seconds: 2.4,
  frame(p) {
    // Wins: two jumps with every button down in the air, and a happy rumble on landing.
    const first = hop(p, 0.02, 0.42, 9);
    const second = hop(p, 0.46, 0.8, 7);
    const air = bump(p, 0.08, 0.36) + bump(p, 0.52, 0.74);
    const buzz = 0.6 * bump(p, 0.8, 0.98) * Math.sin(p * 2.4 * 2 * Math.PI * 14);
    return {
      happy: p > 0.04 && p < 0.94,
      body: {
        x: buzz,
        y: first.y + second.y,
        sx: first.sx * second.sx,
        sy: first.sy * second.sy,
        rotate: 8 * wobble(p, 0.08, 0.36, 0.5) - 6 * wobble(p, 0.52, 0.74, 0.5),
      },
      parts: { a: press(air), b: press(air), pad: rock(0, air) },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [combo, rumble, steer],
  greet,
  working,
  waiting,
  done,
};
