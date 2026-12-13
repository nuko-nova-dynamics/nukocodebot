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
 * The palette: an artist's board with dabs of paint on it. The dabs are always there, in the paint's
 * own colors; they hop, slide when the board tilts, swirl round the board while it mixes, and one is
 * held up to the owner when it needs him.
 */

const circle = (cx: number, cy: number, r: number) =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;

// Dabs around the board's edge, left to right, clear of the thumb hole and the eyes.
const DABS: ReadonlyArray<{
  id: string;
  at: readonly [number, number];
  r: number;
  color: `#${string}`;
}> = [
  { id: "red", at: [35.5, 29.5], r: 6.6, color: "#ef4444" },
  { id: "yellow", at: [56, 26], r: 6.4, color: "#facc15" },
  { id: "blue", at: [76.5, 32], r: 6.6, color: "#3b82f6" },
  { id: "white", at: [76, 63], r: 6.4, color: "#f8fafc" },
  { id: "green", at: [57, 71], r: 6.2, color: "#22c55e" },
];

const parts: ReadonlyArray<RigPart> = DABS.map((dab) => ({
  id: dab.id,
  layer: "front",
  d: circle(dab.at[0], dab.at[1], dab.r),
  fill: dab.color,
  origin: [dab.at[0], dab.at[1] + dab.r],
}));

/** One move applied to every dab, given its index. */
const eachDab = (move: (index: number) => ActPart) =>
  Object.fromEntries(DABS.map((dab, index) => [dab.id, move(index)]));

/** A dab's little hop across [a, b]: it squats, stretches as it rises, and squashes flat as it lands. */
const dabHop = (p: number, a: number, b: number, height: number): ActPart => {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return {};
  const squat = bump(t, 0, 0.2) + bump(t, 0.8, 1);
  const stretch = bump(t, 0.15, 0.5) + bump(t, 0.5, 0.85);
  return {
    y: -height * bump(t, 0.2, 0.8),
    sx: 1 + 0.18 * squat - 0.08 * stretch,
    sy: 1 - 0.2 * squat + 0.1 * stretch,
  };
};

const hopAlong: BotAct = {
  id: "dab-wave",
  seconds: 2.8,
  frame(p) {
    // The dabs hop one after another around the board, like keys played left to right; the eyes follow.
    const start = (index: number) => 0.08 + index * 0.11;
    return {
      happy: p > 0.7 && p < 0.92,
      look: { x: -0.8 + 1.6 * span(p, 0.08, 0.6), y: -0.2 },
      body: { y: 1.2 * bump(p, 0.62, 0.8), sy: 1 - 0.03 * bump(p, 0.62, 0.8) },
      parts: eachDab((index) => dabHop(p, start(index), start(index) + 0.24, 7)),
    };
  },
};

const tilt: BotAct = {
  id: "tilt",
  seconds: 3.4,
  frame(p) {
    // Tips one way, and the dabs slide downhill after it; tips back, they slide back; levels out.
    const rotate = keys(p, [
      [0.04, 0],
      [0.22, -9],
      [0.4, -9],
      [0.6, 7],
      [0.76, 7],
      [0.92, 0],
    ]);
    // The paint lags the board a little, so it slides after the turn starts.
    const lagged = keys(p, [
      [0.1, 0],
      [0.3, -9],
      [0.46, -9],
      [0.68, 7],
      [0.82, 7],
      [0.97, 0],
    ]);
    return {
      look: { x: rotate / 10, y: 0.3 },
      body: { rotate },
      parts: eachDab(() => ({ x: 0.45 * lagged, y: 0.06 * Math.abs(lagged) })),
    };
  },
};

const shiver: BotAct = {
  id: "shiver",
  seconds: 2.4,
  frame(p) {
    // A shiver runs through the board with its eyes shut, and the dabs jiggle loose, each a beat
    // after the last.
    return {
      ...(p > 0.14 && p < 0.6 ? { eyes: "closed" as const } : {}),
      body: { rotate: 3 * wobble(p, 0.1, 0.62, 5), sx: 1 + 0.02 * bump(p, 0.1, 0.62) },
      parts: eachDab((index) => {
        const k = wobble(p, 0.16 + index * 0.05, 0.62 + index * 0.05, 3);
        return { x: 1.6 * k, sx: 1 + 0.12 * k, sy: 1 - 0.12 * k };
      }),
    };
  },
};

const greet: BotAct = {
  id: "pop",
  seconds: 1.8,
  frame(p) {
    // The board lifts, and every dab pops up in a quick ripple.
    return {
      happy: p > 0.1 && p < 0.88,
      body: { y: -3 * bump(p, 0.02, 0.5), rotate: 3 * wobble(p, 0.3, 0.9, 1) },
      parts: eachDab((index) => {
        const k = bump(p, 0.1 + index * 0.06, 0.45 + index * 0.06);
        return { scale: 1 + 0.42 * k, y: -3 * k };
      }),
    };
  },
};

// The working swirl: an oval round the eyes that misses the thumb hole and stays on the board.
const SWIRL = { x: 60, y: 48, rx: 23, ry: 22 };

const working: BotAct = {
  id: "mixing",
  still: 0.125,
  seconds: 3,
  frame(p) {
    // Mixing: every dab circles round the board in a slow swirl about its eyes, smeared along its
    // way, the board swaying against the turn.
    const turn = 2 * Math.PI * p;
    return {
      look: { x: 0.5 * Math.cos(turn + Math.PI / 2), y: 0.4 * Math.sin(turn + Math.PI / 2) },
      body: { rotate: 3 * Math.sin(turn) },
      parts: eachDab((index) => {
        const { at, r } = DABS[index]!;
        const a = Math.atan2(at[1] - SWIRL.y, at[0] - SWIRL.x) + turn;
        // Each dab smears along its path: stretched along the way it moves, thinner across it. A
        // dab turns and stretches about its bottom, so its middle is put back where it should be.
        const along = Math.atan2(SWIRL.ry * Math.cos(a), -SWIRL.rx * Math.sin(a));
        const tilt = (along * 180) / Math.PI;
        const [tx, ty] = [SWIRL.x + SWIRL.rx * Math.cos(a), SWIRL.y + SWIRL.ry * Math.sin(a)];
        const [sx, sy] = [1.5, 0.8];
        return {
          x: tx - sy * r * Math.sin(along) - at[0],
          y: ty + sy * r * Math.cos(along) - (at[1] + r),
          rotate: tilt,
          sx,
          sy,
        };
      }),
    };
  },
};

const waiting: BotAct = {
  id: "offer",
  still: 0.375,
  seconds: 2.8,
  frame(p) {
    // Needs the owner: tips the board toward him and holds its yellow dab up off it, bobbing it, as if
    // offering him the paint.
    const bob = Math.sin(2 * Math.PI * 2 * p);
    return {
      look: { x: 0, y: -0.3 },
      body: { rotate: 4, y: -0.5 * bob },
      parts: { yellow: { y: -13 + 2.5 * bob, scale: 1.3 } },
    };
  },
};

const done: BotAct = {
  id: "splash",
  seconds: 2.4,
  frame(p) {
    // The board hops, every dab leaps high in a ripple and lands with a splat.
    const leap = hop(p, 0.04, 0.5, 9);
    return {
      happy: true,
      body: { y: leap.y, sx: leap.sx, sy: leap.sy, rotate: 3 * wobble(p, 0.5, 0.9, 1) },
      parts: eachDab((index) => dabHop(p, 0.1 + index * 0.06, 0.62 + index * 0.06, 11)),
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [hopAlong, tilt, shiver],
  greet,
  working,
  waiting,
  done,
};
