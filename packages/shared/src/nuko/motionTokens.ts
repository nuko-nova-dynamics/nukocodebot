/** A damped spring: stiffness and damping as in physics, mass 1 unless given. */
export type NukoSpring = {
  readonly stiffness: number;
  readonly damping: number;
  readonly mass?: number;
};

type Timing = { readonly easing: string; readonly durationMs: number };

/**
 * Nuko's springs, for web and mobile. Web compiles each to a `linear()` curve (`fallback` where a
 * browser lacks it) and, under Reduce Motion, runs it for `reducedMs` (0 turns it off). Mobile
 * runs the same springs on React Native's native driver.
 */
export const NUKO_SPRINGS = {
  /** Settles without overshoot: fades and content swaps. */
  gentle: {
    spring: { stiffness: 260, damping: 32 },
    fallback: { easing: "cubic-bezier(0.25, 1, 0.5, 1)", durationMs: 260 },
    reducedMs: 120,
  },
  /** A small overshoot: lists and panels sliding into place. */
  snappy: {
    spring: { stiffness: 380, damping: 30 },
    fallback: { easing: "cubic-bezier(0.2, 0.9, 0.3, 1.04)", durationMs: 240 },
    reducedMs: 0,
  },
  /** A lively overshoot that rings once or twice: an avatar perking up. */
  bouncy: {
    spring: { stiffness: 400, damping: 18 },
    fallback: { easing: "cubic-bezier(0.34, 1.56, 0.64, 1)", durationMs: 360 },
    reducedMs: 0,
  },
  /** Loose and quick, ringing several times: a shake. */
  wobbly: {
    spring: { stiffness: 900, damping: 16 },
    fallback: { easing: "cubic-bezier(0.34, 1.56, 0.64, 1)", durationMs: 420 },
    reducedMs: 0,
  },
} as const satisfies Record<string, { spring: NukoSpring; fallback: Timing; reducedMs: number }>;

/**
 * Nuko's plain eases (`--nuko-ease-<name>` and `--nuko-ease-<name>-duration`), shortened to
 * `reducedMs` under Reduce Motion.
 */
export const NUKO_EASES = {
  /** A panel arriving from the side: quick start, long soft landing. */
  drawer: { easing: "cubic-bezier(0.32, 0.72, 0, 1)", durationMs: 300, reducedMs: 120 },
  /** A popover growing from its trigger. */
  popover: { easing: "cubic-bezier(0.2, 0.9, 0.25, 1)", durationMs: 180, reducedMs: 100 },
} as const satisfies Record<string, Timing & { reducedMs: number }>;

export type NukoSpringName = keyof typeof NUKO_SPRINGS;
export type NukoEaseName = keyof typeof NUKO_EASES;
