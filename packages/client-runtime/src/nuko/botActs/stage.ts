import type { AvatarMood, AvatarState, AvatarStateDefinition } from "open-bot-avatar";

import { type BotAvatar, botAvatarStillSvg } from "../../state/botAvatar.ts";
import { nukoShadeColor } from "../botChatTint.ts";
import type { ActBody, ActFrame, ActPart, BotRig, PartFill, RigPart } from "./types.ts";

/** How long an act takes to ease in from what was on screen, and back to its resting pose. */
export const BOT_ACT_EASE_S = 0.28;

/** Pivot for whole-avatar stage transforms in the 0-100 viewBox (about the Bot's feet). */
export const BOT_ACT_STAGE_ORIGIN: readonly [number, number] = [50, 90];

/**
 * Margin around the 0-100 avatar box (in viewBox units) so rig parts extending past the edges
 * (rocket flame, mug steam, barbell, sparkles) are never clipped by native SVG viewports.
 */
export const BOT_ACT_VIEWBOX_PAD = 24;

const PLAIN_EYES = { arc: 0, slit: 0 } as const;

/**
 * The eye expressions an act can hold: the calm idle pose with the eyes shaped. Each sets the eye
 * shape itself, so a happy Bot's ^^ arcs give way to it while it lasts.
 */
export const BOT_ACT_EXPRESSIONS: Readonly<
  Record<NonNullable<ActFrame["eyes"]>, AvatarStateDefinition>
> = {
  closed: {
    id: "nuko-eyes-closed",
    pose: (ctx) => ({ ...ctx.rest(), eyes: PLAIN_EYES, blink: 1 }),
  },
  sleepy: {
    id: "nuko-eyes-sleepy",
    pose: (ctx) => ({ ...ctx.rest(), eyes: PLAIN_EYES, blink: 0.6 }),
  },
  wink: { id: "nuko-eyes-wink", pose: (ctx) => ({ ...ctx.rest(), eyes: PLAIN_EYES, squintR: 1 }) },
  bored: { id: "nuko-eyes-bored", pose: (ctx) => ({ ...ctx.rest(), eyes: { arc: 0, slit: 1 } }) },
};

const between = (
  from: number | undefined,
  to: number | undefined,
  rest: number,
  k: number,
): number | undefined =>
  from === undefined && to === undefined
    ? undefined
    : (from ?? rest) + ((to ?? rest) - (from ?? rest)) * k;

/**
 * The frame part of the way from `from` to `to` (null is rest): k = 0 is `from`, 1 is `to`. Every
 * offset, turn, squash and opacity moves between them; the look and eye shape switch half way.
 */
export function blendActFrame(
  rig: BotRig,
  from: ActFrame | null,
  to: ActFrame | null,
  k: number,
): ActFrame {
  const parts: Record<string, ActPart> = {};
  const ids = new Set([...Object.keys(from?.parts ?? {}), ...Object.keys(to?.parts ?? {})]);
  for (const id of ids) {
    const a = from?.parts?.[id];
    const b = to?.parts?.[id];
    const restOpacity = rig.parts.find((candidate) => candidate.id === id)?.rest?.opacity ?? 1;
    parts[id] = {
      x: between(a?.x, b?.x, 0, k),
      y: between(a?.y, b?.y, 0, k),
      rotate: between(a?.rotate, b?.rotate, 0, k),
      scale: between(a?.scale, b?.scale, 1, k),
      sx: between(a?.sx, b?.sx, 1, k),
      sy: between(a?.sy, b?.sy, 1, k),
      opacity: between(a?.opacity, b?.opacity, restOpacity, k),
    };
  }
  const a = from?.body;
  const b = to?.body;
  const near = k < 0.5 ? from : to;
  return {
    ...(a === undefined && b === undefined
      ? {}
      : {
          body: {
            x: between(a?.x, b?.x, 0, k),
            y: between(a?.y, b?.y, 0, k),
            rotate: between(a?.rotate, b?.rotate, 0, k),
            sx: between(a?.sx, b?.sx, 1, k),
            sy: between(a?.sy, b?.sy, 1, k),
          },
        }),
    ...(near?.look === undefined ? {} : { look: near.look }),
    ...(from?.yaw === undefined && to?.yaw === undefined
      ? {}
      : { yaw: between(from?.yaw, to?.yaw, 0, k) ?? 0 }),
    ...(near?.happy === true ? { happy: true } : {}),
    ...(near?.eyes === undefined ? {} : { eyes: near.eyes }),
    parts,
  };
}

export interface ResolvedPartPose {
  readonly x: number;
  readonly y: number;
  readonly rotate: number;
  readonly sx: number;
  readonly sy: number;
  readonly opacity: number;
}

/** A rig part's combined pose in 0-100 viewBox units: its rest moved by a frame. */
export function resolvePartPose(part: RigPart, frame: ActPart | undefined): ResolvedPartPose {
  const rest = part.rest ?? {};
  const scale = (rest.scale ?? 1) * (frame?.scale ?? 1);
  return {
    x: (rest.x ?? 0) + (frame?.x ?? 0),
    y: (rest.y ?? 0) + (frame?.y ?? 0),
    rotate: (rest.rotate ?? 0) + (frame?.rotate ?? 0),
    sx: scale * (rest.sx ?? 1) * (frame?.sx ?? 1),
    sy: scale * (rest.sy ?? 1) * (frame?.sy ?? 1),
    opacity: frame?.opacity ?? rest.opacity ?? 1,
  };
}

/** Resolves a rig part's symbolic fill or stroke to a concrete `#rrggbb` color. */
export function botPartFillColor(fill: PartFill, bodyColor: string): string {
  switch (fill) {
    case "body":
      return bodyColor;
    case "shade":
      return nukoShadeColor(bodyColor, 0.78);
    case "ink":
      return "#151515";
    case "light":
      return "#ffffff";
    default:
      return fill;
  }
}

const roundSvg = (value: number): string => {
  const rounded = Math.round(value * 100) / 100;
  return String(Object.is(rounded, -0) ? 0 : rounded);
};

function svgTransformAbout(
  origin: readonly [number, number],
  pose: {
    readonly x: number;
    readonly y: number;
    readonly rotate: number;
    readonly sx: number;
    readonly sy: number;
  },
): string | null {
  const hasRot = Math.abs(pose.rotate) > 1e-4;
  const hasScale = Math.abs(pose.sx - 1) > 1e-4 || Math.abs(pose.sy - 1) > 1e-4;
  const hasTranslate = Math.abs(pose.x) > 1e-4 || Math.abs(pose.y) > 1e-4;
  if (!hasRot && !hasScale && !hasTranslate) return null;
  if (!hasRot && !hasScale) {
    return `translate(${roundSvg(pose.x)}, ${roundSvg(pose.y)})`;
  }
  const [ox, oy] = origin;
  const ops = [`translate(${roundSvg(pose.x + ox)}, ${roundSvg(pose.y + oy)})`];
  if (hasRot) ops.push(`rotate(${roundSvg(pose.rotate)})`);
  if (hasScale) ops.push(`scale(${roundSvg(pose.sx)}, ${roundSvg(pose.sy)})`);
  ops.push(`translate(${roundSvg(-ox)}, ${roundSvg(-oy)})`);
  return ops.join(" ");
}

function rigPartSvg(part: RigPart, frame: ActPart | undefined, bodyColor: string): string {
  const pose = resolvePartPose(part, frame);
  if (pose.opacity <= 0.001) return "";
  const transform = svgTransformAbout(part.origin, pose);
  const fill = botPartFillColor(part.fill, bodyColor);
  const stroke =
    part.stroke === undefined
      ? ""
      : ` stroke="${botPartFillColor(part.stroke, bodyColor)}" stroke-width="${roundSvg(part.strokeWidth ?? 1.5)}" stroke-linejoin="round"`;
  const opacity = pose.opacity < 0.999 ? ` opacity="${roundSvg(pose.opacity)}"` : "";
  const path = `<path d="${part.d}" fill="${fill}"${stroke}${opacity}/>`;
  return transform === null ? path : `<g transform="${transform}">${path}</g>`;
}

function stageBodyTransform(body: ActBody | undefined): string | null {
  if (body === undefined) return null;
  return svgTransformAbout(BOT_ACT_STAGE_ORIGIN, {
    x: body.x ?? 0,
    y: body.y ?? 0,
    rotate: body.rotate ?? 0,
    sx: body.sx ?? 1,
    sy: body.sy ?? 1,
  });
}

const riggedStillCachePlain = new Map<string, string>();
const riggedStillCacheByRest = new WeakMap<ActFrame, Map<string, string>>();

/**
 * One standalone padded SVG (`viewBox="-24 -24 148 148"`) combining a Bot's still pose with its
 * rig's back and front layers and optional resting pose (`botRestingPose`). Cached per look and
 * pose so resting avatars (list rows, pickers, Reduce Motion) mount a single native SVG view.
 */
export function botRiggedStillSvg(
  avatar: BotAvatar,
  rig: BotRig | undefined,
  state: AvatarState,
  mood: AvatarMood,
  rest: ActFrame | null,
  options?: { readonly centered?: boolean; readonly marked?: boolean },
): string {
  const centered = options?.centered === true;
  const marked = options?.marked === true;
  const key = `${avatar.definition.id}:${avatar.color}:${state}:${mood}:${centered}:${marked}:${rig !== undefined}`;
  let bucket: Map<string, string>;
  if (rest === null) {
    bucket = riggedStillCachePlain;
  } else {
    let existing = riggedStillCacheByRest.get(rest);
    if (existing === undefined) {
      existing = new Map<string, string>();
      riggedStillCacheByRest.set(rest, existing);
    }
    bucket = existing;
  }
  const hit = bucket.get(key);
  if (hit !== undefined) return hit;

  const bodySvg = botAvatarStillSvg(avatar, state, mood, { centered });
  const defsStart = bodySvg.indexOf("<defs>");
  const defsEnd = bodySvg.indexOf("</defs>");
  const closeSvg = bodySvg.lastIndexOf("</svg>");
  const defs =
    defsStart >= 0 && defsEnd > defsStart
      ? bodySvg.slice(defsStart, defsEnd + "</defs>".length)
      : "";
  const bodyContent =
    defsEnd >= 0
      ? bodySvg.slice(defsEnd + "</defs>".length, closeSvg)
      : bodySvg.slice(bodySvg.indexOf(">") + 1, closeSvg);

  const showParts = rig !== undefined && !marked;
  const back = showParts
    ? rig.parts
        .filter((part) => part.layer === "back")
        .map((part) => rigPartSvg(part, rest?.parts?.[part.id], avatar.color))
        .join("")
    : "";
  const front = showParts
    ? rig.parts
        .filter((part) => part.layer === "front")
        .map((part) => rigPartSvg(part, rest?.parts?.[part.id], avatar.color))
        .join("")
    : "";

  const stageTransform = marked ? null : stageBodyTransform(rest?.body);
  const content = `${back}${bodyContent}${front}`;
  const inner =
    stageTransform === null ? content : `<g transform="${stageTransform}">${content}</g>`;
  const pad = BOT_ACT_VIEWBOX_PAD;
  const spanSize = 100 + 2 * pad;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-pad} ${-pad} ${spanSize} ${spanSize}">${defs}${inner}</svg>`;
  bucket.set(key, svg);
  return svg;
}
