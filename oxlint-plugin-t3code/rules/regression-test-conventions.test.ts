import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const RULE = "t3code/regression-test-conventions";
const rule = createOxlintRuleHarness(RULE, { filename: "fixture.regression.test.ts" });
const ordinaryTest = createOxlintRuleHarness(RULE, { filename: "fixture.test.ts" });
const lowValueComments = createOxlintRuleHarness("t3code/no-low-value-comments", {
  filename: "fixture.regression.test.ts",
});
const lowValueCommentsElsewhere = createOxlintRuleHarness("t3code/no-low-value-comments", {
  filename: "fixture.test.ts",
});

const expectMessage = (pattern: RegExp) => (output: string) => assert.match(output, pattern);

describe(RULE, () => {
  rule.valid(
    "allows tagged, linked, asserting tests, describe-level comments, and known failures",
    `
      import { assert, describe, expect, it } from "@effect/vitest";
      import * as Effect from "effect/Effect";

      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it("#563 keeps the approval card", () => {
        expect(1).toBe(1);
      });

      // Regression for #570: https://github.com/nuko-nova-dynamics/nuko/pull/570
      describe("bot relay", () => {
        it.effect("#570 relays the answer", () =>
          Effect.sync(() => assert.equal(1, 1)),
        );
      });

      // Regression for a1b2c3d: https://github.com/nuko-nova-dynamics/nuko/commit/a1b2c3d
      it.each([1, 2])("a1b2c3d handles %s", (value) => {
        expect(value).toBeGreaterThan(0);
      });

      // Known failure: regressed on main; originally fixed by #580 https://github.com/nuko-nova-dynamics/nuko/pull/580
      it.fails("#580 known failure: drops the queued message", () => {
        expect(0).toBe(1);
      });
    `,
  );

  lowValueComments.valid(
    "lets the convention comments carry their PR numbers past no-low-value-comments",
    `
      import { expect, it } from "@effect/vitest";

      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it("#563 keeps the approval card", () => {
        expect(1).toBe(1);
      });

      // Known failure: regressed on main; originally fixed by #580 https://github.com/nuko-nova-dynamics/nuko/pull/580
      it.fails("#580 known failure: drops the queued message", () => {
        expect(0).toBe(1);
      });
    `,
  );

  lowValueComments.invalid(
    "still reports other PR numbers in regression files, even next to a link line",
    `
      import { expect, it } from "@effect/vitest";

      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      // The card broke again in #612 when the queue moved.
      it("#563 keeps the approval card", () => {
        expect(1).toBe(1);
      });
    `,
    expectMessage(/Drop the PR or issue number/),
  );

  lowValueCommentsElsewhere.invalid(
    "still reports a Regression for line outside regression files",
    `
      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      export const value = 1;
    `,
    expectMessage(/Drop the PR or issue number/),
  );

  ordinaryTest.valid(
    "ignores files that are not regression tests",
    `
      import { it } from "@effect/vitest";
      it.skip("untagged", () => {});
    `,
  );

  rule.invalid(
    "reports .skip, .only, .todo, skipIf, runIf, xit and xdescribe",
    `
      import { describe, expect, it } from "@effect/vitest";

      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it.skip("#563 skipped", () => { expect(1).toBe(1); });
      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it.only("#563 focused", () => { expect(1).toBe(1); });
      it.todo("#563 later");
      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it.skipIf(true)("#563 gated", () => { expect(1).toBe(1); });
      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it.runIf(false)("#563 gated", () => { expect(1).toBe(1); });
      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      xit("#563 x", () => { expect(1).toBe(1); });
      xdescribe("group", () => {});
      describe.skip("group", () => {});
    `,
    (output) => {
      assert.isAtLeast(output.match(/Regression tests always run/g)?.length ?? 0, 8);
    },
  );

  rule.invalid(
    "reports a missing Regression for comment",
    `
      import { expect, it } from "@effect/vitest";
      it("#563 keeps the approval card", () => { expect(1).toBe(1); });
    `,
    expectMessage(/Regression for #563: https/),
  );

  rule.invalid(
    "reports a comment that names another tag",
    `
      import { expect, it } from "@effect/vitest";
      // Regression for #999: https://github.com/nuko-nova-dynamics/nuko/pull/999
      it("#563 keeps the approval card", () => { expect(1).toBe(1); });
    `,
    expectMessage(/this test's tag/),
  );

  rule.invalid(
    "reports a title without a PR or commit tag",
    `
      import { expect, it } from "@effect/vitest";
      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it("keeps the approval card", () => { expect(1).toBe(1); });
    `,
    expectMessage(/title starts with the fix PR number/),
  );

  rule.invalid(
    "reports a known failure title without it.fails",
    `
      import { expect, it } from "@effect/vitest";
      // Regression for #580: https://github.com/nuko-nova-dynamics/nuko/pull/580
      it("#580 known failure: drops the message", () => { expect(0).toBe(1); });
    `,
    expectMessage(/must be registered with `it.fails`/),
  );

  rule.invalid(
    "reports it.fails without known failure in the title, and without its comment",
    `
      import { expect, it } from "@effect/vitest";
      // Regression for #580: https://github.com/nuko-nova-dynamics/nuko/pull/580
      it.fails("#580 drops the message", () => { expect(0).toBe(1); });
    `,
    (output) => {
      assert.match(output, /needs "known failure" in its title/);
      assert.match(output, /Known failure: regressed on main/);
    },
  );

  rule.invalid(
    "reports empty bodies",
    `
      import { it } from "@effect/vitest";
      import * as Effect from "effect/Effect";
      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it("#563 nothing", () => {});
      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it.effect("#563 nothing either", () => Effect.void);
      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it.effect("#563 empty gen", () => Effect.gen(function* () {}));
    `,
    (output) => assert.lengthOf(output.match(/has an empty body/g) ?? [], 3),
  );

  rule.invalid(
    "reports a test that never asserts",
    `
      import { it } from "@effect/vitest";
      // Regression for #563: https://github.com/nuko-nova-dynamics/nuko/pull/563
      it("#563 runs code", () => { const value = 1 + 1; void value; });
      // Regression for #564: https://github.com/nuko-nova-dynamics/nuko/pull/564
      it("#564 only mentions expect in a comment", () => {
        const value = 1 + 1;
        // expect(value).toBe(2);
        void value;
      });
    `,
    (output) => assert.lengthOf(output.match(/never calls expect or assert/g) ?? [], 2),
  );
});
