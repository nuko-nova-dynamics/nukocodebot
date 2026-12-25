import type { BotAvatarShape } from "@t3tools/contracts/bots";
import type { AvatarDefinition } from "open-bot-avatar";

import { rig as barbell } from "./shapes/barbell.ts";
import { rig as book } from "./shapes/book.ts";
import { rig as brain } from "./shapes/brain.ts";
import { rig as bull } from "./shapes/bull.ts";
import { rig as bunny } from "./shapes/bunny.ts";
import { rig as camera } from "./shapes/camera.ts";
import { rig as cat } from "./shapes/cat.ts";
import { rig as chat } from "./shapes/chat.ts";
import { rig as cloud } from "./shapes/cloud.ts";
import { rig as controller } from "./shapes/controller.ts";
import { rig as egg } from "./shapes/egg.ts";
import { rig as ghost } from "./shapes/ghost.ts";
import { rig as lightbulb } from "./shapes/lightbulb.ts";
import { rig as magnifier } from "./shapes/magnifier.ts";
import { rig as mug } from "./shapes/mug.ts";
import { rig as paintBrush } from "./shapes/paint-brush.ts";
import { rig as palette } from "./shapes/palette.ts";
import { rig as rocket } from "./shapes/rocket.ts";
import { rig as shield } from "./shapes/shield.ts";
import { rig as sprout } from "./shapes/sprout.ts";
import { rig as star } from "./shapes/star.ts";
import { rig as wateringCan } from "./shapes/watering-can.ts";
import { rig as witchHat } from "./shapes/witch-hat.ts";
import type { ActFrame, ActKind, BotAct, BotRig } from "./types.ts";

// Explicit static registry so both Vite (web) and Metro (mobile) bundle every shape rig.
const RIG_REGISTRY: Readonly<Record<BotAvatarShape, BotRig>> = {
  barbell,
  book,
  brain,
  bull,
  bunny,
  camera,
  cat,
  chat,
  cloud,
  controller,
  egg,
  ghost,
  lightbulb,
  magnifier,
  mug,
  "paint-brush": paintBrush,
  palette,
  rocket,
  shield,
  sprout,
  star,
  "watering-can": wateringCan,
  "witch-hat": witchHat,
};

const RIGS: ReadonlyMap<string, BotRig> = new Map(Object.entries(RIG_REGISTRY));

/** Every shape that has a rig, with it. */
export function botRigs(): ReadonlyMap<string, BotRig> {
  return RIGS;
}

/** A shape's rig, by the shape's id. A shape without one keeps the renderer's motion only. */
export function botRigFor(shape: string): BotRig | undefined {
  return RIGS.get(shape);
}

/** Below this many pixels an avatar plays only its small idle acts (see BotAct.big). */
export const BOT_BIG_ACT_MIN_PX = 48;

/**
 * The act a rig plays for `kind`. `pick` chooses among its idle acts, so each fidget can differ;
 * `small` leaves out the big ones.
 */
export function botActFor(
  rig: BotRig,
  kind: ActKind,
  pick: number,
  small = false,
): BotAct | undefined {
  switch (kind) {
    case "idle": {
      const acts = small ? rig.idle.filter((act) => act.big !== true) : rig.idle;
      if (acts.length === 0) return undefined;
      return acts[((pick % acts.length) + acts.length) % acts.length];
    }
    case "greet":
      return rig.greet;
    case "working":
      return rig.working;
    case "waiting":
      return rig.waiting;
    case "done":
      return rig.done;
  }
}

const rigged = new Map<string, AvatarDefinition>();

/**
 * The definition to draw for a shape with this rig: its own, or one with the rig's body in place of
 * its silhouette. Cached, so every render gets the same object and the renderer is not rebuilt.
 */
export function botRigDefinition(
  definition: AvatarDefinition,
  rig: BotRig | undefined,
): AvatarDefinition {
  if (rig?.body === undefined) return definition;
  let drawn = rigged.get(definition.id);
  if (drawn === undefined) {
    drawn = { ...definition, id: `${definition.id}-rigged`, body: { path: rig.body } };
    rigged.set(definition.id, drawn);
  }
  return drawn;
}

const stills = new WeakMap<BotAct, ActFrame>();

/**
 * The pose a resting Bot holds for its state: a frame of its working or waiting act (see
 * BotAct.still), or null to rest plainly. Cached, so the same state gives the same object.
 */
export function botRestingPose(rig: BotRig | undefined, state: string): ActFrame | null {
  const act = state === "working" ? rig?.working : state === "waiting" ? rig?.waiting : undefined;
  if (act === undefined) return null;
  let frame = stills.get(act);
  if (frame === undefined) {
    frame = act.frame(act.still ?? 0.3);
    stills.set(act, frame);
  }
  return frame;
}
