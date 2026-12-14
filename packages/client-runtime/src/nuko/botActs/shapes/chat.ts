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
 * The chat bubble: it talks. Three typing dots (only while it works) and a round mouth sit under
 * its eyes, and a small white speech bubble waits behind its top right corner, held up to the owner
 * only when it needs him. All rest hidden.
 */

const circle = (x: number, y: number, r: number) =>
  `M${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}Z`;
// A small speech bubble around (x, y), 26 wide and 17 tall, its tail at the bottom left.
const bubble = (x: number, y: number) =>
  `M${x - 7} ${y - 8.5}H${x + 7}A6 6 0 0 1 ${x + 13} ${y - 2.5}V${y + 2.5}A6 6 0 0 1 ${x + 7} ${y + 8.5}H${x - 3}L${x - 10} ${y + 14}L${x - 8.5} ${y + 8.3}A6 6 0 0 1 ${x - 13} ${y + 2.5}V${y - 2.5}A6 6 0 0 1 ${x - 7} ${y - 8.5}Z`;

const DOTS = ["dot1", "dot2", "dot3"] as const;
const parts: ReadonlyArray<RigPart> = [
  {
    id: "noteR",
    layer: "back",
    d: bubble(82, 10),
    fill: "light",
    stroke: "shade",
    strokeWidth: 1.6,
    origin: [82, 10],
    rest: { opacity: 0 },
  },
  ...DOTS.map((id, i): RigPart => ({
    id,
    layer: "front",
    d: circle(35 + 15 * i, 59, 5.4),
    fill: "light",
    origin: [35 + 15 * i, 59],
    rest: { opacity: 0 },
  })),
  {
    id: "mouth",
    layer: "front",
    d: "M50 52C55 52 58 55 58 59C58 63 55 66 50 66C45 66 42 63 42 59C42 55 45 52 50 52Z",
    fill: "ink",
    origin: [50, 59],
    rest: { opacity: 0 },
  },
];

/** The typing dots bouncing in a wave `waves` times across a loop. */
function typing(p: number, waves: number) {
  const out: Record<string, ActPart> = {};
  DOTS.forEach((id, i) => {
    // Each dot rises in turn, a third of a wave after the one before it.
    const phase = (p * waves - i / 3 + 1) % 1;
    const lift = phase < 0.5 ? Math.sin(Math.PI * phase * 2) : 0;
    out[id] = { opacity: 0.6 + 0.4 * lift, y: -5 * lift };
  });
  return out;
}

/** The mouth open by `open` (0 to 1). */
const mouth = (open: number): ActPart =>
  open <= 0.02
    ? { opacity: 0 }
    : { opacity: Math.min(1, open * 3), sx: 0.6 + 0.4 * open, sy: 0.2 + 0.8 * open };

const talk: BotAct = {
  id: "talk",
  seconds: 2.8,
  frame(p) {
    // Chats away: the mouth opens on each word, the bubble swelling with it.
    const words = [
      [0.08, 0.22],
      [0.24, 0.34],
      [0.38, 0.56],
      [0.62, 0.72],
      [0.74, 0.9],
    ] as const;
    const open = words.reduce((sum, [a, b]) => sum + bump(p, a, b), 0);
    return {
      look: { x: 0.2 * wobble(p, 0.06, 0.92, 1.5), y: 0 },
      body: { sy: 1 + 0.04 * open, sx: 1 - 0.015 * open, rotate: 3 * wobble(p, 0.06, 0.94, 1) },
      parts: { mouth: mouth(open) },
    };
  },
};

const hum: BotAct = {
  id: "hum",
  seconds: 3,
  frame(p) {
    // Hums a little tune to itself, eyes shut, swaying to the beat.
    const tune = keys(p, [
      [0.04, 0],
      [0.14, 1],
      [0.82, 1],
      [0.94, 0],
    ]);
    const beat = Math.sin(Math.PI * 4 * span(p, 0.14, 0.82));
    return {
      ...(p > 0.12 && p < 0.86 ? { eyes: "closed" as const } : {}),
      body: { rotate: 5 * beat * tune, sy: 1 + 0.02 * Math.abs(beat) * tune },
      parts: { mouth: mouth(0.35 * tune) },
    };
  },
};

const giggle: BotAct = {
  id: "giggle",
  seconds: 2.4,
  frame(p) {
    // Something it read was funny: it giggles, squashing in quick little shakes.
    const laugh = keys(p, [
      [0.06, 0],
      [0.16, 1],
      [0.74, 1],
      [0.88, 0],
    ]);
    const shake = Math.abs(Math.sin(Math.PI * 7 * span(p, 0.16, 0.74))) * laugh;
    return {
      happy: p > 0.12 && p < 0.84,
      body: {
        sy: 1 - 0.05 * shake,
        sx: 1 + 0.03 * shake,
        rotate: 3 * wobble(p, 0.12, 0.84, 3),
      },
      parts: { mouth: mouth(0.5 * laugh) },
    };
  },
};

const greet: BotAct = {
  id: "hi",
  seconds: 1.8,
  frame(p) {
    // Says "hi!": hops up with its mouth open, then smiles.
    const jump = hop(p, 0, 0.5, 6);
    return {
      happy: p > 0.5 && p < 0.92,
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: -4 * bump(p, 0.1, 0.9) },
      parts: { mouth: mouth(bump(p, 0.1, 0.36) + 0.8 * bump(p, 0.36, 0.52)) },
    };
  },
};

const working: BotAct = {
  id: "typing",
  seconds: 1.2,
  // The first dot at the top of its bounce.
  still: 0.125,
  frame(p) {
    // The typing dots: they ripple steadily while it writes, the bubble nodding along.
    return {
      look: { x: 0, y: 0.45 },
      body: { sy: 1 + 0.025 * Math.cos(4 * Math.PI * p), rotate: 2.5 * Math.sin(2 * Math.PI * p) },
      parts: typing(p, 2),
    };
  },
};

const waiting: BotAct = {
  id: "hey",
  seconds: 2.4,
  // The little bubble at the top of its bob, fully clear of the outline.
  still: 0.25,
  frame(p) {
    // Needs the owner: leans his way and holds up a little white speech bubble from its corner,
    // bobbing it at him like a raised hand.
    const bob = Math.sin(2 * Math.PI * p);
    return {
      look: { x: 0.1, y: 0.05 },
      body: { rotate: -4, sx: 1.03, sy: 1.03 },
      parts: { noteR: { opacity: 1, x: 4, y: -6 - 3 * bob, rotate: 8 * bob, scale: 1.1 } },
    };
  },
};

const done: BotAct = {
  id: "yay",
  seconds: 2.4,
  frame(p) {
    // Two happy hops, shouting "yay!" on each.
    const first = hop(p, 0.02, 0.44, 10);
    const second = hop(p, 0.46, 0.84, 7);
    return {
      happy: p > 0.1 && p < 0.92,
      body: {
        y: first.y + second.y,
        sx: first.sx * second.sx,
        sy: first.sy * second.sy,
        rotate: 3 * wobble(p, 0.46, 0.9, 1),
      },
      parts: { mouth: mouth(bump(p, 0.08, 0.4) + 0.8 * bump(p, 0.5, 0.8)) },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [talk, hum, giggle],
  greet,
  working,
  waiting,
  done,
};
