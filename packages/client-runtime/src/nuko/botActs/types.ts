/**
 * A Bot's acts: short motion that shows what it is, played over open-bot-avatar's own. Lengths are
 * in the avatar's 0-100 viewBox; an act is a pure function of its progress.
 */

/** How the whole avatar moves: offsets, a turn in degrees, and a squash about its feet. */
export interface ActBody {
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly rotate?: number | undefined;
  readonly sx?: number | undefined;
  readonly sy?: number | undefined;
}

/** How one rig part moves from its rest: offsets, a turn about its own origin, a scale, an opacity. */
export interface ActPart {
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly rotate?: number | undefined;
  readonly scale?: number | undefined;
  readonly sx?: number | undefined;
  readonly sy?: number | undefined;
  readonly opacity?: number | undefined;
}

/** One moment of an act. Anything left out is at rest. */
export interface ActFrame {
  readonly body?: ActBody;
  /** Where the eyes look, each axis -1 to 1 (x right, y down). Left out, they wander as usual. */
  readonly look?: { readonly x: number; readonly y: number };
  /** Turns the body about its upright axis, radians; positive turns its face to the right. */
  readonly yaw?: number;
  /** Shows the ^^ eyes. */
  readonly happy?: boolean;
  /**
   * An eye expression held for a moment: `closed` (asleep, savoring), `sleepy` (half shut),
   * `wink` (the right eye shut), `bored` (flat slits). The eyes morph into it and back.
   */
  readonly eyes?: "closed" | "sleepy" | "wink" | "bored";
  readonly parts?: Readonly<Record<string, ActPart>>;
}

export interface BotAct {
  readonly id: string;
  /**
   * A big act (a leap, a full turn, a flash or streak across the box) plays only where the avatar
   * is large enough to hold it, such as the Bot's panel; in a sidebar row it would pull focus.
   */
  readonly big?: boolean;
  /** One pass, seconds. A looping act repeats it. */
  readonly seconds: number;
  /**
   * For a working or waiting act: the progress (0 to 1) whose frame shows it best as a still pose.
   * A Bot that is not animating holds that pose, so its state reads at a glance and under reduced
   * motion. Defaults to 0.3.
   */
  readonly still?: number;
  /** The frame at progress `p` (0 to 1) of one pass. */
  frame(p: number): ActFrame;
}

/** How a part is filled: the body's color, a shade of it, the eye ink, or a fixed color. */
export type PartFill = "body" | "shade" | "ink" | "light" | `#${string}`;

/** A shape the rig adds to the avatar, drawn in the same 0-100 box. */
export interface RigPart {
  readonly id: string;
  /** Behind the body or in front of it. */
  readonly layer: "back" | "front";
  readonly d: string;
  readonly fill: PartFill;
  /** An outline, so a part that crosses the body (a raised paw) still reads against it. */
  readonly stroke?: PartFill;
  readonly strokeWidth?: number;
  /** The point it turns and scales about. */
  readonly origin: readonly [number, number];
  /** Its pose when no act plays; a prop that only shows during an act rests at opacity 0. */
  readonly rest?: ActPart;
}

/** What a shape adds to its avatar and the acts it plays. */
export interface BotRig {
  /**
   * The body silhouette to draw instead of the shape's own, for a rig that moves a piece of it as
   * a part (the cat's tail). Drawn together with the parts at rest, it must look like the original.
   */
  readonly body?: string;
  readonly parts: ReadonlyArray<RigPart>;
  /** Played now and then while the Bot rests: one is picked each time. */
  readonly idle: ReadonlyArray<BotAct>;
  /** Played when the pointer comes over it. */
  readonly greet?: BotAct;
  /** Loops while it works. */
  readonly working?: BotAct;
  /** Loops while it waits on the owner. */
  readonly waiting?: BotAct;
  /** Played once when it finishes, instead of the renderer's own celebration. */
  readonly done?: BotAct;
}

export type ActKind = "idle" | "greet" | "working" | "waiting" | "done";

// Easing and timing helpers for writing acts.

export const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const easeInOut = (t: number) => {
  const c = clamp01(t);
  return c < 0.5 ? 4 * c * c * c : 1 - (-2 * c + 2) ** 3 / 2;
};
export const easeOut = (t: number) => 1 - (1 - clamp01(t)) ** 3;

/** 0 to 1 across the span [a, b] of the progress, held at its ends outside it. */
export const span = (p: number, a: number, b: number) => clamp01((p - a) / (b - a));

/** A bump that rises and falls across [a, b]: 0 outside, 1 at its middle, eased both ways. */
export const bump = (p: number, a: number, b: number) => {
  const t = span(p, a, b);
  return t <= 0 || t >= 1 ? 0 : Math.sin(Math.PI * t);
};

/** A sine with `cycles` full turns across [a, b], faded in and out at its ends so it starts and stops at rest. */
export const wobble = (p: number, a: number, b: number, cycles: number) => {
  const t = span(p, a, b);
  if (t <= 0 || t >= 1) return 0;
  return Math.sin(2 * Math.PI * cycles * t) * Math.sin(Math.PI * t);
};
