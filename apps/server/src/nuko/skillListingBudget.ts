import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { nukoIsBot } from "@t3tools/contracts/nuko";
import {
  DEFAULT_NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION,
  NukoBotSkillListingBudgetFraction,
} from "@t3tools/contracts/nuko/skillListingBudget";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSettings from "../serverSettings.ts";
import { activeConstitutionStore, type ConstitutionStore } from "./constitution/store.ts";
import { routineRunCheck } from "./routines/routineQuiet.ts";

export const NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION_ENV = "NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION";

const isFraction = Schema.is(NukoBotSkillListingBudgetFraction);

const nukoBotSkillListingBudgetFraction = (
  setting: number,
  env: NodeJS.ProcessEnv = process.env,
): number => {
  const fromEnv = Number(env[NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION_ENV]?.trim() || Number.NaN);
  return isFraction(fromEnv) ? fromEnv : setting;
};

interface SkillListingBudgetDeps {
  readonly setting: Effect.Effect<number>;
  readonly isRoutineRun: (threadId: ThreadId) => Effect.Effect<boolean>;
  readonly constitution?: ConstitutionStore | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export const nukoSkillListingBudgetDeps: Effect.Effect<SkillListingBudgetDeps> = Effect.gen(
  function* () {
    const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    return {
      isRoutineRun: yield* routineRunCheck,
      setting: Option.isNone(serverSettings)
        ? Effect.succeed(DEFAULT_NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.nukoBotSkillListingBudgetFraction),
            Effect.orElseSucceed(() => DEFAULT_NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION),
          ),
    };
  },
);

type BudgetThread = Pick<OrchestrationV2AppThread, "id" | "botConfig" | "lineage">;

export const nukoWithSkillListingBudget = Effect.fn("Nuko.withSkillListingBudget")(function* <
  I extends { readonly appThread: BudgetThread },
>(input: I, deps: SkillListingBudgetDeps) {
  const thread = input.appThread;
  const store = deps.constitution ?? activeConstitutionStore();
  const botRun =
    nukoIsBot(thread, true) ||
    store.getVerifiedThreadBundle(thread.id) !== null ||
    (yield* deps.isRoutineRun(thread.id));
  if (!botRun) return input as I & { readonly nukoSkillListingBudgetFraction?: number };
  const setting = yield* deps.setting;
  return {
    ...input,
    nukoSkillListingBudgetFraction: nukoBotSkillListingBudgetFraction(setting, deps.env),
  };
});
