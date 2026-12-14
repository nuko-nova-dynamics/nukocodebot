import { describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const FILE = "apps/server/src/nuko/fixture.ts";
const withBudget = (count: number) =>
  createOxlintRuleHarness("t3code/nuko-comment-budget", {
    filename: FILE,
    ruleOptions: [{ budget: { [FILE]: count } }],
  });
const noBudget = withBudget(0);
const one = withBudget(1);

describe("nuko-comment-budget", () => {
  noBudget.valid(
    "allows directives in a file with no budget",
    `// oxlint-disable-next-line no-console -- prints the report
console.log(1);
`,
  );
  noBudget.invalid(
    "reports a comment in a file with no budget",
    `// the owner asked for this
export const value = 1;
`,
  );
  one.valid(
    "counts consecutive line comments as one",
    `// first line
// second line
export const value = 1;
`,
  );
  one.invalid(
    "reports a comment past the budget",
    `// kept
export const a = 1;
/** added */
export const b = 2;
`,
  );
  one.invalid(
    "asks to lower a budget the file no longer needs",
    `export const value = 1;
`,
    (output) => {
      if (!output.includes("set its entry")) throw new Error(output);
    },
  );
});
