import { defineRule, type ESTree } from "@oxlint/plugins";

const DIRECTIVE =
  /^\s*(?:(?:oxlint|eslint)-|@ts-|@effect-diagnostics|prettier-ignore|biome-ignore|c8 |istanbul |#(?:end)?region)/u;
const LICENSE = /^!|@license|\bcopyright\b|\bSPDX-License-Identifier\b/iu;
const REGRESSION_FILE = /\.regression\.test\.[cm]?[jt]sx?$/u;
const REGRESSION_LINK = /^\s*(?:Regression for |Known failure:)/u;
export const BUDGET_FILE = "oxlint-plugin-t3code/nuko-comment-budget.json";

const readBudget = (options: ReadonlyArray<unknown>): Readonly<Record<string, number>> => {
  const [first] = options;
  if (typeof first !== "object" || first === null || !("budget" in first)) return {};
  return first.budget as Record<string, number>;
};

export const countedComments = (comments: ReadonlyArray<ESTree.Comment>, filename: string) => {
  const exempt = (comment: ESTree.Comment) =>
    DIRECTIVE.test(comment.value) ||
    LICENSE.test(comment.value) ||
    (REGRESSION_FILE.test(filename) && REGRESSION_LINK.test(comment.value));
  const groups: Array<ESTree.Comment> = [];
  let previous: ESTree.Comment | undefined;
  for (const comment of comments) {
    if (exempt(comment)) {
      previous = undefined;
      continue;
    }
    const continues =
      comment.type === "Line" &&
      previous?.type === "Line" &&
      previous.loc.end.line === comment.loc.start.line - 1 &&
      previous.loc.start.column === comment.loc.start.column;
    if (!continues) groups.push(comment);
    previous = comment;
  }
  return groups;
};

export default defineRule({
  meta: {
    type: "suggestion",
    docs: {
      description:
        "Nuko-owned code adds no comments; files that predate the rule keep a budget that only shrinks.",
    },
    schema: [
      {
        type: "object",
        properties: {
          budget: {
            type: "object",
            additionalProperties: { type: "integer", minimum: 0 },
            description: "Repo-relative path to the comments that file may keep.",
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const filename = context.filename.replaceAll("\\", "/");
    const budget = readBudget(context.options);
    const key = Object.keys(budget).find((path) => filename.endsWith(`/${path}`));
    const allowed = key === undefined ? 0 : (budget[key] ?? 0);
    return {
      Program() {
        const groups = countedComments(context.sourceCode.getAllComments(), filename);
        if (groups.length < allowed) {
          context.report({
            loc: { line: 1, column: 0 },
            message: `This file has ${groups.length} comments now; set its entry in ${BUDGET_FILE} to ${groups.length} so the budget keeps shrinking.`,
          });
        }
        for (const comment of groups.slice(allowed)) {
          context.report({
            loc: comment.loc,
            message:
              allowed === 0
                ? "Nuko code carries no comments. Make the code say it (a name, a type, a test), or delete the comment."
                : `Nuko code carries no new comments; this file's budget is ${allowed}. Make the code say it, or delete a comment.`,
          });
        }
      },
    };
  },
});
