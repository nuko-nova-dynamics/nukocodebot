import * as Schema from "effect/Schema";

export const DEFAULT_NUKO_BOT_SKILL_LISTING_BUDGET_FRACTION = 0.026;
export const NukoBotSkillListingBudgetFraction = Schema.Finite.check(
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(1),
);
