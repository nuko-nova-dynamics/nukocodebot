import { useEffect } from "react";

import {
  BOT_ACT_EASE_S,
  blendActFrame,
  botPartFillColor,
  easeOut,
  resolvePartPose,
  type ActFrame,
  type ActPart,
  type BotAct,
  type BotRig,
  type RigPart,
} from "@t3tools/client-runtime/nuko/bot-acts";

/** How long an act takes to ease in from what was on screen, and back to its resting pose. */
const EASE_S = BOT_ACT_EASE_S;

/**
 * What an act moves: the stage holding the whole avatar, the rig's parts, and the live renderer's
 * eyes. The avatar registers each as it mounts; the player writes frames to them directly.
 */
export class ActTargets {
  private stage: HTMLElement | null = null;
  private readonly parts = new Map<string, HTMLElement>();
  private steer: ((frame: ActFrame | null, force?: boolean) => void) | null = null;
  private tail = 0;
  /** The frame on screen now; null is rest. */
  shown: ActFrame | null = null;

  setStage(element: HTMLElement | null) {
    this.stage = element;
  }

  setPart(id: string, element: HTMLElement | null) {
    if (element === null) this.parts.delete(id);
    else this.parts.set(id, element);
  }

  /** Steers the live renderer's eyes and turn for one frame; null hands them back. */
  setSteer(steer: ((frame: ActFrame | null, force?: boolean) => void) | null) {
    this.steer = steer;
  }

  /** Steers again with the frame on screen, after the host changed what it asks the eyes for. */
  resteer() {
    this.steer?.(this.shown, true);
  }

  /** Watches whether the stage is on screen; returns a stop function. */
  watch(onVisible: (visible: boolean) => void): () => void {
    const stage = this.stage;
    if (stage === null || typeof IntersectionObserver === "undefined") return () => {};
    const observer = new IntersectionObserver((entries) => {
      onVisible(entries[entries.length - 1]!.isIntersecting);
    });
    observer.observe(stage);
    stage.style.willChange = "transform";
    return () => {
      observer.disconnect();
      stage.style.willChange = "";
    };
  }

  /**
   * Eases from what is on screen to `to` (null is rest) over `ms`: a resting pose that changes, or
   * an act that ends or is cut off part way. Anything drawn next cancels it.
   */
  settle(rig: BotRig, to: ActFrame | null, unit: number, ms: number) {
    this.stopSettling();
    const from = this.shown;
    if (from === to) return;
    if (ms <= 0 || this.stage === null || !this.stage.isConnected) {
      this.draw(rig, to, unit);
      return;
    }
    const start = performance.now();
    const step = (now: number) => {
      if (this.stage === null || !this.stage.isConnected) {
        this.tail = 0;
        return;
      }
      const t = Math.min(1, (now - start) / ms);
      this.draw(rig, t >= 1 ? to : blendActFrame(rig, from, to, t * t * (3 - 2 * t)), unit);
      this.tail = t >= 1 ? 0 : requestAnimationFrame(step);
    };
    this.tail = requestAnimationFrame(step);
  }

  stopSettling() {
    cancelAnimationFrame(this.tail);
    this.tail = 0;
  }

  /** Draws one frame of an act, or the rest pose for null. */
  apply(rig: BotRig, frame: ActFrame | null, unit: number) {
    this.stopSettling();
    this.draw(rig, frame, unit);
  }

  private draw(rig: BotRig, frame: ActFrame | null, unit: number) {
    this.shown = frame;
    const body = frame?.body;
    if (this.stage !== null) {
      write(
        this.stage,
        "transform",
        body === undefined
          ? ""
          : `translate(${(body.x ?? 0) * unit}px, ${(body.y ?? 0) * unit}px) rotate(${body.rotate ?? 0}deg) scale(${body.sx ?? 1}, ${body.sy ?? 1})`,
      );
    }
    for (const part of rig.parts) {
      const element = this.parts.get(part.id);
      if (element === undefined) continue;
      const style = partStyle(part, frame?.parts?.[part.id], unit);
      write(element, "transform", style.transform);
      write(element, "opacity", style.opacity);
    }
    this.steer?.(frame);
  }
}

/** What was last written to each element, so a part that holds still costs no style work. */
const written = new WeakMap<Element, { transform?: string; opacity?: string }>();

function write(element: HTMLElement, property: "transform" | "opacity", value: string) {
  let last = written.get(element);
  if (last === undefined) {
    last = {};
    written.set(element, last);
  }
  if (last[property] === value) return;
  last[property] = value;
  element.style[property] = value;
}

/** A part's CSS transform and opacity: its rest, moved by a frame, at `unit` pixels per box unit. */
function partStyle(
  part: RigPart,
  frame: ActPart | undefined,
  unit: number,
): { transform: string; opacity: string } {
  const pose = resolvePartPose(part, frame);
  return {
    transform: `translate(${pose.x * unit}px, ${pose.y * unit}px) rotate(${pose.rotate}deg) scale(${pose.sx}, ${pose.sy})`,
    opacity: String(pose.opacity),
  };
}

/**
 * One layer of a rig's parts, behind or in front of the body, in the avatar's 0-100 box. Each part
 * is its own box holding its own drawing, and moves as a box: moving a shape inside an SVG would
 * lay the SVG out again every frame.
 */
export function RigLayer(props: {
  rig: BotRig;
  layer: "back" | "front";
  color: string;
  size: number;
  targets: ActTargets;
}) {
  const unit = props.size / 100;
  return props.rig.parts
    .filter((part) => part.layer === props.layer)
    .map((part) => {
      const rest = partStyle(part, undefined, unit);
      return (
        <span
          key={part.id}
          aria-hidden
          ref={(element) => props.targets.setPart(part.id, element)}
          className="pointer-events-none absolute inset-0"
          style={{
            transformOrigin: `${part.origin[0]}% ${part.origin[1]}%`,
            transform: rest.transform,
            opacity: rest.opacity,
          }}
        >
          <svg viewBox="0 0 100 100" className="block size-full overflow-visible">
            <path
              d={part.d}
              fill={botPartFillColor(part.fill, props.color)}
              {...(part.stroke === undefined
                ? {}
                : {
                    stroke: botPartFillColor(part.stroke, props.color),
                    strokeWidth: part.strokeWidth ?? 1.5,
                    strokeLinejoin: "round" as const,
                  })}
            />
          </svg>
        </span>
      );
    });
}

/** Small avatars draw acts at this rate, as the renderer draws them; the difference does not show. */
const SMALL_PX = 64;
const SMALL_FRAME_MS = 1000 / 30 - 4;

/**
 * Plays `act` on the targets: once, calling `onEnd` when it finishes, or over and over while
 * `loop`. With no act it holds `rest`, the pose its state shows still (null is plain rest). Each
 * change eases from what is on screen, so nothing jumps. Frames are written straight to the DOM,
 * so an act never re-renders React; off screen it keeps time but draws nothing.
 */
export function useBotActPlayer(input: {
  rig: BotRig | undefined;
  act: BotAct | undefined;
  loop: boolean;
  /** Changes to replay the same act. */
  run: number;
  rest: ActFrame | null;
  size: number;
  /** Under reduced motion, poses change at once and no act plays. */
  reducedMotion: boolean;
  targets: ActTargets;
  onEnd: () => void;
}) {
  const { rig, act, loop, run, rest, size, reducedMotion, targets, onEnd } = input;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drives an act's frames on the display's clock, and eases the avatar back to its resting pose when it ends or unmounts
  useEffect(() => {
    if (rig === undefined) return;
    const unit = size / 100;
    const ease = reducedMotion ? 0 : EASE_S * 1000;
    if (act === undefined || reducedMotion) {
      targets.settle(rig, rest, unit, ease);
      return;
    }
    let visible = true;
    const unwatch = targets.watch((next) => {
      visible = next;
    });
    const from = targets.shown;
    const start = performance.now();
    let drawnAt = -Infinity;
    let frame = 0;
    let ended = false;
    const tick = (now: number) => {
      const seconds = (now - start) / 1000;
      const p = seconds / act.seconds;
      if (!loop && p >= 1) {
        ended = true;
        targets.settle(rig, rest, unit, ease);
        onEnd();
        return;
      }
      frame = requestAnimationFrame(tick);
      if (!visible || (size < SMALL_PX && now - drawnAt < SMALL_FRAME_MS)) return;
      drawnAt = now;
      const drawn = act.frame(loop ? p % 1 : p);
      // It eases in from whatever was on screen: rest, a resting pose, or an act it cut off.
      targets.apply(
        rig,
        seconds < EASE_S ? blendActFrame(rig, from, drawn, easeOut(seconds / EASE_S)) : drawn,
        unit,
      );
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      unwatch();
      // Cut off part way, it eases back to its resting pose instead of snapping there.
      if (!ended) targets.settle(rig, rest, unit, ease);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new run replays the same act from its start
  }, [rig, act, loop, run, rest, size, reducedMotion, targets, onEnd]);
}
