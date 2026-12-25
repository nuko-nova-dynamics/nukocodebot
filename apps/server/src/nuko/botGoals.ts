import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type NukoNamedChainBot, nukoReportsTo } from "@t3tools/contracts/nuko";
import {
  NukoBotGoal,
  nukoBotGoalsInOrder,
  nukoOpenBotGoals,
} from "@t3tools/contracts/nuko/botGoals";
import * as Schema from "effect/Schema";

import { credentialFloorMatch } from "./credentialFloor.ts";
import { holdsSecret, holdsSecretValue } from "./memory/secrets.ts";

/** Refuses secret values in goal fields and credential-floor commands/paths in verifyCommand. */
export function nukoGoalSecretRefusal(
  fields: {
    readonly text?: string | undefined;
    readonly criteria?: string | null | undefined;
    readonly verifyCommand?: string | null | undefined;
    readonly waitingOn?: string | null | undefined;
  },
  protectedPaths: ReadonlyArray<string> = [],
): string | null {
  for (const value of [fields.text, fields.criteria, fields.waitingOn]) {
    if (value != null && holdsSecretValue(value)) {
      return "Goals cannot store secret values. Keep credentials in 1Password and describe the aim without secret values.";
    }
  }
  if (
    fields.verifyCommand != null &&
    (holdsSecret(fields.verifyCommand) ||
      credentialFloorMatch([fields.verifyCommand], protectedPaths) !== undefined)
  ) {
    return "A goal's verifyCommand cannot contain secrets or credential paths.";
  }
  return null;
}

/** What t3_bot_memory_read adds: the Bot's goals and the open goals of every Bot below it. */
export const NukoMemoryReadGoalFields = {
  /** Open goals first, by priority then due date, then the few settled last. */
  goals: Schema.optional(Schema.Array(NukoBotGoal)),
  /** Every Bot whose chain leads up to you and has open goals, with those goals in order. */
  reportsGoals: Schema.optional(
    Schema.Array(
      Schema.Struct({ threadId: ThreadId, name: Schema.String, goals: Schema.Array(NukoBotGoal) }),
    ),
  ),
};

/** Whether `manager` is above `bot` in the chain among `roster`. */
const isAbove = (
  manager: NukoNamedChainBot,
  bot: NukoNamedChainBot,
  roster: ReadonlyArray<NukoNamedChainBot>,
) => {
  let current = nukoReportsTo(bot, roster);
  for (let step = 0; current !== undefined && step <= roster.length; step += 1) {
    if (current.id === manager.id) return true;
    current = nukoReportsTo(current, roster);
  }
  return false;
};

/** The memory read's goal fields for `me` among `roster`, the live Bots here. */
export const nukoMemoryReadGoals = (
  me: NukoNamedChainBot,
  roster: ReadonlyArray<NukoNamedChainBot>,
) => {
  const goals = nukoBotGoalsInOrder(me.botConfig?.goals);
  const reportsGoals = roster.flatMap((bot) => {
    if (bot.id === me.id || !isAbove(me, bot, roster)) return [];
    const open = nukoOpenBotGoals(bot.botConfig?.goals);
    return open.length === 0
      ? []
      : [{ threadId: ThreadId.make(bot.id), name: bot.name, goals: open }];
  });
  return {
    ...(goals.length === 0 ? {} : { goals }),
    ...(reportsGoals.length === 0 ? {} : { reportsGoals }),
  };
};
