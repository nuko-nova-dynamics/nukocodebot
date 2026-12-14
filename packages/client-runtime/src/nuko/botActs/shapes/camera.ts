import { hop, keys } from "../motion.ts";
import { type ActFrame, type BotAct, type BotRig, type RigPart, bump, span } from "../types.ts";

/**
 * The camera: it takes pictures. A flash bursts from its top corner, it pans and focuses on things,
 * and an instant photo slides out from under it.
 */

const star = (x: number, y: number, outer: number, inner: number) => {
  const points: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const r = i % 2 === 0 ? outer : inner;
    const a = (i * Math.PI) / 4;
    points.push(`${(x + Math.sin(a) * r).toFixed(2)} ${(y - Math.cos(a) * r).toFixed(2)}`);
  }
  return `M${points.join("L")}Z`;
};

const circle = (x: number, y: number, r: number) =>
  `M${x - r} ${y}A${r} ${r} 0 1 1 ${x + r} ${y}A${r} ${r} 0 1 1 ${x - r} ${y}Z`;

const rect = (x: number, y: number, w: number, h: number, r: number) =>
  `M${x + r} ${y}H${x + w - r}A${r} ${r} 0 0 1 ${x + w} ${y + r}V${y + h - r}A${r} ${r} 0 0 1 ${x + w - r} ${y + h}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + h - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`;

const FLASH: readonly [number, number] = [79, 24];
/** A wedge of cheese, two holes cut through it: what it holds up for the owner, "say cheese". */
const hole = (x: number, y: number, r: number) =>
  `M${x - r} ${y}A${r} ${r} 0 1 0 ${x + r} ${y}A${r} ${r} 0 1 0 ${x - r} ${y}Z`;
const CHEESE = `M67 23L89 7.5Q93 5.5 93 9.5V23.5Q93 27 89.5 27H70Q66 27 67 23Z${hole(85, 19, 2.6)}${hole(76, 22.5, 1.9)}`;

const parts: ReadonlyArray<RigPart> = [
  {
    id: "glow",
    layer: "back",
    d: circle(FLASH[0], FLASH[1], 28),
    fill: "#fff0a0",
    origin: FLASH,
    rest: { opacity: 0 },
  },
  {
    id: "flash",
    layer: "back",
    d: star(FLASH[0], FLASH[1], 15, 4.6),
    fill: "#ffc824",
    origin: FLASH,
    rest: { opacity: 0 },
  },
  {
    id: "photo",
    layer: "back",
    d: rect(29, 60, 42, 20, 2),
    fill: "#f3eee2",
    origin: [50, 80],
    rest: { opacity: 0 },
  },
  {
    id: "picture",
    layer: "back",
    d: rect(34, 64, 32, 11, 1.5),
    fill: "#4f97e3",
    origin: [50, 80],
    rest: { opacity: 0 },
  },
  {
    id: "cheese",
    layer: "back",
    d: CHEESE,
    fill: "#ffc83d",
    stroke: "#c98a12",
    strokeWidth: 1.4,
    origin: [82, 27],
    rest: { opacity: 0 },
  },
];

/** The flash going off at `at` (a progress), over about `length` of it, at `strength` (1 full). */
function flash(
  p: number,
  at: number,
  length: number,
  strength = 1,
): NonNullable<ActFrame["parts"]> {
  const t = span(p, at, at + length);
  if (t <= 0 || t >= 1) return { flash: {}, glow: {} };
  const pop = keys(t, [
    [0, 0.3],
    [0.18, 1.08],
    [0.3, 1],
    [1, 0.9],
  ]);
  const fade = t < 0.12 ? t / 0.12 : 1 - span(t, 0.35, 1);
  return {
    flash: { scale: pop * (0.7 + 0.3 * strength), rotate: 20 * t, opacity: fade },
    glow: { scale: (0.6 + 0.5 * t) * (0.7 + 0.3 * strength), opacity: 0.7 * fade * strength },
  };
}

/** The photo `out` of the way out from under it (0 in, 1 out), faded by `show`. */
function photo(out: number, show: number): NonNullable<ActFrame["parts"]> {
  if (show <= 0.001) return { photo: {}, picture: {} };
  const y = 21 * out;
  return { photo: { y, opacity: show }, picture: { y, opacity: show } };
}

const snap: BotAct = {
  id: "snap",
  seconds: 3,
  frame(p) {
    // Turns to something, winks to aim, and snaps it: the shutter clicks with a little kick back,
    // then a pleased look. No flash; that is for work.
    const aim = keys(p, [
      [0.04, 0],
      [0.16, 0.32],
      [0.7, 0.32],
      [0.84, 0],
    ]);
    const steady = bump(p, 0.18, 0.4);
    const kick = bump(p, 0.4, 0.54);
    return {
      yaw: aim,
      look: { x: aim * 2.4, y: 0 },
      ...(p > 0.18 && p < 0.42 ? { eyes: "wink" as const } : {}),
      happy: p > 0.5 && p < 0.86,
      body: {
        sx: 1 + 0.04 * steady - 0.02 * kick,
        sy: 1 - 0.05 * steady + 0.04 * kick,
        rotate: -4 * kick,
        y: -1.5 * kick,
      },
    };
  },
};

const pan: BotAct = {
  id: "pan-focus",
  seconds: 3.8,
  frame(p) {
    // Pans left and focuses, pans right and focuses, and comes back to the owner.
    const yaw = keys(p, [
      [0.04, 0],
      [0.16, -0.5],
      [0.44, -0.5],
      [0.58, 0.5],
      [0.84, 0.5],
      [0.96, 0],
    ]);
    const focus = bump(p, 0.2, 0.36) + bump(p, 0.62, 0.78);
    return {
      yaw,
      look: { x: yaw * 1.8, y: 0.05 },
      body: { sx: 1 + 0.045 * focus, sy: 1 + 0.045 * focus, rotate: -yaw * 3 },
    };
  },
};

const print: BotAct = {
  id: "print",
  seconds: 3.8,
  frame(p) {
    // Hums as an instant photo slides out from under it, looks down at it, pleased, and the photo
    // fades away.
    const hum = 0.5 * Math.sin(p * 3.8 * 60) * bump(p, 0.06, 0.4);
    const out = keys(p, [
      [0.08, 0],
      [0.4, 1],
    ]);
    const show = keys(p, [
      [0.06, 0],
      [0.1, 1],
      [0.76, 1],
      [0.92, 0],
    ]);
    return {
      look: { x: 0, y: 0.9 * bump(p, 0.32, 0.96) },
      happy: p > 0.46 && p < 0.78,
      body: { x: hum, y: -2 * bump(p, 0.36, 0.5) },
      parts: photo(out, show),
    };
  },
};

const greet: BotAct = {
  id: "selfie",
  seconds: 1.6,
  frame(p) {
    // Hops up and snaps the owner.
    const jump = hop(p, 0, 0.4, 5);
    return {
      happy: p > 0.36 && p < 0.9,
      look: { x: 0, y: 0 },
      body: { y: jump.y, sx: jump.sx, sy: jump.sy, rotate: -3 * bump(p, 0.36, 0.6) },
      parts: flash(p, 0.34, 0.4),
    };
  },
};

/** One shot across [a, b]: aims with a wink, the shutter clicks (a squash and a kick), a soft flash. */
function shot(p: number, a: number, b: number) {
  const t = span(p, a, b);
  const click = bump(t, 0.45, 0.62);
  return {
    aiming: t > 0.1 && t < 0.48,
    body: { sx: 1 + 0.04 * click, sy: 1 - 0.06 * click, rotate: -3 * bump(t, 0.5, 0.75) },
    parts: flash(t, 0.46, 0.4, 0.6),
  };
}

const working: BotAct = {
  id: "shooting",
  seconds: 2.6,
  still: 0.26,
  frame(p) {
    // At work: aims one way and shoots, aims the other way and shoots, in an even rhythm.
    const yaw = 0.24 * Math.sin(2 * Math.PI * p);
    const first = shot(p, 0.02, 0.48);
    const second = shot(p, 0.52, 0.98);
    const live = p < 0.5 ? first : second;
    return {
      yaw,
      look: { x: yaw * 2.4, y: 0.1 },
      ...(live.aiming ? { eyes: "wink" as const } : {}),
      body: {
        sx: first.body.sx * second.body.sx,
        sy: first.body.sy * second.body.sy,
        rotate: first.body.rotate + second.body.rotate,
      },
      parts: live.parts,
    };
  },
};

const waiting: BotAct = {
  id: "say-cheese",
  seconds: 2.4,
  still: 0.375,
  frame(p) {
    // Needs the owner: holds up a wedge of cheese from behind its corner and waggles it, leaning in
    // toward him with a wink, "say cheese".
    const rock = Math.sin(2 * Math.PI * 2 * p);
    return {
      look: { x: 0, y: 0 },
      ...(p > 0.08 && p < 0.42 ? { eyes: "wink" as const } : {}),
      body: { rotate: -9 + 3 * rock, sx: 1.05, sy: 1.05 },
      parts: { cheese: { opacity: 1, rotate: -10 * rock } },
    };
  },
};

const done: BotAct = {
  id: "snap-and-print",
  seconds: 2.5,
  frame(p) {
    // Snaps the finished work with a flash, hops, and prints the photo.
    const jump = hop(p, 0.26, 0.62, 9);
    const crouch = bump(p, 0, 0.12);
    const out = keys(p, [
      [0.5, 0],
      [0.74, 1],
    ]);
    const show = keys(p, [
      [0.48, 0],
      [0.52, 1],
      [0.84, 1],
      [0.98, 0],
    ]);
    return {
      happy: p > 0.16 && p < 0.94,
      body: { y: jump.y, sx: jump.sx * (1 + 0.04 * crouch), sy: jump.sy * (1 - 0.06 * crouch) },
      parts: { ...flash(p, 0.1, 0.32), ...photo(out, show) },
    };
  },
};

export const rig: BotRig = {
  parts,
  idle: [snap, pan, print],
  greet,
  working,
  waiting,
  done,
};
