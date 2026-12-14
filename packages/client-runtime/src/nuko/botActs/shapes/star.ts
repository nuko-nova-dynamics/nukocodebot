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
 * The star: it stretches, winks and shoots across the sky. Gold glints greet and celebrate, a trail
 * streams behind it when it shoots, and rays between its points beam only while it works. Its right
 * point is a part of its own, so it can lift it like an arm, a white mitt on the tip, to wave.
 */

// The gallery star (packages/client-runtime/src/state/botAvatar.ts) with its right point cut off
// along the chord between the point's two shoulders.
const BODY =
  "M53.7 17.95L62 31.2Q64.1 34.6 68 35.6L75.4 58.3Q72.8 61.4 73.1 65.4L74.2 81Q74.7 88 68.2 85.4L53.7 79.5Q50 78 46.3 79.5L31.8 85.4Q25.3 88 25.8 81L26.9 65.4Q27.2 61.4 24.6 58.3L14.6 46.4Q10.1 41 16.9 39.3L32 35.6Q35.9 34.6 38 31.2L46.3 17.95Q50 12 53.7 17.95Z";
// The right point, reaching a little past the chord into the body so no seam shows, with a round
// root at its pivot that fills the shoulder as the point lifts.
const POINT =
  "M66.5 37L68 35.6L83.1 39.3Q89.9 41 85.4 46.4L75.4 58.3L73 57.5Z" +
  "M62.1 47A9.6 9.6 0 1 1 81.3 47A9.6 9.6 0 1 1 62.1 47Z";

const GOLD = "#ffb21e";

// A four-point glint around (x, y): long thin rays, with a chunky middle so it reads small.
const glint = (x: number, y: number, r: number) => {
  const w = r * 0.28;
  return `M${x} ${y - r}C${x + w * 0.6} ${y - w} ${x + w} ${y - w * 0.6} ${x + r} ${y}C${x + w} ${y + w * 0.6} ${x + w * 0.6} ${y + w} ${x} ${y + r}C${x - w * 0.6} ${y + w} ${x - w} ${y + w * 0.6} ${x - r} ${y}C${x - w} ${y - w * 0.6} ${x - w * 0.6} ${y - w} ${x} ${y - r}Z`;
};
// Five rays of light, one in each notch between the points, each a rounded bar about 6 wide.
const RAYS = [-54, 18, 90, 162, 234]
  .map((degrees) => {
    const a = (degrees * Math.PI) / 180;
    const [ux, uy, nx, ny] = [Math.cos(a), Math.sin(a), -Math.sin(a) * 3, Math.cos(a) * 3];
    const at = (r: number, side: number) =>
      `${(50 + ux * r + nx * side).toFixed(2)} ${(54 + uy * r + ny * side).toFixed(2)}`;
    return `M${at(31, 1)}L${at(43, 1)}A3 3 0 0 1 ${at(43, -1)}L${at(31, -1)}A3 3 0 0 1 ${at(31, 1)}Z`;
  })
  .join("");

const parts: ReadonlyArray<RigPart> = [
  { id: "point", layer: "back", d: POINT, fill: "body", origin: [71.7, 47] },
  // A white cartoon mitt on the point's tip, shown only when the point waves at the owner.
  {
    id: "mitt",
    layer: "front",
    d: "M85 47C82 45 81 40 83 37C81 35 81 31 84 31C86 31 86.5 33 87 34C88 30 94 29 97 32C100 36 99 44 95 47Z",
    fill: "light",
    stroke: "shade",
    strokeWidth: 1.4,
    origin: [71.7, 47],
    rest: { opacity: 0 },
  },
  {
    id: "rays",
    layer: "back",
    d: RAYS,
    fill: GOLD,
    origin: [50, 54],
    rest: { opacity: 0 },
  },
  {
    id: "trail",
    layer: "back",
    d: "M52 42C38 42 20 46 6 50C4 50.6 4 52.4 6 53C20 57 38 62 52 62Z",
    fill: GOLD,
    origin: [52, 52],
    rest: { opacity: 0 },
  },
  {
    id: "glintA",
    layer: "front",
    d: glint(84, 18, 13),
    fill: GOLD,
    origin: [84, 18],
    rest: { opacity: 0 },
  },
  {
    id: "glintB",
    layer: "front",
    d: glint(14, 24, 11),
    fill: GOLD,
    origin: [14, 24],
    rest: { opacity: 0 },
  },
  {
    id: "glintC",
    layer: "front",
    d: glint(90, 76, 11),
    fill: GOLD,
    origin: [90, 76],
    rest: { opacity: 0 },
  },
];

/** A glint that grows in, turns a little and shrinks away across [a, b]. */
function twinkle(p: number, a: number, b: number): ActPart {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return { opacity: 0 };
  const k = Math.sin(Math.PI * t);
  return { opacity: Math.min(1, k * 2), scale: 0.2 + 0.8 * k, rotate: 45 * t };
}

/** A glint flung out from the star's middle across [a, b], toward its own spot and a little past. */
function burst(p: number, a: number, b: number, from: readonly [number, number]): ActPart {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return { opacity: 0 };
  const travel = 1 - (1 - t) ** 3;
  return {
    x: (50 - from[0]) * (1 - travel),
    y: (54 - from[1]) * (1 - travel),
    scale: 0.3 + 0.9 * Math.sin(Math.PI * Math.min(1, t * 1.4)),
    rotate: 90 * t,
    opacity: Math.min(1, t * 6) * Math.min(1, (1 - t) * 3),
  };
}

const stretch: BotAct = {
  id: "stretch",
  seconds: 2.6,
  frame(p) {
    // A big yawn: it stretches up tall with its eyes shut, then shakes itself back to shape.
    const reach = keys(p, [
      [0.04, 0],
      [0.14, -0.4],
      [0.36, 1],
      [0.6, 1],
      [0.74, 0],
    ]);
    return {
      ...(p > 0.24 && p < 0.66 ? { eyes: "closed" as const } : {}),
      body: { sx: 1 - 0.06 * reach, sy: 1 + 0.1 * reach, rotate: 3 * wobble(p, 0.72, 0.96, 2) },
    };
  },
};

const shoot: BotAct = {
  id: "shoot",
  big: true,
  seconds: 3.2,
  frame(p) {
    // Draws back, shoots off to the right with a streaming tail, brakes, and glides home.
    const x = keys(p, [
      [0.06, 0],
      [0.2, -3],
      [0.4, 12],
      [0.46, 11],
      [0.9, 0],
    ]);
    const lean = keys(p, [
      [0.06, 0],
      [0.2, -6],
      [0.34, 12],
      [0.46, -3],
      [0.56, 0],
      [0.66, -4],
      [0.84, -4],
      [0.92, 0],
    ]);
    const streak = keys(p, [
      [0.2, 0],
      [0.3, 1],
      [0.42, 0.8],
      [0.56, 0],
    ]);
    const crouch = bump(p, 0.06, 0.24);
    return {
      look: { x: p < 0.5 ? 1 : -0.6, y: 0 },
      body: {
        x,
        y: -3 * bump(p, 0.2, 0.46),
        rotate: lean,
        sx: 1 - 0.06 * crouch + 0.08 * streak,
        sy: 1 + 0.06 * crouch - 0.06 * streak,
      },
      parts: {
        trail:
          streak <= 0.01
            ? { opacity: 0 }
            : { opacity: 0.85 * streak, sx: streak, sy: 0.7 + 0.3 * streak },
      },
    };
  },
};

const wink: BotAct = {
  id: "wink",
  seconds: 2.2,
  frame(p) {
    // Tilts its head and gives a cheeky wink.
    const tilt = keys(p, [
      [0.04, 0],
      [0.2, 1],
      [0.74, 1],
      [0.92, 0],
    ]);
    return {
      ...(p > 0.3 && p < 0.62 ? { eyes: "wink" as const } : {}),
      body: {
        rotate: 8 * tilt,
        sx: 1 + 0.03 * bump(p, 0.28, 0.5),
        sy: 1 + 0.03 * bump(p, 0.28, 0.5),
      },
    };
  },
};

const greet: BotAct = {
  id: "sparkle-hello",
  seconds: 1.8,
  frame(p) {
    // A small hop and a bow, with a glint at its top point.
    const jump = hop(p, 0, 0.5, 6);
    return {
      happy: p > 0.15 && p < 0.88,
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: -8 * bump(p, 0.45, 0.92) },
      parts: { glintA: twinkle(p, 0.2, 0.7) },
    };
  },
};

const working: BotAct = {
  id: "beam",
  seconds: 1.6,
  // Swung to its right with its rays out wide.
  still: 0.25,
  frame(p) {
    // Shining hard while it works: rays beam out between its points, pulsing and swinging, and the
    // star swings with them and swells on each beat.
    const swing = Math.sin(2 * Math.PI * p);
    const beat = Math.cos(4 * Math.PI * p);
    return {
      look: { x: 0, y: 0.4 },
      body: { rotate: 7 * swing, sx: 1.03 + 0.03 * beat, sy: 1.03 + 0.03 * beat },
      parts: { rays: { opacity: 1, scale: 1 + 0.12 * beat, rotate: 12 * swing } },
    };
  },
};

const waiting: BotAct = {
  id: "wave",
  seconds: 2.2,
  // The point raised high, at the top of its wave.
  still: 0.25,
  frame(p) {
    // Needs the owner: lifts its right point like an arm, a white mitt on its tip, and waves it at
    // him, leaning his way.
    return {
      look: { x: 0.1, y: 0.05 },
      body: { rotate: -5 },
      parts: {
        point: { rotate: -30 - 12 * Math.sin(2 * Math.PI * p), x: 3, y: -1 },
        mitt: { rotate: -30 - 12 * Math.sin(2 * Math.PI * p), x: 3, y: -1, opacity: 1 },
      },
    };
  },
};

const done: BotAct = {
  id: "burst",
  seconds: 2.4,
  frame(p) {
    // Leaps, and bursts into glints that fly out from its middle.
    const jump = hop(p, 0.04, 0.6, 12);
    return {
      happy: p > 0.1 && p < 0.92,
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: 6 * wobble(p, 0.14, 0.5, 1) },
      parts: {
        glintA: burst(p, 0.2, 0.7, [84, 18]),
        glintB: burst(p, 0.26, 0.76, [14, 24]),
        glintC: burst(p, 0.32, 0.82, [90, 76]),
      },
    };
  },
};

export const rig: BotRig = {
  body: BODY,
  parts,
  idle: [stretch, shoot, wink],
  greet,
  working,
  waiting,
  done,
};
