import { hop, keys } from "../motion.ts";
import {
  type ActBody,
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
 * The paint brush: it paints. Its bristle tip, at the lower left, lays a stroke along the ground,
 * dabs dots, and flicks drops of paint, all in the brush's own color; when it needs the owner it holds up
 * a red heart painted in the air. Paint left on the ground holds
 * still while the brush moves on, so those parts undo the body's travel. Every prop rests hidden.
 */

const circle = (cx: number, cy: number, r: number) =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0Z`;

// Where the bristle tip touches down at rest, and where a stroke starts.
const TIP_X = 23;
const STROKE_START = 5;
const STROKE_LENGTH = 35;
const DAB_STEPS = [-7, 2, 11];
// The red heart it paints in the air beside it while it waits for the owner.
const HEART =
  "M22 31C11.5 23.5 7.5 18 9.5 12.5C11.5 7.5 19 7.5 22 12.8C25 7.5 32.5 7.5 34.5 12.5C36.5 18 32.5 23.5 22 31Z";

const parts: ReadonlyArray<RigPart> = [
  {
    id: "heart",
    layer: "front",
    d: HEART,
    fill: "#ef4444",
    stroke: "#991b1b",
    strokeWidth: 1.2,
    origin: [22, 20],
    rest: { opacity: 0 },
  },
  {
    id: "stroke",
    layer: "back",
    d: "M7 87.5C12 84 18 84.5 24 86.5C29 88 32.5 87 36 84.5C38.5 83 40.5 85.5 38.5 87.5C34.5 92 29.5 93 24 92C18 91 13 90.5 9 93C6 94.5 4 89.5 7 87.5Z",
    fill: "body",
    origin: [STROKE_START, 89],
    rest: { opacity: 0 },
  },
  ...DAB_STEPS.map((step, index): RigPart => ({
    id: `dab${index}`,
    layer: "back",
    d: circle(TIP_X + step, 88, 4.2),
    fill: "body",
    origin: [TIP_X + step, 88],
    rest: { opacity: 0 },
  })),
  ...[0, 1, 2].map((index): RigPart => ({
    id: `drop${index}`,
    layer: "front",
    d: circle(22, 80, 3.6 - index * 0.5),
    fill: "body",
    origin: [22, 80],
    rest: { opacity: 0 },
  })),
];

/** Paint flung from the tip over [a, b]: each drop flies its own arc and fades as it falls. */
const flung = (p: number, a: number, b: number, reach = 1) => {
  const t = span(p, a, b);
  const throws: ReadonlyArray<readonly [number, number]> = [
    [-16, -42],
    [-7, -50],
    [-24, -30],
  ];
  return Object.fromEntries(
    throws.map(([vx, vy], index) => {
      if (t <= 0 || t >= 1) return [`drop${index}`, {}];
      return [
        `drop${index}`,
        {
          x: vx * reach * t,
          y: vy * reach * t + 58 * t * t,
          opacity: Math.min(1, t * 8) * (1 - span(t, 0.6, 1)),
          scale: 0.6 + 0.4 * Math.min(1, t * 4),
        },
      ];
    }),
  );
};

// The body moves, turns and squashes about this point (the stage's bottom center).
const PIVOT = [50, 90] as const;

/** How a part about `origin` undoes the body's motion, so it holds still on the page. */
const pinned = (origin: readonly [number, number], body: ActBody): ActPart => {
  const turn = (-(body.rotate ?? 0) * Math.PI) / 180;
  const sx = body.sx ?? 1;
  const sy = body.sy ?? 1;
  const vx = origin[0] - PIVOT[0] - (body.x ?? 0);
  const vy = origin[1] - PIVOT[1] - (body.y ?? 0);
  const rx = (vx * Math.cos(turn) - vy * Math.sin(turn)) / sx;
  const ry = (vx * Math.sin(turn) + vy * Math.cos(turn)) / sy;
  return {
    x: rx - (origin[0] - PIVOT[0]),
    y: ry - (origin[1] - PIVOT[1]),
    rotate: -(body.rotate ?? 0),
    sx: 1 / sx,
    sy: 1 / sy,
  };
};

/**
 * The stroke laid down so far, held on the page and ending under the tip. `shown` takes it from
 * hidden to solid as the tip touches down, and back as it dries away.
 */
const strokeTo = (body: ActBody, shown: number): ActPart => {
  const still = pinned([STROKE_START, 89], body);
  const length = Math.max(0.04, clamp01((TIP_X + (body.x ?? 0) - STROKE_START) / STROKE_LENGTH));
  return { ...still, sx: (still.sx ?? 1) * length, opacity: shown };
};

const shakeDry: BotAct = {
  id: "shake-dry",
  seconds: 2.6,
  frame(p) {
    // Shakes its bristles dry with its eyes shut, fast then slowing, and opens them again.
    const shake = wobble(p, 0.1, 0.72, 4) * (1 - 0.6 * span(p, 0.1, 0.72));
    return {
      ...(p > 0.12 && p < 0.7 ? { eyes: "closed" as const } : {}),
      body: { rotate: 8 * shake, x: 1.5 * shake, y: -1.5 * bump(p, 0.08, 0.76) },
    };
  },
};

const flick: BotAct = {
  id: "flick",
  seconds: 2.6,
  frame(p) {
    // Winds back, then snaps forward and flicks drops of paint into the air; settles with a wobble.
    const rotate = keys(p, [
      [0.04, 0],
      [0.26, -9],
      [0.36, 11],
      [0.5, -2],
      [0.62, 0],
    ]);
    return {
      happy: p > 0.4 && p < 0.86,
      look: { x: -0.7, y: -0.6 * bump(p, 0.3, 0.9) },
      body: {
        rotate,
        sy: 1 - 0.05 * bump(p, 0.06, 0.3),
        sx: 1 + 0.03 * bump(p, 0.06, 0.3),
      },
      parts: flung(p, 0.33, 0.85),
    };
  },
};

const dabs: BotAct = {
  id: "dabs",
  seconds: 3.6,
  frame(p) {
    // Dabs three dots along the ground, one step at a time, looks them over, and they fade.
    const x = keys(p, [
      [0.04, 0],
      [0.12, DAB_STEPS[0]!],
      [0.3, DAB_STEPS[1]!],
      [0.48, DAB_STEPS[2]!],
      [0.66, DAB_STEPS[2]!],
      [0.9, 0],
    ]);
    const tapAt = [0.15, 0.33, 0.51];
    const taps = tapAt.map((at) => bump(p, at - 0.04, at + 0.06));
    const press = taps.reduce((sum, tap) => sum + tap, 0);
    const fade = span(p, 0.74, 0.9);
    const body = {
      x,
      y: 2 * press - 3 * (bump(p, 0.2, 0.28) + bump(p, 0.38, 0.46)),
      sx: 1 + 0.03 * press,
      sy: 1 - 0.05 * press,
    };
    const dots = Object.fromEntries(
      tapAt.map((at, index) => {
        if (p < at || p >= 0.9) return [`dab${index}`, {}];
        const spot: [number, number] = [TIP_X + DAB_STEPS[index]!, 88];
        const grow = 0.6 + 0.4 * span(p, at, at + 0.04);
        const still = pinned(spot, body);
        return [
          `dab${index}`,
          {
            ...still,
            sx: (still.sx ?? 1) * grow,
            sy: (still.sy ?? 1) * grow,
            opacity: span(p, at, at + 0.03) * (1 - fade),
          },
        ];
      }),
    );
    return {
      happy: p > 0.56 && p < 0.76,
      look: { x: -0.3, y: 0.8 },
      body,
      parts: dots,
    };
  },
};

const greet: BotAct = {
  id: "hello-flick",
  seconds: 1.8,
  frame(p) {
    // A happy little hop, and a flick of paint at the top of it.
    const leap = hop(p, 0.02, 0.5, 6);
    const rotate = keys(p, [
      [0.1, 0],
      [0.24, -7],
      [0.36, 9],
      [0.52, -2],
      [0.66, 0],
    ]);
    return {
      happy: p > 0.12 && p < 0.9,
      body: { y: leap.y, sx: leap.sx, sy: leap.sy, rotate },
      parts: flung(p, 0.32, 0.92, 0.7),
    };
  },
};

const working: BotAct = {
  id: "painting",
  still: 0.42,
  seconds: 2.4,
  frame(p) {
    // Painting: sets its tip down on the left, draws a stroke across, lifts, and glides back while
    // the stroke dries away, over and over.
    const x = keys(p, [
      [0, 0],
      [0.16, -9],
      [0.22, -9],
      [0.6, 9],
      [0.68, 9],
      [1, 0],
    ]);
    const press = keys(p, [
      [0.14, 0],
      [0.22, 1],
      [0.58, 1],
      [0.66, 0],
    ]);
    const lift = bump(p, 0, 0.18) + bump(p, 0.6, 1);
    const body = { x, y: -4 * lift + 1.5 * press, sx: 1 + 0.03 * press, sy: 1 - 0.05 * press };
    const painting = p >= 0.18 && p < 0.94;
    return {
      look: { x: -0.4 + 0.7 * span(p, 0.2, 0.6), y: 0.7 },
      body,
      parts: {
        stroke: painting ? strokeTo(body, span(p, 0.18, 0.22) * (1 - span(p, 0.66, 0.94))) : {},
      },
    };
  },
};

const waiting: BotAct = {
  id: "heart",
  still: 0.125,
  seconds: 2.8,
  frame(p) {
    // Needs the owner: lifts itself up and holds a red heart it painted in the air beside it, leaning
    // toward him and waving slowly while the heart beats.
    const wave = Math.sin(2 * Math.PI * 2 * p);
    const beat = bump(p, 0.1, 0.24) + bump(p, 0.26, 0.4);
    return {
      look: { x: -0.3, y: -0.2 },
      body: { y: -5, rotate: -5 + 7 * wave },
      parts: { heart: { opacity: 1, scale: 1 + 0.12 * beat, rotate: -4 * wave } },
    };
  },
};

const done: BotAct = {
  id: "flourish",
  seconds: 2.5,
  frame(p) {
    // Paints a quick flourish to the right, flicks off the paint, and hops back.
    const x = keys(p, [
      [0.02, 0],
      [0.1, -10],
      [0.36, 10],
      [0.7, 10],
      [0.88, 0],
    ]);
    const rotate = keys(p, [
      [0.36, 0],
      [0.42, -8],
      [0.5, 10],
      [0.6, 0],
    ]);
    const leap = hop(p, 0.62, 0.92, 6);
    const body = { x, rotate, y: leap.y - 4 * bump(p, 0.02, 0.12), sx: leap.sx, sy: leap.sy };
    return {
      happy: p > 0.3,
      look: { x: -0.5, y: 0.4 },
      body,
      parts: {
        stroke:
          p >= 0.1 && p < 0.86
            ? strokeTo(body, span(p, 0.1, 0.14) * (1 - span(p, 0.66, 0.86)))
            : {},
        ...flung(p, 0.47, 0.88, 0.85),
      },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [shakeDry, flick, dabs],
  greet,
  working,
  waiting,
  done,
};
