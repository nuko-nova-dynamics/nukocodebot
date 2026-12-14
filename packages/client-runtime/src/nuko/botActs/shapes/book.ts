import { hop, keys } from "../motion.ts";
import {
  type ActPart,
  type BotAct,
  type BotRig,
  type RigPart,
  bump,
  easeInOut,
  span,
  wobble,
} from "../types.ts";

/**
 * The open book: it reads, dozes, and turns its pages while it works. A white page lies hidden
 * over the right half and turns over the spine to the left, showing only while it is lifted; a red
 * ribbon bookmark hides at the top of the spine and is held up to the owner when it needs him. The book
 * snaps shut and open by squeezing toward its spine.
 */

const parts: ReadonlyArray<RigPart> = [
  {
    id: "page",
    layer: "front",
    d: "M50 33C58 26 70 25 82 28V66C70 64 58 66 50 73Z",
    fill: "light",
    stroke: "shade",
    strokeWidth: 1.2,
    origin: [50, 50],
    rest: { opacity: 0 },
  },
  {
    id: "ribbon",
    layer: "back",
    d: "M45 36V6L50 11L55 6V36Z",
    fill: "#e5484d",
    origin: [50, 34],
    rest: { opacity: 0 },
  },
];

/** The page turning from right to left across [a, b]: it lifts, stands on the spine, and lays down. */
function turn(p: number, a: number, b: number): ActPart {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return { opacity: 0 };
  const s = Math.cos(Math.PI * easeInOut(t));
  return { sx: s, y: -3 * Math.sin(Math.PI * t), opacity: Math.min(1, (1 - Math.abs(s)) * 7) };
}

/** Where the eyes are while the page passes: on it, from right to left. */
const follow = (p: number, a: number, b: number) => Math.cos(Math.PI * easeInOut(span(p, a, b)));

const nap: BotAct = {
  id: "nap",
  seconds: 4,
  frame(p) {
    // Grows drowsy, half closes, nods off with its eyes shut, and snaps awake again.
    const doze = keys(p, [
      [0.06, 0],
      [0.22, 1],
      [0.74, 1],
      [0.82, 0],
    ]);
    const nod = 3 * wobble(p, 0.24, 0.72, 1.5) * doze;
    const eyes = p > 0.08 && p < 0.2 ? "sleepy" : p >= 0.2 && p < 0.78 ? "closed" : null;
    return {
      ...(eyes === null ? {} : { eyes }),
      body: {
        sx: 1 - 0.16 * doze + 0.05 * bump(p, 0.8, 0.94),
        sy: 1 - 0.03 * doze,
        rotate: nod,
      },
    };
  },
};

const read: BotAct = {
  id: "read",
  seconds: 3.8,
  frame(p) {
    // Reads three lines, eyes running along each and back, then looks up from the page.
    const lines = [
      [0.06, 0.3, 0.05],
      [0.3, 0.54, 0.35],
      [0.54, 0.78, 0.65],
    ] as const;
    let x = 0;
    let y = 0;
    for (const [a, b, row] of lines) {
      const t = span(p, a, b);
      if (t <= 0 || t >= 1) continue;
      // Along the line for most of it, then a quick sweep back to the start of the next.
      x = t < 0.8 ? -0.7 + 1.4 * (t / 0.8) : 0.7 - 1.4 * easeInOut((t - 0.8) / 0.2);
      y = row;
    }
    const reading = keys(p, [
      [0, 0],
      [0.06, 1],
      [0.78, 1],
      [0.88, 0],
    ]);
    return {
      happy: p > 0.84 && p < 0.96,
      look: { x: x * reading, y: y * reading },
      body: { rotate: 2 * x * reading, y: 1.2 * reading, sy: 1 - 0.02 * reading },
    };
  },
};

const clap: BotAct = {
  id: "clap",
  seconds: 2.4,
  frame(p) {
    // Snaps itself shut toward the spine and open again, twice.
    const shut = keys(p, [
      [0.1, 0],
      [0.2, 1],
      [0.3, 0],
      [0.42, 1],
      [0.52, 0],
      [0.6, -0.12],
      [0.7, 0],
    ]);
    return {
      happy: p > 0.5 && p < 0.9,
      body: { sx: 1 - 0.3 * shut, sy: 1 + 0.05 * shut, y: -1.5 * Math.max(0, shut) },
    };
  },
};

const greet: BotAct = {
  id: "open-wide",
  seconds: 1.8,
  frame(p) {
    // Closes a little, then flings itself wide open with a page fluttering.
    const open = keys(p, [
      [0, 0],
      [0.14, -1],
      [0.3, 1],
      [0.42, 0.8],
      [0.78, 0.8],
      [0.95, 0],
    ]);
    return {
      happy: p > 0.28 && p < 0.86,
      body: {
        sx: 1 - 0.18 * Math.max(0, -open) + 0.06 * Math.max(0, open),
        sy: 1 - 0.03 * Math.max(0, open),
        y: -3 * Math.max(0, open),
      },
    };
  },
};

const working: BotAct = {
  id: "page-turner",
  seconds: 1.8,
  // A page laid most of the way over, the book leaning into the turn.
  still: 0.48,
  frame(p) {
    // Reading through the work: it turns a page every pass, leaning into each turn with the eyes
    // riding the page over, then reads the right page again.
    const turning = p > 0.12 && p < 0.72;
    return {
      look: {
        x: turning
          ? 0.7 * follow(p, 0.12, 0.72)
          : p <= 0.12
            ? 0.7
            : -0.7 + 1.4 * easeInOut(span(p, 0.76, 1)),
        y: 0.4,
      },
      body: { rotate: -5 * bump(p, 0.12, 0.72), y: -2 * bump(p, 0.12, 0.72) },
      parts: { page: turn(p, 0.12, 0.72) },
    };
  },
};

const waiting: BotAct = {
  id: "bookmark",
  seconds: 2.2,
  // The ribbon up and swung toward the owner.
  still: 0.25,
  frame(p) {
    // Needs the owner: holds its red ribbon bookmark up from the spine and waves it at him, leaning his
    // way.
    const wave = Math.sin(2 * Math.PI * p);
    return {
      look: { x: 0, y: 0.05 },
      body: { rotate: -3 },
      parts: { ribbon: { opacity: 1, y: -6, rotate: 10 + 14 * wave } },
    };
  },
};

const done: BotAct = {
  id: "page-fan",
  seconds: 2.4,
  frame(p) {
    // Leaps for joy as its pages fan over.
    const jump = hop(p, 0.02, 0.56, 11);
    const fan =
      p < 0.36 ? turn(p, 0.16, 0.36) : p < 0.56 ? turn(p, 0.36, 0.56) : turn(p, 0.56, 0.76);
    return {
      happy: p > 0.1 && p < 0.92,
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: 3 * wobble(p, 0.6, 0.92, 1) },
      parts: { page: fan },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [nap, read, clap],
  greet,
  working,
  waiting,
  done,
};
