import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION } from "@t3tools/contracts/nuko/skillListingBudget";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "@effect/vitest";

import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { createConstitutionStore } from "./constitution/store.ts";
import {
  NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION_ENV,
  nukoWithSkillListingBudget,
} from "./skillListingBudget.ts";

const botId = ThreadId.make("bot-chief");
const workerId = ThreadId.make("worker-of-chief");
const routineId = ThreadId.make("routine-run");
const plainId = ThreadId.make("plain");

const topLevel = (id: ThreadId) =>
  ({ rootThreadId: id, parentThreadId: null, relationshipToParent: null }) as const;
const threads = {
  bot: { id: botId, botConfig: { enabled: true, muteChildren: false }, lineage: topLevel(botId) },
  worker: {
    id: workerId,
    botConfig: null,
    lineage: { rootThreadId: workerId, parentThreadId: botId, relationshipToParent: null },
  },
  routine: { id: routineId, botConfig: null, lineage: topLevel(routineId) },
  plain: { id: plainId, botConfig: null, lineage: topLevel(plainId) },
} as const;

const budgetFor = Effect.fn(function* (
  appThread: (typeof threads)[keyof typeof threads],
  options: { readonly setting?: number; readonly env?: NodeJS.ProcessEnv } = {},
) {
  const constitution = createConstitutionStore();
  yield* constitution.issueChildBundle({
    childThreadId: workerId,
    parentThreadId: botId,
    parentIsBot: true,
    parentName: "Chief",
  });
  const budgeted = yield* nukoWithSkillListingBudget(
    { appThread },
    {
      setting: Effect.succeed(options.setting ?? DEFAULT_NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION),
      isRoutineRun: (threadId) => Effect.succeed(threadId === routineId),
      constitution,
      env: options.env ?? {},
    },
  );
  return budgeted.nukoSkillListingBudgetFraction;
});

const decodeServerSettings = Schema.decodeSync(ServerSettings);

describe("Bot skill listing budget", () => {
  it("defaults to 0.026 in server settings", () => {
    const settings = decodeServerSettings({});
    expect(settings.nukoBotSkillListingBudgetFraction).toBe(0.026);
    expect(DEFAULT_NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION).toBe(0.026);
  });

  it.effect("applies to Bots, their workers, and routine runs, not to other threads", () =>
    Effect.gen(function* () {
      expect(yield* budgetFor(threads.bot)).toBe(0.026);
      expect(yield* budgetFor(threads.worker)).toBe(0.026);
      expect(yield* budgetFor(threads.routine)).toBe(0.026);
      expect(yield* budgetFor(threads.plain)).toBeUndefined();
    }),
  );

  it.effect("follows the setting, and a valid env var overrides it", () =>
    Effect.gen(function* () {
      expect(yield* budgetFor(threads.bot, { setting: 0.05 })).toBe(0.05);
      const env = (value: string) => ({ [NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION_ENV]: value });
      expect(yield* budgetFor(threads.bot, { setting: 0.05, env: env("0.02") })).toBe(0.02);
      for (const invalid of ["", "0", "-1", "1.5", "abc"]) {
        expect(yield* budgetFor(threads.bot, { setting: 0.05, env: env(invalid) })).toBe(0.05);
      }
      expect(yield* budgetFor(threads.plain, { env: env("0.02") })).toBeUndefined();
    }),
  );

  it("reaches Claude as a flag setting only when set", () => {
    const options = (budget?: number) =>
      makeClaudeQueryOptions({
        modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude" },
        nativeThreadId: "bot-session",
        resume: false,
        cwd: null,
        ...(budget === undefined ? {} : { nukoSkillListingBudgetFraction: budget }),
      }).settings;
    expect(options(0.026)).toMatchObject({ skillListingBudgetFraction: 0.026 });
    expect(options()).not.toHaveProperty("skillListingBudgetFraction");
  });
});
