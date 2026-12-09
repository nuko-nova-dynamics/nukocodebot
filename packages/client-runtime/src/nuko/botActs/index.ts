export {
  BOT_BIG_ACT_MIN_PX,
  botActFor,
  botRestingPose,
  botRigDefinition,
  botRigFor,
  botRigs,
} from "./rigs.ts";
export {
  BOT_ACT_EASE_S,
  BOT_ACT_EXPRESSIONS,
  BOT_ACT_STAGE_ORIGIN,
  BOT_ACT_VIEWBOX_PAD,
  blendActFrame,
  botPartFillColor,
  botRiggedStillSvg,
  resolvePartPose,
  type ResolvedPartPose,
} from "./stage.ts";
export {
  clamp01,
  easeInOut,
  easeOut,
  type ActBody,
  type ActFrame,
  type ActKind,
  type ActPart,
  type BotAct,
  type BotRig,
  type PartFill,
  type RigPart,
} from "./types.ts";
