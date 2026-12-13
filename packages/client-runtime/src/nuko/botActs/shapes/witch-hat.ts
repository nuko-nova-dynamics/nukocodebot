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
 * The witch hat: a pointed hat with a dark band and a gold buckle. It floats up on its own magic,
 * casts sparkles from its bent tip, waves its broom at the owner when it needs him, and works its
 * magic with a ring of stars circling it. It never turns far, so its face stays on the owner; as it turns a little, the band
 * narrows with the body and the buckle slides round with the front.
 */

/** A four-pointed sparkle centered on (cx, cy). */
const sparkle = (cx: number, cy: number, r: number) => {
  const k = r * 0.2;
  return `M${cx} ${cy - r}Q${cx + k} ${cy - k} ${cx + r} ${cy}Q${cx + k} ${cy + k} ${cx} ${cy + r}Q${cx - k} ${cy + k} ${cx - r} ${cy}Q${cx - k} ${cy - k} ${cx} ${cy - r}Z`;
};

const GOLD = "#fbbf24";
const SPARKLE = "#f59e0b";
const SPARKS: ReadonlyArray<{ id: string; at: readonly [number, number]; r: number }> = [
  { id: "sparkTip", at: [91, 5], r: 9 },
  { id: "sparkLeft", at: [10, 42], r: 8.5 },
  { id: "sparkRight", at: [91, 48], r: 7.5 },
];

// The broom it waves at the owner while it waits, drawn upright and leaned out past the brim's left end.
const BROOM_HANDLE = "M13.8 30H18.2V84H13.8Z";
const BROOM_BRISTLES = "M16 33C10 33 6 23 7 9L11 15L13 7L16 14L19 7L21 15L25 9C26 23 22 33 16 33Z";
const BROOM_LEAN = -14;

// A tilted ring round the hat's middle: the stars pass in front over the band and behind higher up.
const RING = { x: 50, y: 62, rx: 42, ry: 8 };
const ORBIT = [0, 1, 2];

const parts: ReadonlyArray<RigPart> = [
  {
    id: "broom",
    layer: "back",
    d: BROOM_HANDLE,
    fill: "#92400e",
    origin: [16, 82],
    rest: { opacity: 0, rotate: BROOM_LEAN },
  },
  {
    id: "bristles",
    layer: "back",
    d: BROOM_BRISTLES,
    fill: "#facc15",
    stroke: "#a16207",
    strokeWidth: 1.2,
    origin: [16, 82],
    rest: { opacity: 0, rotate: BROOM_LEAN },
  },
  {
    id: "band",
    layer: "front",
    d: "M25.1 63.5Q50 66.5 74.9 63.5L76.5 71Q50 74.5 23.5 71Z",
    fill: "shade",
    origin: [50, 68],
  },
  {
    id: "buckle",
    layer: "front",
    d: "M44.5 63.5H55.5V73H44.5ZM47.6 66.3V70.2H52.4V66.3Z",
    fill: GOLD,
    origin: [50, 68],
  },
  ...SPARKS.map((spark): RigPart => ({
    id: spark.id,
    layer: "front",
    d: sparkle(spark.at[0], spark.at[1], spark.r),
    fill: SPARKLE,
    origin: spark.at,
    rest: { opacity: 0 },
  })),
  // The working stars, drawn at the middle of their ring and moved round it.
  ...ORBIT.map((_, index): RigPart => ({
    id: `orbit${index}`,
    layer: "front",
    d: sparkle(RING.x, RING.y, 7),
    fill: SPARKLE,
    origin: [RING.x, RING.y],
    rest: { opacity: 0 },
  })),
];

/** Band and buckle as the hat turns a little by `yaw`: both narrow, and the buckle slides with the front. */
const turned = (yaw: number): Record<string, ActPart> => {
  if (yaw === 0) return {};
  const sx = Math.cos(yaw);
  return { band: { sx }, buckle: { sx, x: 22 * Math.sin(yaw) } };
};

/** A sparkle popping in over [a, b] with a twist, drifting by (dx, dy) as it fades. */
const twinkle = (p: number, a: number, b: number, dx = 0, dy = 0): ActPart => {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return {};
  const k = Math.sin(Math.PI * t);
  return {
    opacity: Math.min(1, 1.8 * k),
    scale: 0.3 + 0.8 * k,
    rotate: 60 * t,
    x: dx * t,
    y: dy * t,
  };
};

const levitate: BotAct = {
  id: "levitate",
  seconds: 3.8,
  frame(p) {
    // Crouches, floats up on its own magic and hovers with sparkles about it, then drifts down and lands soft.
    const up = keys(p, [
      [0.1, 0],
      [0.3, 1],
      [0.7, 1],
      [0.9, 0],
    ]);
    const crouch = bump(p, 0.02, 0.14) - 0.8 * bump(p, 0.88, 0.98);
    const hover = Math.sin(2 * Math.PI * 1.5 * span(p, 0.3, 0.7)) * bump(p, 0.26, 0.74);
    return {
      happy: p > 0.34 && p < 0.7,
      body: {
        y: -8 * up + 1.2 * hover,
        rotate: 2 * hover,
        sx: 1 + 0.06 * crouch,
        sy: 1 - 0.08 * crouch,
      },
      parts: {
        sparkLeft: twinkle(p, 0.3, 0.6, 0, 4),
        sparkRight: twinkle(p, 0.42, 0.72, 0, 4),
      },
    };
  },
};

const spell: BotAct = {
  id: "spell",
  seconds: 3,
  frame(p) {
    // Leans back to wind up, whips forward, and sparkles fly off its bent tip.
    const rotate = keys(p, [
      [0.04, 0],
      [0.26, -7],
      [0.36, 6],
      [0.48, -1],
      [0.6, 0],
    ]);
    return {
      happy: p > 0.36 && p < 0.84,
      look: { x: 0.7, y: -0.6 * bump(p, 0.2, 0.9) },
      body: { rotate, sy: 1 - 0.04 * bump(p, 0.06, 0.28), y: -2 * bump(p, 0.3, 0.6) },
      parts: {
        sparkTip: twinkle(p, 0.34, 0.74, 6, -6),
        sparkRight: twinkle(p, 0.42, 0.84, 6, -4),
        sparkLeft: twinkle(p, 0.5, 0.9, -4, -6),
      },
    };
  },
};

const teeter: BotAct = {
  id: "teeter",
  seconds: 3,
  frame(p) {
    // Tips over to one side, catches itself, wobbles the other way, and settles upright, relieved.
    const rotate = keys(p, [
      [0.04, 0],
      [0.24, 11],
      [0.3, 9],
      [0.46, -7],
      [0.6, 3],
      [0.72, -1],
      [0.82, 0],
    ]);
    return {
      ...(p > 0.66 && p < 0.9 ? { eyes: "closed" as const } : {}),
      look: { x: rotate / 12, y: 0.3 },
      yaw: 0.02 * rotate,
      body: { rotate, x: 0.3 * rotate },
      parts: turned(0.02 * rotate),
    };
  },
};

const greet: BotAct = {
  id: "tip-hat",
  seconds: 1.8,
  frame(p) {
    // Tips itself: lifts and tilts like a hat raised in greeting, with a sparkle, and settles back.
    const tip = keys(p, [
      [0.04, 0],
      [0.26, 1],
      [0.6, 1],
      [0.86, 0],
    ]);
    return {
      happy: p > 0.16 && p < 0.86,
      body: { y: -7 * tip, rotate: -10 * tip },
      parts: { sparkTip: twinkle(p, 0.24, 0.74, 3, -3) },
    };
  },
};

/** Where star `index` of the working ring is at progress `p`: round in front, faint behind. */
const orbit = (p: number, index: number): ActPart => {
  const a = 2 * Math.PI * (p + index / ORBIT.length);
  const front = Math.sin(a);
  return {
    x: RING.rx * Math.cos(a),
    y: RING.ry * front,
    scale: 0.8 + 0.25 * front,
    rotate: 30 * Math.sin(2 * Math.PI * p),
    opacity: 0.6 + 0.4 * front,
  };
};

const working: BotAct = {
  id: "star-ring",
  still: 0.1,
  seconds: 2.4,
  frame(p) {
    // Working its magic: three stars circle round it in a ring while it sways with them.
    const a = 2 * Math.PI * p;
    return {
      look: { x: 0.6 * Math.cos(a), y: 0.2 },
      body: { rotate: 2.5 * Math.sin(a), y: -1 + Math.cos(2 * a) },
      parts: Object.fromEntries(ORBIT.map((index) => [`orbit${index}`, orbit(p, index)])),
    };
  },
};

const waiting: BotAct = {
  id: "wave-broom",
  still: 0.125,
  seconds: 2.8,
  frame(p) {
    // Needs the owner: tips its brim toward him and waves its broom up beside it, "over here".
    const wave = Math.sin(2 * Math.PI * 2 * p);
    const broom = { opacity: 1, rotate: 8 * wave };
    return {
      look: { x: 0, y: 0 },
      body: { rotate: -6 - 2 * wave, x: -1.5 },
      parts: { ...turned(-0.12), broom, bristles: broom },
    };
  },
};

const done: BotAct = {
  id: "magic-hop",
  seconds: 2.5,
  frame(p) {
    // Leaps with a swish from side to side, sparkles bursting all around it, and lands with a bow.
    const yaw = 0.6 * wobble(p, 0.12, 0.72, 1.5);
    const leap = hop(p, 0.04, 0.8, 12);
    return {
      happy: true,
      yaw,
      body: {
        y: leap.y,
        sx: leap.sx,
        sy: leap.sy,
        rotate: 6 * wobble(p, 0.12, 0.72, 1.5) + 4 * bump(p, 0.78, 0.98),
      },
      parts: {
        ...turned(yaw),
        sparkTip: twinkle(p, 0.2, 0.7, 5, -5),
        sparkLeft: twinkle(p, 0.3, 0.8, -4, -4),
        sparkRight: twinkle(p, 0.38, 0.88, 4, -4),
      },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [levitate, spell, teeter],
  greet,
  working,
  waiting,
  done,
};
