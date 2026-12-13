import { hop, keys } from "../motion.ts";
import {
  type ActFrame,
  type BotAct,
  type BotRig,
  type RigPart,
  bump,
  span,
  wobble,
} from "../types.ts";

/**
 * The lightbulb: it lights up. While it works, a warm glow and a fan of rays snap on around its
 * globe; while it waits, a pull chain swings out for the owner. At rest it has its own small moves: a
 * spark of an idea, a glint polished across the glass, and screwing itself in.
 */

const circle = (x: number, y: number, r: number) =>
  `M${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}Z`;

/** A thick, round-ended stroke from (x1, y1) to (x2, y2). */
const capsule = (x1: number, y1: number, x2: number, y2: number, width: number) => {
  const length = Math.hypot(x2 - x1, y2 - y1);
  const r = width / 2;
  const nx = (-(y2 - y1) / length) * r;
  const ny = ((x2 - x1) / length) * r;
  const f = (v: number) => v.toFixed(2);
  return `M${f(x1 + nx)} ${f(y1 + ny)}L${f(x2 + nx)} ${f(y2 + ny)}A${r} ${r} 0 0 0 ${f(x2 - nx)} ${f(y2 - ny)}L${f(x1 - nx)} ${f(y1 - ny)}A${r} ${r} 0 0 0 ${f(x1 + nx)} ${f(y1 + ny)}Z`;
};

/** A four-pointed sparkle centred on (x, y). */
const star = (x: number, y: number, outer: number, inner: number) => {
  const points: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const r = i % 2 === 0 ? outer : inner;
    const a = (i * Math.PI) / 4;
    points.push(`${(x + Math.sin(a) * r).toFixed(2)} ${(y - Math.cos(a) * r).toFixed(2)}`);
  }
  return `M${points.join("L")}Z`;
};

const GLOBE: readonly [number, number] = [50, 40];
/** Rays at these angles, degrees clockwise from straight up, from just off the glass outward. */
const ray = (deg: number) => {
  const a = (deg * Math.PI) / 180;
  const at = (r: number) => [GLOBE[0] + Math.sin(a) * r, GLOBE[1] - Math.cos(a) * r] as const;
  const [x1, y1] = at(38);
  const [x2, y2] = at(48);
  return capsule(x1, y1, x2, y2, 6.5);
};

const RAY = "#ffb81f";
const parts: ReadonlyArray<RigPart> = [
  {
    id: "glow",
    layer: "back",
    d: circle(50, 40, 39),
    fill: "#ffe066",
    origin: GLOBE,
    rest: { opacity: 0 },
  },
  {
    id: "raysUp",
    layer: "back",
    d: [0, -56, 56].map(ray).join(""),
    fill: RAY,
    origin: GLOBE,
    rest: { opacity: 0 },
  },
  {
    id: "raysSide",
    layer: "back",
    d: [-100, 100].map(ray).join(""),
    fill: RAY,
    origin: GLOBE,
    rest: { opacity: 0 },
  },
  {
    id: "chain",
    layer: "front",
    d: capsule(66, 71, 66, 91, 6.5) + circle(66, 96, 7),
    fill: "#b3bbc5",
    stroke: "#69717c",
    strokeWidth: 1.2,
    origin: [66, 71],
    rest: { opacity: 0 },
  },
  {
    id: "spark",
    layer: "back",
    d: star(84, 12, 9, 3),
    fill: "#ffe066",
    stroke: "#e0a000",
    strokeWidth: 1.2,
    origin: [84, 12],
    rest: { opacity: 0 },
  },
  {
    id: "glint",
    layer: "front",
    d: capsule(36, 30, 44, 18, 5.5),
    fill: "light",
    origin: [40, 24],
    rest: { opacity: 0 },
  },
  {
    id: "shine",
    layer: "front",
    d: capsule(28, 33, 33, 21, 6),
    fill: "light",
    origin: [30, 27],
    rest: { opacity: 0 },
  },
];

/** The bulb lit to `level` (0 off, 1 full), with its rays out by `rays` (0 in, 1 out). */
function lit(level: number, rays: number, spin = 0): NonNullable<ActFrame["parts"]> {
  const on = level > 0.001;
  const out = rays > 0.001;
  return {
    glow: on ? { opacity: 0.7 * level, scale: 0.94 + 0.06 * level } : {},
    shine: on ? { opacity: 0.9 * level } : {},
    raysUp: out ? { opacity: Math.min(1, rays * 1.5), scale: 0.7 + 0.3 * rays, rotate: spin } : {},
    raysSide: out
      ? { opacity: Math.min(1, rays * 1.5), scale: 0.6 + 0.4 * rays, rotate: -spin }
      : {},
  };
}

const idea: BotAct = {
  id: "idea",
  seconds: 3.2,
  frame(p) {
    // Ponders, looking up with its head tipped; then a spark of an idea pops beside it, and it
    // hops with delight.
    const jump = hop(p, 0.42, 0.68, 5);
    const pop = keys(p, [
      [0.4, 0],
      [0.48, 1.08],
      [0.54, 1],
      [0.8, 1],
      [0.92, 0],
    ]);
    return {
      look: {
        x: 0.4 * span(p, 0.4, 0.48) - 0.3 * span(p, 0.02, 0.1) * (1 - span(p, 0.4, 0.48)),
        y: -0.8 * span(p, 0.02, 0.1) * (1 - span(p, 0.86, 0.96)),
      },
      happy: p > 0.46 && p < 0.86,
      body: {
        rotate: keys(p, [
          [0.02, 0],
          [0.1, -6],
          [0.38, -6],
          [0.46, 0],
        ]),
        y: jump.y,
        sx: jump.sx,
        sy: jump.sy,
      },
      parts: {
        spark:
          pop > 0.001
            ? {
                opacity: Math.min(1, pop * 1.5),
                scale: 0.4 + 0.6 * pop,
                rotate: 40 * span(p, 0.42, 0.92),
              }
            : {},
      },
    };
  },
};

const polish: BotAct = {
  id: "polish",
  seconds: 3,
  frame(p) {
    // Polishes its glass: rubs side to side, eyes shut, then a glint sweeps across the globe and
    // it beams.
    const rub = wobble(p, 0.04, 0.44, 3);
    const sweep = span(p, 0.5, 0.74);
    const glint = sweep > 0 && sweep < 1;
    return {
      ...(p > 0.06 && p < 0.42 ? { eyes: "closed" as const } : {}),
      happy: p > 0.56 && p < 0.86,
      look: { x: 0, y: 0 },
      body: { rotate: 4 * rub, x: 1.5 * rub, y: -1.5 * bump(p, 0.56, 0.84) },
      parts: {
        glint: glint ? { x: 26 * sweep, opacity: Math.sin(Math.PI * sweep) } : {},
      },
    };
  },
};

const screw: BotAct = {
  id: "screw-in",
  seconds: 3.4,
  frame(p) {
    // Screws itself in: two twists with its eyes squeezed, sinking a little with each, then pops up
    // snug and pleased.
    const twist = 0.55 * wobble(p, 0.06, 0.56, 2);
    const sink = keys(p, [
      [0.06, 0],
      [0.32, 1.6],
      [0.56, 3.2],
      [0.66, 3.2],
      [0.78, -1.5],
      [0.9, 0],
    ]);
    return {
      yaw: twist,
      look: { x: twist * 1.2, y: 0.2 },
      ...(p > 0.1 && p < 0.52 ? { eyes: "closed" as const } : {}),
      happy: p > 0.62 && p < 0.9,
      body: { y: sink, sx: 1 + 0.015 * sink, sy: 1 - 0.015 * sink },
    };
  },
};

const greet: BotAct = {
  id: "light-up",
  seconds: 1.8,
  frame(p) {
    // Lights up at the owner with a hop and a fan of rays.
    const jump = hop(p, 0, 0.5, 5);
    const on = keys(p, [
      [0.08, 0],
      [0.18, 1],
      [0.72, 1],
      [0.95, 0],
    ]);
    const rays = keys(p, [
      [0.12, 0],
      [0.26, 1.06],
      [0.34, 1],
      [0.68, 1],
      [0.9, 0],
    ]);
    return {
      happy: p > 0.12 && p < 0.86,
      look: { x: 0, y: 0 },
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: 3 * wobble(p, 0.5, 0.95, 1) },
      parts: lit(on, rays),
    };
  },
};

/** A sine pushed toward its ends, so a ray snaps on and off rather than fading. */
const crisp = (v: number) => Math.min(1, Math.max(0, 0.5 + 1.8 * v));

const working: BotAct = {
  id: "bright-idea",
  seconds: 1.6,
  still: 0.125,
  frame(p) {
    // Working: lit bright, its rays snapping out top and sides in turn on an even beat, the bulb
    // bobbing with each.
    const beat = Math.sin(2 * Math.PI * 2 * p);
    const up = crisp(beat);
    const side = crisp(-beat);
    return {
      look: { x: 0.2, y: -0.5 },
      body: {
        y: -1.8 * Math.abs(beat),
        rotate: 3 * Math.sin(2 * Math.PI * p),
        sy: 1 + 0.03 * Math.abs(beat),
      },
      parts: {
        glow: { opacity: 0.62 + 0.08 * Math.abs(beat) },
        shine: { opacity: 0.9 },
        raysUp: { opacity: up, scale: 0.8 + 0.22 * up },
        raysSide: { opacity: side, scale: 0.7 + 0.32 * side },
      },
    };
  },
};

const waiting: BotAct = {
  id: "pull-chain",
  seconds: 2.4,
  still: 0.25,
  frame(p) {
    // Needs the owner: its pull chain hangs out and swings toward him, "pull me", the bulb leaning
    // after it. Unlit: it is waiting for his hand.
    const swing = Math.sin(2 * Math.PI * p);
    return {
      look: { x: 0, y: 0 },
      body: { rotate: 6 + 2 * swing, sx: 1.04, sy: 1.04 },
      parts: { chain: { opacity: 1, rotate: -26 * swing } },
    };
  },
};

const done: BotAct = {
  id: "eureka",
  seconds: 2.4,
  frame(p) {
    // Eureka: squashes down, springs up blazing with spinning rays, and settles as it dims.
    const jump = hop(p, 0, 0.56, 11);
    const on = keys(p, [
      [0.08, 0],
      [0.16, 1],
      [0.74, 1],
      [0.96, 0],
    ]);
    const rays = keys(p, [
      [0.12, 0],
      [0.26, 1.06],
      [0.32, 1],
      [0.72, 1],
      [0.92, 0],
    ]);
    return {
      happy: p > 0.1 && p < 0.9,
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: 4 * wobble(p, 0.56, 0.92, 1.5) },
      parts: lit(on, rays, 14 * span(p, 0.12, 0.92)),
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [idea, polish, screw],
  greet,
  working,
  waiting,
  done,
};
